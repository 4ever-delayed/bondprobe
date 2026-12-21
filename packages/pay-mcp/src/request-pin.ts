// S2 request pinning (design §1): what the caller may set, what survives a redirect, and the exact request a paid retry repeats.
// Only header NAMES ever appear in refusal codes; header values, URL credentials and query strings are never echoed.

import { strictBase64 } from './svm-verify.js';
import { parseStrictJson, JsonRefused } from './strict-json.js';
import { deepEqual } from './svm-payment.js';

/** Transport-only headers: the request authority and framing come from the checked URL and the HTTP client, never from the caller */
export const TRANSPORT_HEADERS = new Set([
  'host', ':authority', ':method', ':path', ':scheme', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade', 'expect',
]);
/** Payment headers: only this implementation writes them */
export const PAYMENT_HEADERS = new Set(['payment-signature', 'x-payment', 'payment-required', 'payment-response', 'x-payment-response']);
/** Headers that carry no credentials and may follow a cross-origin redirect. Everything else (Authorization, Cookie, any custom header) is dropped */
const CROSS_ORIGIN_SAFE = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);
/** Headers that describe a request body; removed when a redirect drops the body */
const BODY_HEADERS = ['content-type', 'content-encoding', 'content-language', 'content-location', 'content-digest', 'repr-digest', 'digest'];
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface PinnedRequest { url: string; method: string; headers: Record<string, string>; body?: string }

/** Checks the caller's request before anything is sent. Returns a refusal code or the normalized request (fragment removed) */
export function pinInitialRequest(spec: { url: string; method?: string; headers?: Record<string, string>; body?: string }): PinnedRequest | { refused: string } {
  let u: URL;
  try { u = new URL(spec.url); } catch { return { refused: 'request_url_invalid' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { refused: 'request_url_scheme' };
  if (u.username || u.password) return { refused: 'request_url_has_credentials' };
  u.hash = '';
  const method = (spec.method ?? 'GET').toUpperCase();
  if (!TOKEN.test(method) || method === 'CONNECT' || method === 'TRACE') return { refused: 'request_method_invalid' };
  if (spec.body !== undefined && (method === 'GET' || method === 'HEAD')) return { refused: 'request_body_with_get_or_head' };
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(spec.headers ?? {})) {
    const n = k.toLowerCase();
    // Pseudo-headers (':authority' etc.) are transport-only; any other name must be an HTTP token (R2 A1)
    if (n.startsWith(':')) return { refused: TRANSPORT_HEADERS.has(n) ? `request_header_forbidden: ${n}` : 'request_header_name_invalid' };
    if (!TOKEN.test(k)) return { refused: 'request_header_name_invalid' };
    if (TRANSPORT_HEADERS.has(n) || n.startsWith('proxy-')) return { refused: `request_header_forbidden: ${n}` };
    if (PAYMENT_HEADERS.has(n)) return { refused: `request_header_forbidden: ${n}` };
    if (seen.has(n)) return { refused: `request_header_duplicate: ${n}` };
    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) return { refused: `request_header_value_invalid: ${n}` };
    seen.add(n);
    headers[n] = v;
  }
  return { url: u.toString(), method, headers: { ...headers }, ...(spec.body !== undefined ? { body: spec.body } : {}) };
}

/**
 * The request after one redirect (status 301/302/303/307/308, Location already resolved and fragment-free).
 * 303 (and 301/302 for POST) become GET without a body, as browsers do; 307/308 keep method and body.
 * A cross-origin hop drops every header that may carry a credential and refuses to forward a body.
 * What was dropped is never restored later (not on later redirects, not on the paid retry).
 */
export function followRedirect(prev: PinnedRequest, status: number, next: URL): PinnedRequest | { refused: string } {
  if (next.username || next.password) return { refused: 'redirect_url_has_credentials' };
  if (next.protocol !== 'https:' && next.protocol !== 'http:') return { refused: 'redirect_url_scheme' };
  next.hash = '';
  let method = prev.method;
  let body = prev.body;
  let headers = { ...prev.headers };
  if (status === 303 ? method !== 'HEAD' : (status === 301 || status === 302) && method === 'POST') {
    method = 'GET';
    body = undefined;
    // Request-body headers go with the body (Fetch request-body-header names), plus body digests (R2 B2)
    for (const h of BODY_HEADERS) delete headers[h];
  }
  const crossOrigin = new URL(prev.url).origin !== next.origin;
  if (crossOrigin) {
    if (body !== undefined) return { refused: 'cross_origin_redirect_with_body' };
    // A bodyless request keeps no Content-Type on a new origin (R2 Q1)
    headers = Object.fromEntries(Object.entries(headers).filter(([k]) => CROSS_ORIGIN_SAFE.has(k) && !(k === 'content-type' && body === undefined)));
  }
  return { url: next.toString(), method, headers, ...(body !== undefined ? { body } : {}) };
}

/** The paid retry: exactly the request that returned the 402, plus the payment header. No other change */
export function paidRetry(pinned: PinnedRequest, paymentHeader: string): PinnedRequest {
  return { ...pinned, headers: { ...pinned.headers, 'payment-signature': paymentHeader } };
}

/**
 * Strict check of the PAYMENT-REQUIRED header before the SDK decoder sees it: one value, canonical base64, strict UTF-8 JSON
 * without duplicate keys, lone surrogates or unsafe numbers. Duplicate headers arrive joined by ", " and fail base64.
 */
export function strictPaymentRequired(h: string | null): { ok: true; value: unknown } | { refused: string } {
  if (h === null) return { refused: 'invalid_payment_required_header' };
  const raw = strictBase64(h.trim() === h ? h : null);
  if (!raw) return { refused: 'invalid_payment_required_header: base64' };
  let value: unknown;
  try { value = parseStrictJson(raw); } catch (e) { return { refused: `invalid_payment_required_header: ${e instanceof JsonRefused ? e.code : 'json'}` }; }
  return { ok: true, value };
}

/** Upper limit for a 402 response body (S2 §2-2): larger bodies are refused before anything is signed */
export const MAX_402_BODY_BYTES = 1024 * 1024;
const TCHARS = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]+";
const MEDIA_TYPE = new RegExp(`^(${TCHARS})/(${TCHARS})`);
const PARAM = new RegExp(`^[ \\t]*;[ \\t]*(${TCHARS})=(?:(${TCHARS})|"((?:[\\t \\x21\\x23-\\x5b\\x5d-\\x7e\\x80-\\xff]|\\\\[\\t \\x21-\\x7e\\x80-\\xff])*)")`);

/** Strict HTTP media type (RFC 9110 §8.3.1): type "/" subtype, then complete ";" name=value parameters only; nothing left over */
export function parseMediaType(v: string): { type: string; sub: string } | null {
  const s = v.replace(/^[ \t]+|[ \t]+$/g, '');
  const m = MEDIA_TYPE.exec(s);
  if (!m) return null;
  let rest = s.slice(m[0].length);
  while (rest.length) {
    const p = PARAM.exec(rest);
    if (!p) return null;
    rest = rest.slice(p[0].length);
  }
  return { type: m[1].toLowerCase(), sub: m[2].toLowerCase() };
}


/**
 * The 402 body (S2 §1, fixed rule). A body is a payment-requirement candidate when it is non-empty and either has a JSON media
 * type (application/json or any "+json" structured suffix) or its first byte after a UTF-8 BOM and JSON whitespace is '{'. A
 * candidate must pass strict JSON; if its top-level object has x402Version or accepts, it must equal the header structurally.
 * Anything else is an ordinary error body. A Content-Type that is repeated, joined or malformed cannot be classified: refused.
 * The body must be complete and uncompressed (R2 v2 A2/A3); a HEAD response has no body (R2 A4).
 */
export function check402Body(headers: Headers, body: Uint8Array, headerValue: unknown, method = 'GET'): { ok: true } | { refused: string } {
  const ct = headers.get('content-type');
  let json = false;
  if (ct !== null) {
    const m = ct.includes(',') ? null : parseMediaType(ct);
    if (!m) return { refused: 'payment_required_body: content_type_ambiguous' };
    json = (m.type === 'application' && m.sub === 'json') || m.sub.endsWith('+json');
  }
  // The 402 is requested uncompressed: a compressed body cannot be checked for completeness, so any coding but a single
  // "identity" is refused (R2 v2 A2/A3)
  const ce = headers.get('content-encoding');
  if (ce !== null && !/^[\t ]*identity[\t ]*$/i.test(ce)) return { refused: 'payment_required_body: content_encoding_unsupported' };
  if (method === 'HEAD') return body.byteLength === 0 ? { ok: true } : { refused: 'payment_required_body: head_with_body' };
  const declared = headers.get('content-length');
  if (declared !== null) {
    if (!/^\d+$/.test(declared.trim()) || Number(declared.trim()) !== body.byteLength) return { refused: 'payment_required_body: incomplete' };
  }
  if (body.byteLength === 0) return { ok: true };
  let i = 0;
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) i = 3;
  while (i < body.length && (body[i] === 0x20 || body[i] === 0x09 || body[i] === 0x0a || body[i] === 0x0d)) i++;
  if (!json && body[i] !== 0x7b) return { ok: true };
  let parsed: unknown;
  try { parsed = parseStrictJson(body); } catch (e) { return { refused: `payment_required_body: ${e instanceof JsonRefused ? e.code : 'json'}` }; }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: true };
  const keys = Object.keys(parsed);
  if (!keys.includes('x402Version') && !keys.includes('accepts')) return { ok: true };
  if (!deepEqual(parsed, headerValue)) return { refused: 'payment_required_body: differs_from_header' };
  return { ok: true };
}
