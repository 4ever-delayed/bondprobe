// pay-mcp fixes from the 2026-12-06 external review (183): a malformed receipt never skips the history record, Base-only
// networks refuse Solana, the confirmation names the HTTP request, oversized paid responses are recorded, Bond requests never
// follow redirects and Bond v2 accept confirms against the full price, proof bundles need a receipt to be verified.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import { createAgent, type ConfirmAnswer } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';
import { checkReceipt, RECEIPT_HEADER } from '@bondprobe/pay-mcp/receipt';
import { evmConfigFromEnv } from '@bondprobe/pay-mcp/evm-config';
import { readCapped, ResponseTooLarge } from '@bondprobe/pay-mcp/read-capped';
import type { Wallet } from '@bondprobe/pay-mcp/wallet';

const TRUSTED = Keypair.generate().publicKey.toBase58();
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const HOST = 'api.good.test';
const BASE: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: TRUSTED };
const req = (o: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: 'exact', network: NETWORKS.devnet as never, asset: USDC, amount: '20000', payTo: TRUSTED, maxTimeoutSeconds: 60,
  extra: { feePayer: 'FEE', name: 'USDC', decimals: 6 }, ...o,
});
const r402 = (accepts: PaymentRequirements[]) => {
  const pr = { x402Version: 2, resource: { url: `https://${HOST}/paid` }, accepts };
  return new Response(JSON.stringify(pr), { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } });
};
const paidOk = (body: BodyInit = JSON.stringify({ ok: true }), extra: Record<string, string> = {}) => new Response(body, { status: 200, headers: {
  'payment-response': encodePaymentResponseHeader({ success: true, transaction: 'TXID', network: NETWORKS.devnet as never, payer: 'P' }), ...extra } });

function agentWith(env: PolicyEnv, handler: (r: Request) => Response, confirm: ConfirmAnswer = 'accept', evm?: ReturnType<typeof evmConfigFromEnv>) {
  const dir = mkdtempSync(join(tmpdir(), 'paymcp183-'));
  const policy = policyFromEnv(env);
  const history = jsonlHistory(join(dir, 'h.jsonl'), () => policy.mints);
  let signed = 0;
  const wallet = { address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return signed; }, async sign() { signed++; return 'SIGNED'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('unused'); } } as unknown as Wallet;
  const confirms: string[] = [];
  const f = (async (i: RequestInfo | URL, init?: RequestInit) => handler(new Request(i, init))) as typeof fetch;
  const agent = createAgent({ policy, wallet, history, fetch: f, confirm: async (m) => { confirms.push(m); return confirm; }, ...(evm ? { evm } : {}) });
  return { agent, history, confirms, signed: () => signed };
}
const b64 = (s: string) => Buffer.from(s).toString('base64url');

describe('183 high: a malformed receipt never skips the record', () => {
  it('checkReceipt does not throw on null, numbers, arrays or non-object fields', async () => {
    const e = { method: 'GET', url: 'https://x/p', responseBody: new ArrayBuffer(0), payment: { network: 'n', asset: 'a', amount: '1', payTo: 'p' } };
    for (const payload of ['null', '5', '"s"', '[]', '{"v":1,"kind":"agent402.x402-receipt","signer":"11111111111111111111111111111111","request":null,"response":7,"payment":"x"}']) {
      const r = await checkReceipt(`${b64(payload)}.${b64('sig')}`, e);
      expect(r.verified).toBe(false);
      expect(r.reasons.length).toBeGreaterThan(0);
    }
  });
  it('a paid response with a null receipt is still recorded as a signed payment and counts toward the caps', async () => {
    const t = agentWith(BASE, (r) => {
      if (!r.headers.get('payment-signature')) return r402([req()]);
      return paidOk(undefined, { [RECEIPT_HEADER]: `${b64('null')}.${b64('x')}` });
    });
    const r = await t.agent.payAndFetch({ url: `https://${HOST}/paid` });
    expect(r.result).toBe('paid');
    expect(r.receipt).toMatchObject({ verified: false, reasons: ['receipt_malformed'] });
    const h = t.history.list();
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ result: 'paid', signed: true });
  });
  it('a paid response over the size limit is recorded as signed with an unknown result', async () => {
    const t = agentWith(BASE, (r) => (r.headers.get('payment-signature') ? paidOk(new Uint8Array(33 * 1024 * 1024)) : r402([req()])));
    const r = await t.agent.payAndFetch({ url: `https://${HOST}/paid` });
    expect(r.result).toBe('unknown');
    expect(r.reasons!.join(' ')).toMatch(/response_too_large/);
    expect(t.history.list()[0]).toMatchObject({ result: 'unknown', signed: true });
  }, 60_000);
});

describe('183 medium fixes', () => {
  it('X402_ALLOWED_NETWORKS=base refuses a Solana option even with a Solana key loaded', async () => {
    const evm = evmConfigFromEnv({ X402_ALLOWED_NETWORKS: 'base', X402_NETWORK: 'devnet' } as never);
    expect(evm.allowedChains).toEqual(['base']);
    const t = agentWith(BASE, (r) => (r.headers.get('payment-signature') ? paidOk() : r402([req()])), 'accept', evm);
    const r = await t.agent.payAndFetch({ url: `https://${HOST}/paid` });
    expect(r.result).toBe('refused');
    expect(r.reasons!.join(' ')).toMatch(/network_not_allowed: solana/);
    expect(t.signed()).toBe(0);
  });
  it('the confirmation names the method, the URL actually paid and the body', async () => {
    const t = agentWith({ ...BASE, X402_CONFIRM_ABOVE_USD: '0.01' }, (r) => (r.headers.get('payment-signature') ? paidOk() : r402([req()])));
    await t.agent.payAndFetch({ url: `https://${HOST}/paid`, method: 'POST', body: '{"q":"hello"}' });
    expect(t.confirms[0]).toContain(`POST https://${HOST}/paid`);
    expect(t.confirms[0]).toContain('body 13 bytes');
  });
  it('readCapped refuses a body over the limit, by declared length or by streamed size', async () => {
    await expect(readCapped(new Response('x'.repeat(10)), 5)).rejects.toBeInstanceOf(ResponseTooLarge);
    expect(new TextDecoder().decode(await readCapped(new Response('abc'), 5))).toBe('abc');
  });
});

describe('183 Bond request and accept rules (source checks)', () => {
  const src = (f: string) => readFileSync(new URL('../src/' + f, import.meta.url), 'utf8');
  it('Bond v1 and v2 seller requests never follow redirects and read at most 1 MB', () => {
    for (const f of ['bond-job.ts', 'bond-v2.ts']) {
      expect(src(f)).toMatch(/redirect: 'error'/);
      expect(src(f)).toMatch(/readCappedText\(r, 1_000_000\)/);
    }
  });
  it('Bond v2 accept asks for confirmation against the full price, not only the balance', () => {
    expect(src('bond-v2.ts')).toMatch(/askHuman\(d, a, st\.price, `Accept/);
  });
});
