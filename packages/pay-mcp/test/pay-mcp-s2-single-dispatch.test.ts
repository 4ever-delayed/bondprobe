// The paid request is transmitted at most once — a real HTTP server counts what it received.
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { singleDispatchFetch } from '../src/single-dispatch.js';

let srv: http.Server; let base = ''; const got: { method: string; body: string; pay: string | undefined }[] = [];
let lastHeaders: http.IncomingHttpHeaders = {}; let lastRaw: string[] = [];
let mode = '421';
beforeAll(async () => {
  srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      got.push({ method: req.method!, body: b, pay: req.headers['payment-signature'] as string | undefined });
      lastHeaders = req.headers; lastRaw = req.rawHeaders;
      if (mode === 'many') { const pad: string[] = []; for (let i = 0; i < 2100; i++) pad.push(`x-p${i}`, '1'); res.writeHead(402, [...pad, 'content-encoding', 'gzip']); res.end('{}'); return; }
      if (mode === 'badgz') { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 1, 2, 3])); return; }
      if (mode === 'gz402') { const z = gzipSync('{"x":1}'); res.writeHead(402, { 'content-encoding': 'gzip' }); res.end(z); return; }
      if (mode === 'echo') { res.writeHead(200, { 'content-encoding': 'constructor' }); res.end('raw'); return; }
      if (mode === '421') { res.writeHead(421); res.end(); return; }
      if (mode === 'gzip') { const z = gzipSync('{"ok":true}'); res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': z.length, 'set-cookie': ['a=1', 'b=2'] }); res.end(z); return; }
      if (mode === 'slow') { setTimeout(() => { res.writeHead(200); res.end('late'); }, 2000); return; }
      res.writeHead(302, { location: '/elsewhere' }); res.end();
    });
  });
  srv.keepAliveTimeout = 5000;
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
});
afterAll(() => { srv.close(); });

describe('S2 single-dispatch transport', () => {
  it('a 421 is returned as is: the paid request reaches the server once (GET and POST)', async () => {
    mode = '421';
    for (const [method, body] of [['GET', undefined], ['POST', 'x']] as const) {
      got.length = 0;
      const r = await singleDispatchFetch(`${base}/paid`, { method, body, headers: { 'payment-signature': 'S' }, redirect: 'manual' });
      expect(r.status).toBe(421);
      expect(got).toEqual([{ method, body: body ?? '', pay: 'S' }]);
    }
  });
  it('decodes gzip like fetch, keeps repeated headers, never follows redirects', async () => {
    mode = 'gzip'; got.length = 0;
    const r = await singleDispatchFetch(`${base}/g`, {});
    expect(await r.text()).toBe('{"ok":true}');
    expect(r.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    mode = 'redirect'; got.length = 0;
    const r2 = await singleDispatchFetch(`${base}/r`, { redirect: 'manual' });
    expect(r2.status).toBe(302);
    expect(got).toHaveLength(1);
  });
  it('a timeout aborts; non-string bodies are refused before anything is sent', async () => {
    mode = 'slow';
    await expect(singleDispatchFetch(`${base}/s`, { signal: AbortSignal.timeout(100) })).rejects.toBeTruthy();
    got.length = 0;
    await expect(singleDispatchFetch(`${base}/s`, { method: 'POST', body: new Uint8Array([1]) })).rejects.toThrow('single_dispatch_body_type');
    expect(got).toHaveLength(0);
  });
  it('R2 v2: the defaults fetch would add are sent, the answer is asked uncompressed, a "constructor" coding is just unknown, __proto__ header survives', async () => {
    mode = 'echo';
    const r = await singleDispatchFetch(`${base}/e`, { method: 'POST', body: 'x', headers: JSON.parse('{"__proto__":"p","X-A":"1"}') as Record<string, string> });
    expect(await r.text()).toBe('raw');
    expect(lastHeaders).toMatchObject({ accept: '*/*', 'accept-language': '*', 'user-agent': 'node', 'content-type': 'text/plain;charset=UTF-8', 'content-length': '1', 'accept-encoding': 'identity', 'x-a': '1' });
    expect(lastRaw.map((x) => x.toLowerCase())).toContain('__proto__');
    const r2 = await singleDispatchFetch(`${base}/e`, { method: 'POST', body: 'x', headers: { 'Content-Type': 'application/json', 'User-Agent': 'agent' } });
    await r2.text();
    expect(lastHeaders).toMatchObject({ 'content-type': 'application/json', 'user-agent': 'agent' });
  });
  it('R2 v3: late headers are kept (no header-count limit), a 402 is not decoded, a broken gzip body errors, duplicate request headers refused', async () => {
    mode = 'many';
    const r = await singleDispatchFetch(`${base}/m`, {});
    expect(r.headers.get('content-encoding')).toBe('gzip');
    await r.arrayBuffer();
    mode = 'gz402';
    const r2 = await singleDispatchFetch(`${base}/z`, {});
    expect(r2.status).toBe(402);
    expect(new Uint8Array(await r2.arrayBuffer())[0]).toBe(0x1f);
    mode = 'badgz';
    const r3 = await singleDispatchFetch(`${base}/b`, {});
    await expect(r3.text()).rejects.toBeTruthy();
    got.length = 0;
    await expect(singleDispatchFetch(`${base}/d`, { headers: [['Accept', 'a'], ['accept', 'b']] })).rejects.toThrow('single_dispatch_duplicate_header');
    expect(got).toHaveLength(0);
  });
});
