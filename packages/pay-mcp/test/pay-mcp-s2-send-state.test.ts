// S2 send state (design §6): the send state only moves not_started → started, set just before the send call.
// A signed attempt whose send never started is refused with signedButNotSent, sends nothing, and releases its cap use;
// once the send started, failures stay signed-and-counted (unknown / failed), as before.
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
const A = 'api.good.test';
const ENV: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: A, X402_TRUSTED_PAY_TO: TRUSTED };
const req = (): PaymentRequirements => ({ scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 } });
const pr = { x402Version: 2, resource: { url: `https://${A}/paid` }, accepts: [req()] };

function setup(opts: { onSign?: (policy: ReturnType<typeof policyFromEnv>) => void; paid?: () => Response; paidRequestTimeoutMs?: number } = {}) {
  const policy = policyFromEnv(ENV);
  const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-send-')), 'h.jsonl'), () => policy.mints);
  let signs = 0;
  const wallet = { address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return signs; }, async sign() { signs++; opts.onSign?.(policy); return 'SIGNED'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); } };
  const paidSends: string[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    if (r.headers.get('payment-signature')) { paidSends.push(r.url); return opts.paid ? opts.paid() : new Response('{}', { status: 200 }); }
    return new Response(null, { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
  }) as typeof fetch;
  const agent = createAgent({ policy, wallet: wallet as never, history, fetch: f, confirm: async () => 'accept', ...(opts.paidRequestTimeoutMs !== undefined ? { paidRequestTimeoutMs: opts.paidRequestTimeoutMs } : {}) });
  return { agent, history, paidSends, signs: () => signs };
}

describe('S2 send state', () => {
  it('target refused by the allowlist after signing, before the send call → signedButNotSent, 0 sends, caps released', async () => {
    const t = setup({ onSign: (p) => { (p as { allowedDomains: string[] }).allowedDomains = []; } });
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid` });
    expect(r.result).toBe('refused');
    expect(r.signedButNotSent).toBe(true);
    expect(r.reasons![0]).toMatch(/^send_target_blocked_before_send: domain_not_allowed/);
    expect(t.paidSends).toHaveLength(0);
    expect(t.signs()).toBe(1);
    expect(t.history.list()).toHaveLength(1);
    expect(t.history.list()[0]).toMatchObject({ result: 'refused', signed: true, sent: false });
    expect(t.history.today().count).toBe(0);
    expect(t.history.recipientToday(TRUSTED).count).toBe(0);
  });

  it('failure after the send call started (connection dropped) → still unknown, signed and counted, no signedButNotSent', async () => {
    const t = setup({ paid: () => { throw new TypeError('fetch failed'); } });
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid` });
    expect(r.result).toBe('unknown');
    expect(r.signedButNotSent).toBeUndefined();
    expect(t.paidSends).toHaveLength(1);
    expect(t.history.list()[0]).toMatchObject({ result: 'unknown', signed: true });
    expect(t.history.list()[0].sent).toBeUndefined();
    expect(t.history.today().count).toBe(1);
  });

  it('history: only entries marked sent:false are left out of the caps; older entries without the field still count', () => {
    const policy = policyFromEnv(ENV);
    const h = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-send-')), 'h.jsonl'), () => policy.mints);
    const at = new Date().toISOString();
    h.add({ at, url: 'https://x/', host: 'x', result: 'paid', signed: true, mint: USDC, amount: '1000', payTo: TRUSTED });
    h.add({ at, url: 'https://x/', host: 'x', result: 'refused', signed: true, sent: false, mint: USDC, amount: '1000', payTo: TRUSTED });
    h.add({ at, url: 'https://x/', host: 'x', result: 'unknown', signed: true, sent: true, mint: USDC, amount: '1000', payTo: TRUSTED });
    expect(h.today().count).toBe(2);
  });
  it('an error while building the paid request (invalid timeout) happens before the send state changes (R2 A2)', async () => {
    const t = setup({ paidRequestTimeoutMs: -1 });
    const r = await t.agent.payAndFetch({ url: `https://${A}/paid` });
    expect(r.result).toBe('refused');
    expect(r.signedButNotSent).toBe(true);
    expect(r.reasons![0]).toBe('send_failed_before_send: nothing was sent');
    expect(t.paidSends).toHaveLength(0);
    expect(t.history.list()[0]).toMatchObject({ result: 'refused', signed: true, sent: false });
    expect(t.history.today().count).toBe(0);
  });
  it('with paidFetch set, the x402 request and the paid retry both use it (same transport for both legs; R2 v2 A1)', async () => {
    const policy = policyFromEnv(ENV);
    const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-legs-')), 'h.jsonl'), () => policy.mints);
    const wallet = { address: 'BUYER', network: NETWORKS.devnet, signedCount: 0, async sign() { return 'SIGNED'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); } };
    const legs: string[] = [];
    const plain = (async () => { legs.push('fetch'); return new Response('{}', { status: 500 }); }) as typeof fetch;
    const single = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      legs.push(r.headers.get('payment-signature') ? 'single:paid' : 'single:first');
      return r.headers.get('payment-signature') ? new Response('{}', { status: 200 }) : new Response(null, { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
    }) as typeof fetch;
    const agent = createAgent({ policy, wallet: wallet as never, history, fetch: plain, paidFetch: single, confirm: async () => 'accept' });
    const r = await agent.payAndFetch({ url: `https://${A}/paid` });
    expect(r.result).toBe('paid');
    expect(legs).toEqual(['single:first', 'single:paid']);
  });
});
