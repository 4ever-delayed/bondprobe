// 189: seller-side fixes from the scan of pay-server/src after 0.15.2 (body limits before reading, path matching
// without whole-template regexes, Bond v2 prepare TTL minimum).
import { describe, expect, it } from 'vitest';
import { readBodyCapped, BodyTooLarge } from '@bondprobe/pay-server/body';
import { openapiMatchPath } from '@bondprobe/pay-server/check402';

describe('189 request bodies are capped while reading', () => {
  it('a declared or streamed body over the limit is refused; a small one is read', async () => {
    await expect(readBodyCapped(new Request('https://x/', { method: 'POST', body: 'x'.repeat(20), headers: { 'content-length': '20' } }), 10)).rejects.toBeInstanceOf(BodyTooLarge);
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1000)); } });
    await expect(readBodyCapped(new Request('https://x/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit), 2500)).rejects.toBeInstanceOf(BodyTooLarge);
    expect(pulled).toBeLessThan(10);
    expect(await readBodyCapped(new Request('https://x/', { method: 'POST', body: 'abc' }), 10)).toBe('abc');
  });
});

describe('189 OpenAPI template matching', () => {
  it('matches segment by segment and stays fast on hostile templates', () => {
    expect(openapiMatchPath({}, ['/v1/vwap/{pair}'], '/v1/vwap/SOL-USDC')).toBe('/v1/vwap/{pair}');
    expect(openapiMatchPath({}, ['/f/{a}.{b}'], '/f/x.json')).toBe('/f/{a}.{b}');
    expect(openapiMatchPath({}, ['/v1/vwap/{pair}'], '/v1/vwap')).toBeNull();
    const hostile = '/' + '{a}'.repeat(40) + 'z';
    const t0 = Date.now();
    expect(openapiMatchPath({}, [hostile], '/' + 'a'.repeat(5000))).toBeNull();
    expect(Date.now() - t0).toBeLessThan(200);
  });
});
