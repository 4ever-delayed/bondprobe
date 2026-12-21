// S2 request pinning (design §1): caller headers checked before the first request, credentials dropped on a cross-origin
// redirect and never restored, cross-origin body forwarding refused, the paid retry repeats exactly the request that got
// the 402, and the PAYMENT-REQUIRED header is parsed strictly. Refusal codes name headers, never their values.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { createAgent } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';
import { check402Body, followRedirect, pinInitialRequest, strictPaymentRequired } from '../src/request-pin.js';

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const A = 'api.good.test', B = 'cdn.good.test';
const ENV: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: `${A},${B}`, X402_TRUSTED_PAY_TO: TRUSTED };
const SECRET = 'Bearer sk-live-SECRET-123';

const req = (): PaymentRequirements => ({
  scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60,
  extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 },
});
const prObj = (host: string) => ({ x402Version: 2, resource: { url: `https://${host}/paid` }, accepts: [req()] });
const r402 = (host: string, header?: string) => new Response('{}', { status: 402, headers: { 'payment-required': header ?? encodePaymentRequiredHeader(prObj(host) as never) } });

interface Seen { url: string; method: string; headers: Record<string, string>; body: string | null }
function setup(route: (r: Request, seen: Seen[]) => Response) {
  const policy = policyFromEnv(ENV);
  const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-pin-')), 'h.jsonl'), () => policy.mints);
  const signs: unknown[][] = [];
  const wallet = { address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return signs.length; }, async sign(...a: unknown[]) { signs.push(a); return 'SIGNED'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); } };
  const seen: Seen[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    seen.push({ url: r.url, method: r.method, headers: Object.fromEntries(r.headers), body: init?.body === undefined ? null : String(init.body) });
    return route(r, seen);
  }) as typeof fetch;
  const agent = createAgent({ policy, wallet: wallet as never, history, fetch: f, confirm: async () => 'accept' });
  return { agent, signs, seen, history };
}
const noLeak = (x: unknown) => expect(JSON.stringify(x)).not.toContain('SECRET');

describe('S2 request pinning — unit', () => {
  it('request pin: proxy-* and pseudo-headers refused; __proto__ kept as an ordinary header', () => {
    for (const h of ['Proxy-Foo', 'PROXY-Authenticate']) expect(pinInitialRequest({ url: `https://${A}/x`, headers: { [h]: 'v' } })).toEqual({ refused: `request_header_forbidden: ${h.toLowerCase()}` });
    expect(pinInitialRequest({ url: `https://${A}/x`, headers: { ':status': 'v' } })).toEqual({ refused: 'request_header_name_invalid' });
    expect(pinInitialRequest({ url: `https://${A}/x`, headers: { ':invalid': 'v' } })).toEqual({ refused: 'request_header_name_invalid' });
    const r = pinInitialRequest({ url: `https://${A}/x`, headers: JSON.parse('{"__proto__":"v"}') as Record<string, string> });
    expect(r).toMatchObject({ headers: { ['__proto__']: 'v' } });
    expect(Object.hasOwn((r as { headers: object }).headers, '__proto__')).toBe(true);
  });
  it('request pin: redirects drop body headers with the body; a bodyless cross-origin hop keeps no Content-Type', () => {
    const p = pinInitialRequest({ url: `https://${A}/x`, method: 'POST', body: 'b', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Language': 'en', 'Content-Location': '/l', Digest: 'd', Accept: 'a' } });
    if ('refused' in p) throw new Error('unexpected');
    const g = followRedirect(p, 303, new URL(`https://${A}/y`));
    expect(g).toEqual({ url: `https://${A}/y`, method: 'GET', headers: { accept: 'a' } });
    const q = pinInitialRequest({ url: `https://${A}/x`, headers: { 'Content-Type': 'text/plain', Accept: 'a' } });
    if ('refused' in q) throw new Error('unexpected');
    expect(followRedirect(q, 302, new URL(`https://${B}/y`))).toEqual({ url: `https://${B}/y`, method: 'GET', headers: { accept: 'a' } });
  });
  it('request pin: strict media type, any +json suffix, content codings, HEAD', () => {
    const enc = new TextEncoder();
    const H = (h: Record<string, string>) => new Headers(h);
    for (const ct of ['text/plain; charset', 'text/plain; charset="unterminated', 'text/plain;', 'text/plain x', 'text/plain; a=b c']) expect(check402Body(H({ 'content-type': ct }), enc.encode('x'), {})).toEqual({ refused: 'payment_required_body: content_type_ambiguous' });
    expect(check402Body(H({ 'content-type': 'text/plain; charset="utf\\-8"; q=1' }), enc.encode('x'), {})).toEqual({ ok: true });
    expect(check402Body(H({ 'content-type': 'model/example+json' }), enc.encode('not json'), {})).toMatchObject({ refused: expect.stringMatching(/^payment_required_body: /) });
    expect(check402Body(H({ 'content-encoding': 'compress' }), enc.encode('x'), {})).toEqual({ refused: 'payment_required_body: content_encoding_unsupported' });
    for (const ce of ['gzip, br', 'gzip', 'identity, gzip', 'gzip, identity', 'identity, identity', 'constructor', 'identity\u00a0']) expect(check402Body(H({ 'content-encoding': ce }), enc.encode('x'), {})).toEqual({ refused: 'payment_required_body: content_encoding_unsupported' });
    expect(check402Body(H({ 'content-encoding': 'identity', 'content-length': '5' }), enc.encode('x'), {})).toEqual({ refused: 'payment_required_body: incomplete' });
    expect(check402Body(H({ 'content-encoding': 'Identity', 'content-length': '1' }), enc.encode('x'), {})).toEqual({ ok: true });
    expect(check402Body(H({ 'content-length': '120' }), new Uint8Array(), {}, 'HEAD')).toEqual({ ok: true });
    expect(check402Body(H({}), enc.encode('x'), {}, 'HEAD')).toEqual({ refused: 'payment_required_body: head_with_body' });
  });
  it('refuses transport and payment headers (any case), URL credentials, bad methods; names only, no values', () => {
    for (const h of ['Host', 'content-length', 'Transfer-Encoding', 'Connection', 'Proxy-Authorization', ':authority', 'PAYMENT-SIGNATURE', 'X-Payment']) {
      const r = pinInitialRequest({ url: `https://${A}/x`, headers: { [h]: SECRET } });
      expect(r).toEqual({ refused: `request_header_forbidden: ${h.toLowerCase()}` });
    }
    expect(pinInitialRequest({ url: `https://user:pw@${A}/x` })).toEqual({ refused: 'request_url_has_credentials' });
    expect(pinInitialRequest({ url: `ftp://${A}/x` })).toEqual({ refused: 'request_url_scheme' });
    expect(pinInitialRequest({ url: `https://${A}/x`, method: 'TRACE' })).toEqual({ refused: 'request_method_invalid' });
    expect(pinInitialRequest({ url: `https://${A}/x`, body: 'b' })).toEqual({ refused: 'request_body_with_get_or_head' });
    expect(pinInitialRequest({ url: `https://${A}/x`, headers: { Accept: 'a', accept: 'b' } })).toEqual({ refused: 'request_header_duplicate: accept' });
    expect(pinInitialRequest({ url: `https://${A}/x`, headers: { 'x-a': 'a\r\nx-b: c' } })).toEqual({ refused: 'request_header_value_invalid: x-a' });
    expect(pinInitialRequest({ url: `https://${A}/x?q=1#frag` })).toMatchObject({ url: `https://${A}/x?q=1`, method: 'GET' });
  });

  it('redirect rules: 303 and POST 301/302 become GET without body; same-origin keeps headers; cross-origin drops credentials and refuses a body', () => {
    const post = { url: `https://${A}/x`, method: 'POST', headers: { authorization: SECRET, 'content-type': 'application/json', 'x-api-key': 'k', accept: '*/*' }, body: '{}' };
    expect(followRedirect(post, 303, new URL(`https://${A}/y`))).toEqual({ url: `https://${A}/y`, method: 'GET', headers: { authorization: SECRET, 'x-api-key': 'k', accept: '*/*' } });
    expect(followRedirect(post, 302, new URL(`https://${B}/y`))).toEqual({ url: `https://${B}/y`, method: 'GET', headers: { accept: '*/*' } });
    expect(followRedirect(post, 307, new URL(`https://${A}/y`))).toMatchObject({ method: 'POST', body: '{}', headers: { authorization: SECRET } });
    for (const s of [307, 308]) expect(followRedirect(post, s, new URL(`https://${B}/y`))).toEqual({ refused: 'cross_origin_redirect_with_body' });
    expect(followRedirect(post, 307, new URL(`https://u:p@${A}/y`))).toEqual({ refused: 'redirect_url_has_credentials' });
    // http → https on the same host is a different origin
    const get = { url: `http://${A}/x`, method: 'GET', headers: { cookie: 'c=SECRET' } };
    expect(followRedirect(get, 301, new URL(`https://${A}/x`))).toEqual({ url: `https://${A}/x`, method: 'GET', headers: {} });
  });

  it('PAYMENT-REQUIRED: strict base64 and strict JSON; joined duplicates, duplicate keys, unsafe numbers refused', () => {
    const ok = encodePaymentRequiredHeader(prObj(A) as never);
    expect(strictPaymentRequired(ok)).toMatchObject({ ok: true });
    expect(strictPaymentRequired(null)).toEqual({ refused: 'invalid_payment_required_header' });
    expect(strictPaymentRequired(`${ok}, ${ok}`)).toEqual({ refused: 'invalid_payment_required_header: base64' });
    expect(strictPaymentRequired(` ${ok}`)).toEqual({ refused: 'invalid_payment_required_header: base64' });
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    expect(strictPaymentRequired(b64('{"x402Version":2,"x402Version":2}'))).toEqual({ refused: 'invalid_payment_required_header: duplicate_key' });
    expect(strictPaymentRequired(b64('{"x402Version":9007199254740993}'))).toEqual({ refused: 'invalid_payment_required_header: unsafe_integer' });
    expect(strictPaymentRequired(b64('{"x402Version":2.5}'))).toEqual({ refused: 'invalid_payment_required_header: not_integer' });
  });
});

describe('S2 402 body rule — unit', () => {
  const H = prObj(A);
  const enc = (s: string) => new TextEncoder().encode(s);
  const hd = (o: Record<string, string>) => new Headers(o);
  it('candidates: JSON media type or leading "{" (after BOM/whitespace); must be strict JSON and equal the header', () => {
    expect(check402Body(hd({ 'content-type': 'application/json' }), enc(JSON.stringify(H)), H)).toEqual({ ok: true });
    // key order does not matter
    const reordered = JSON.stringify({ accepts: H.accepts, resource: H.resource, x402Version: 2 });
    expect(check402Body(hd({}), enc(`  ${reordered}`), H)).toEqual({ ok: true });
    expect(check402Body(hd({ 'content-type': 'application/problem+json' }), enc(JSON.stringify({ ...H, accepts: [] })), H)).toEqual({ refused: 'payment_required_body: differs_from_header' });
    // truncated JSON (starts with '{' even under text/plain) is not reclassified as an ordinary body
    const cut = check402Body(hd({ 'content-type': 'text/plain' }), enc('{"accepts":[] '), H);
    expect(cut).toHaveProperty('refused');
    expect((cut as { refused: string }).refused).toMatch(/^payment_required_body: /);
    expect(check402Body(hd({ 'content-type': 'application/json' }), enc('{"a":1,"a":2}'), H)).toEqual({ refused: 'payment_required_body: duplicate_key' });
    expect(check402Body(hd({}), enc('\uFEFF{"x402Version":2}'), H)).toEqual({ refused: 'payment_required_body: bom' });
  });
  it('ordinary error bodies pass; ambiguous Content-Type and incomplete bodies are refused', () => {
    expect(check402Body(hd({ 'content-type': 'text/html' }), enc('<h1>Payment required</h1>'), H)).toEqual({ ok: true });
    expect(check402Body(hd({ 'content-type': 'application/json' }), enc('{"error":"pay"}'), H)).toEqual({ ok: true });
    expect(check402Body(hd({}), enc(''), H)).toEqual({ ok: true });
    for (const ct of ['application/json, text/plain', 'text/plain, application/json', 'json', '']) {
      expect(check402Body(hd({ 'content-type': ct }), enc('x'), H)).toEqual({ refused: 'payment_required_body: content_type_ambiguous' });
    }
    expect(check402Body(hd({ 'content-length': '100' }), enc('short'), H)).toEqual({ refused: 'payment_required_body: incomplete' });
    expect(check402Body(hd({ 'content-length': '5', 'content-encoding': 'gzip' }), enc('decoded body longer'), H)).toEqual({ refused: 'payment_required_body: content_encoding_unsupported' });
  });
});

describe('S2 request pinning — through the agent', () => {
  it('a forbidden caller header is refused before any request; the value is not echoed', async () => {
    const t = setup(() => r402(A));
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid`, headers: { authorization: SECRET, 'X-PAYMENT': SECRET } });
    expect(r.result).toBe('refused');
    expect(r.reasons).toEqual(['request_header_forbidden: x-payment']);
    expect(t.seen).toHaveLength(0);
    expect(t.signs).toHaveLength(0);
    noLeak(r); noLeak(t.history.list());
  });

  it('cross-origin redirect: credentials dropped, and the paid retry does not restore them', async () => {
    const t = setup((r) => (new URL(r.url).host === A ? new Response(null, { status: 302, headers: { location: `https://${B}/paid` } }) : r.headers.get('payment-signature') ? new Response('{"ok":true}', { status: 200 }) : r402(B)));
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid`, headers: { authorization: SECRET, cookie: 'c=SECRET', 'x-api-key': 'SECRET', accept: 'application/json' } });
    expect(r.result).toBe('paid');
    expect(t.seen.map((s) => s.url)).toEqual([`https://${A}/paid`, `https://${B}/paid`, `https://${B}/paid`]);
    expect(t.seen[0].headers.authorization).toBe(SECRET);
    for (const s of t.seen.slice(1)) {
      expect(s.headers).not.toHaveProperty('authorization');
      expect(s.headers).not.toHaveProperty('cookie');
      expect(s.headers).not.toHaveProperty('x-api-key');
      expect(s.headers.accept).toBe('application/json');
    }
    expect(t.seen[2].headers['payment-signature']).toBe('SIGNED');
  });

  it('POST + 303: the 402 came from a GET without body, so the paid retry is that GET (no body restored)', async () => {
    const t = setup((r) => (new URL(r.url).pathname === '/submit' ? new Response(null, { status: 303, headers: { location: `https://${A}/paid` } }) : r.headers.get('payment-signature') ? new Response('{}', { status: 200 }) : r402(A)));
    const r = await t.agent.payAndFetch({ url: `https://${A}/submit`, method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } });
    expect(r.result).toBe('paid');
    expect(t.seen.map((s) => [s.method, s.body])).toEqual([['POST', '{"a":1}'], ['GET', null], ['GET', null]]);
    expect(t.seen[2].headers).not.toHaveProperty('content-type');
  });

  it('POST + cross-origin 307 → refused before the second request, nothing signed', async () => {
    const t = setup(() => new Response(null, { status: 307, headers: { location: `https://${B}/paid` } }));
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid`, method: 'POST', body: '{"a":1}' });
    expect(r.result).toBe('refused');
    expect(r.reasons).toEqual(['cross_origin_redirect_with_body']);
    expect(t.seen).toHaveLength(1);
    expect(t.signs).toHaveLength(0);
  });

  it('same-origin request: paid retry repeats method, body and headers exactly, plus only the payment header', async () => {
    const t = setup((r) => (r.headers.get('payment-signature') ? new Response('{}', { status: 200 }) : r402(A)));
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid#frag`, method: 'PUT', body: 'B', headers: { 'content-type': 'text/plain', 'x-trace': 't' } });
    expect(r.result).toBe('paid');
    expect(t.seen).toHaveLength(2);
    const [a, b] = t.seen;
    expect(a.url).toBe(`https://${A}/paid`);
    expect({ ...b, headers: Object.fromEntries(Object.entries(b.headers).filter(([k]) => k !== 'payment-signature')) }).toEqual(a);
  });

  it('a 402 whose JSON body disagrees with the header → refused, nothing signed', async () => {
    const t = setup(() => new Response(JSON.stringify({ ...prObj(A), accepts: [{ ...req(), amount: '1' }] }), { status: 402, headers: { 'content-type': 'application/json', 'payment-required': encodePaymentRequiredHeader(prObj(A) as never) } }));
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid` });
    expect(r.reasons).toEqual(['payment_required_body: differs_from_header']);
    expect(t.signs).toHaveLength(0);
  });

  it('a 402 with a non-strict PAYMENT-REQUIRED header (duplicate key) → refused, nothing signed', async () => {
    const bad = Buffer.from(JSON.stringify(prObj(A)).replace('{"x402Version":2', '{"x402Version":2,"x402Version":2'), 'utf8').toString('base64');
    const t = setup(() => r402(A, bad));
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid` });
    expect(r.result).toBe('refused');
    expect(r.reasons).toEqual(['invalid_payment_required_header: duplicate_key']);
    expect(t.signs).toHaveLength(0);
  });
});
