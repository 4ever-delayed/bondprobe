// The paid request is transmitted at most once. Node's fetch (undici) may transmit a request a second time
// on its own (for example after a 421 on a reused connection), which would send the same payment header twice. This client
// makes exactly one HTTP/1.1 request on a fresh connection, never retries, never follows redirects, and returns a standard
// Response. The x402 request and its paid retry both use it, so the seller sees the same request twice except for the
// payment header (R2 v2 A1). It asks for an uncompressed answer; a seller that compresses anyway gets gzip / x-gzip /
// deflate / br decoded, any other coding is returned as received (a 402 with any coding is refused by check402Body).
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline, Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

/** Own-entry lookup only: a coding named "constructor" or "__proto__" is simply unknown (R2 v2 A4) */
const DECODERS = new Map<string, () => Transform>([['gzip', createGunzip], ['x-gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress]]);
/** Responses that never carry a body */
const NO_BODY = new Set([101, 103, 204, 205, 304]);

function toResponse(res: IncomingMessage, method: string): Response {
  const headers = new Headers();
  const raw = res.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i], raw[i + 1]);
  const status = res.statusCode ?? 0;
  if (method === 'HEAD' || NO_BODY.has(status)) { res.resume(); return new Response(null, { status, statusText: res.statusMessage, headers }); }
  // A 402 is never decoded: check402Body refuses any coding, and keeps the header as received (R2 v3 B2)
  const make = status === 402 ? undefined : DECODERS.get((headers.get('content-encoding') ?? '').trim().toLowerCase());
  let stream: Readable = res;
  if (make) {
    const decoder = make();
    // pipeline: an error or a cancel on either side destroys both, so the socket is released (R2 v2 B2). A decode error
    // destroys the decoder with that error, so whoever reads the body gets the error, never a silently short body (R2 v3)
    pipeline(res, decoder, () => undefined);
    stream = decoder;
  }
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status, statusText: res.statusMessage, headers });
}

/** Request headers in a null-prototype record, entries kept as given (a "__proto__" header survives; R2 v2 B4) */
function headerRecord(h: RequestInit['headers']): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  const entries: [string, string][] = h === undefined || h === null ? []
    : h instanceof Headers ? [...h.entries()]
    : Array.isArray(h) ? h.map(([k, v]) => [String(k), String(v)] as [string, string])
    : Object.entries(h as Record<string, string>);
  for (const [k, v] of entries) {
    const n = k.toLowerCase();
    if (Object.hasOwn(out, n)) throw new TypeError('single_dispatch_duplicate_header');
    out[n] = String(v);
  }
  return out;
}

/** fetch-compatible, one transmission only. Supports method, headers, string body, signal; redirect is always manual */
export const singleDispatchFetch = ((input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const method = (init.method ?? 'GET').toUpperCase();
  if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') return Promise.reject(new TypeError('single_dispatch_body_type'));
  const body = typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : undefined;
  let headers: Record<string, string>;
  try { headers = headerRecord(init.headers); } catch (e) { return Promise.reject(e); }
  // The defaults Node's fetch would add when absent, so the seller sees the same request either way
  headers['accept'] ??= '*/*';
  headers['accept-language'] ??= '*';
  headers['user-agent'] ??= 'node';
  if (body) { headers['content-type'] ??= 'text/plain;charset=UTF-8'; headers['content-length'] = String(body.byteLength); }
  headers['accept-encoding'] = 'identity';
  const signal = init.signal ?? undefined;
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); return; }
    const make = url.protocol === 'https:' ? httpsRequest : url.protocol === 'http:' ? httpRequest : null;
    if (!make) { reject(new TypeError('single_dispatch_scheme')); return; }
    // agent: false → a new connection for this request only; nothing is reused and nothing is retried
    const req = make(url, { method, headers, agent: false, ...(signal ? { signal } : {}) } as never, (res: IncomingMessage) => {
      try { resolve(toResponse(res, method)); } catch (e) { res.destroy(); reject(e); }
    });
    // No limit on the number of response headers (Node drops headers past 2000 by default, which could hide a late
    // Content-Encoding or a second Content-Type); the total header size limit still applies (R2 v3 A1)
    req.maxHeadersCount = 0;
    req.on('error', reject);
    req.end(body);
  });
}) as typeof fetch;
