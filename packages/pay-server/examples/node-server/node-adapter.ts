// node:http request ↔ standard Request/Response (uses the Node 20+ fetch API). Minimal glue for using @bondprobe/pay-server without a framework
import type { IncomingMessage, ServerResponse } from 'node:http';

/** Largest request body read (bytes); larger requests get 413 before anything else runs */
const MAX_REQUEST_BYTES = 1_000_000;

export function nodeHandler(fetchHandler: (req: Request) => Promise<Response>, origin: string, maxBytes = MAX_REQUEST_BYTES) {
  return async (inc: IncomingMessage, out: ServerResponse) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(inc.headers)) if (typeof v === 'string') headers.set(k, v); else if (Array.isArray(v)) headers.set(k, v.join(', '));
      const tooLarge = () => { out.statusCode = 413; out.setHeader('content-type', 'application/json'); out.end(JSON.stringify({ error: 'body_too_large' })); inc.destroy(); };
      if (Number(inc.headers['content-length'] ?? 0) > maxBytes) return tooLarge();
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of inc) { size += (c as Buffer).length; if (size > maxBytes) return tooLarge(); chunks.push(c as Buffer); }
      const body = chunks.length && inc.method !== 'GET' && inc.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
      const res = await fetchHandler(new Request(new URL(inc.url ?? '/', origin), { method: inc.method, headers, body }));
      out.statusCode = res.status;
      res.headers.forEach((v, k) => out.setHeader(k, v));
      out.end(Buffer.from(await res.arrayBuffer()));
    } catch (e) {
      out.statusCode = 500;
      out.setHeader('content-type', 'application/json');
      out.end(JSON.stringify({ error: 'internal_error' }));
      console.error(e);
    }
  };
}
