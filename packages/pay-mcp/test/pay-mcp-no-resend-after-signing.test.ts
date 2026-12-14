// pay-mcp: once a payment is signed, the signed request goes out exactly once. No automatic resend, no second signature,
// no redirect followed with the payment header. A retry with a new signature is how sellers double-settle (x402 #4367);
// pay-mcp avoids it by never retrying on its own and by recording the signed attempt so caps still count it.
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

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const HOST = 'api.good.test';
const BASE: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: TRUSTED };
const DECL = { 'payment-identifier': { info: { required: false }, schema: { type: 'object' } } };

const req = (): PaymentRequirements => ({
  scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60,
  extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 },
});
const r402 = (extensions?: Record<string, unknown>) => {
  const pr = { x402Version: 2, resource: { url: `https://${HOST}/paid` }, accepts: [req()], ...(extensions ? { extensions } : {}) };
  return new Response(JSON.stringify(pr), { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
};

/** paid: what the seller does with the signed request. Records every request and every one carrying a payment header */
function setup(paid: () => Response, opts: { env?: PolicyEnv; extensions?: Record<string, unknown>; paymentId?: boolean } = {}) {
  const policy = policyFromEnv(opts.env ?? BASE);
  const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-noresend-')), 'h.jsonl'), () => policy.mints);
  const signs: unknown[][] = [];
  const wallet = { address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return signs.length; }, async sign(...a: unknown[]) { signs.push(a); return `SIGNED-${signs.length}`; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); } };
  const requests: string[] = [];
  const paidHeaders: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    requests.push(r.url);
    const sig = r.headers.get('payment-signature');
    if (sig) { paidHeaders.push(sig); return paid(); }
    return new URL(r.url).pathname === '/paid' ? r402(opts.extensions) : new Response('other', { status: 200 });
  }) as typeof fetch;
  const agent = createAgent({ policy, wallet: wallet as never, history, fetch: f, confirm: async () => 'accept', ...(opts.paymentId ? { paymentId: true } : {}) });
  return { agent, signs, requests, paidHeaders, history };
}
const U = { url: `https://${HOST}/paid` };

describe('pay-mcp: the signed request is sent once, never resent', () => {
  it('connection drops after signing → one signature, one paid send, no hidden retry; result unknown and counted', async () => {
    for (const thrown of [new TypeError('fetch failed'), new Error('socket hang up'), Object.assign(new Error('timeout'), { name: 'TimeoutError' })]) {
      const t = setup(() => { throw thrown; });
      const r = await t.agent.payAndFetch(U);
      expect(r.result).toBe('unknown');
      expect(r.reasons!.join(' ')).toContain('network_error_after_signing');
      expect(t.signs).toHaveLength(1);
      expect(t.paidHeaders).toEqual(['SIGNED-1']);
      expect(t.requests).toEqual([`https://${HOST}/paid`, `https://${HOST}/paid`]);
      expect(t.history.list()[0]).toMatchObject({ result: 'unknown', signed: true });
      expect(t.history.today().count).toBe(1);
    }
  });

  it('seller answers 5xx or 409 after the signed request → not resent, not signed again', async () => {
    for (const status of [500, 502, 503, 409]) {
      const t = setup(() => new Response('{}', { status }));
      const r = await t.agent.payAndFetch(U);
      expect(r.result).not.toBe('paid');
      expect(t.signs).toHaveLength(1);
      expect(t.paidHeaders).toHaveLength(1);
      expect(t.requests).toHaveLength(2);
    }
  });

  it('redirect after the signed request → not followed, the payment header never reaches the redirect target', async () => {
    for (const status of [301, 302, 307, 308]) {
      const t = setup(() => new Response(null, { status, headers: { location: `https://${HOST}/elsewhere` } }));
      const r = await t.agent.payAndFetch(U);
      expect(r.result).not.toBe('paid');
      expect(t.signs).toHaveLength(1);
      expect(t.paidHeaders).toHaveLength(1);
      expect(t.requests).not.toContain(`https://${HOST}/elsewhere`);
    }
  });

  it('X402_PAYMENT_ID=on and the seller declares it → still one signature and one send; the id is returned so the caller can check the seller', async () => {
    const t = setup(() => { throw new TypeError('fetch failed'); }, { extensions: DECL, paymentId: true });
    const r = await t.agent.payAndFetch(U);
    expect(r.result).toBe('unknown');
    expect(r.payment?.paymentId).toMatch(/^pay_[0-9a-f]{32}$/);
    expect(t.signs).toHaveLength(1);
    expect(t.paidHeaders).toHaveLength(1);
    expect(t.history.list()[0]).toMatchObject({ result: 'unknown', signed: true, paymentId: r.payment?.paymentId });
  });

  it('a new call after an unknown result is a new payment under the same caps (no silent second charge past the daily limit)', async () => {
    const t = setup(() => { throw new TypeError('fetch failed'); }, { env: { ...BASE, X402_MAX_USD_PER_DAY: '0.03' } });
    expect((await t.agent.payAndFetch(U)).result).toBe('unknown');
    const again = await t.agent.payAndFetch(U);
    expect(again.result).toBe('refused');
    expect(again.reasons!.join()).toContain('over_daily_usd_limit');
    expect(t.signs).toHaveLength(1);
    expect(t.paidHeaders).toHaveLength(1);
  });
});
