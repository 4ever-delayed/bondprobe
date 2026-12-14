// The unpaid 402 must not wait on a slow facilitator /supported answer or a slow receiving-account RPC read.
// Locks in: a slow facilitator is skipped after supportedTimeoutMs (next facilitator quoted), a late answer is kept for
// the next request, a slow receiving-account check goes on as when the check fails, and fast paths give the same 402 as before.
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import type { FacilitatorClient } from '@x402/core/server';
import type { SettleResponse, SupportedResponse } from '@x402/core/types';
import { SOLANA_MAINNET, USDC_MAINNET, type ChainReader, type LedgerEntry } from '@bondprobe/pay-server';
import { clearSupportedCache, SUPPORTED_TIMEOUT_MS, withTimeLimit } from '@bondprobe/pay-server/x402';
import { ataOf, SPL_TOKEN } from '@bondprobe/pay-server/chain';
import { BASE_MAINNET } from '@bondprobe/pay-server/evm';
import { type PaidRoute, paidRouteHandler, storageLedger } from '@bondprobe/pay-server/route';

const pk = () => Keypair.generate().publicKey.toBase58();
const PAY_TO = pk();
const FEE_A = pk();
const FEE_B = pk();
const URL_ = 'https://seller.example/x402/job';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function solClient(feePayer: string, delayMs = 0, calls?: { n: number }): FacilitatorClient {
  return {
    async getSupported() {
      if (calls) calls.n++;
      if (delayMs) await sleep(delayMs);
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: SOLANA_MAINNET, extra: { feePayer } }], extensions: [], signers: {} } as SupportedResponse;
    },
    async verify() { return { isValid: true, payer: 'P' } as never; },
    async settle(): Promise<SettleResponse> { return { success: true, transaction: 'S', network: SOLANA_MAINNET as SettleResponse['network'], payer: 'P' }; },
  };
}
function evmClient(delayMs = 0, calls?: { n: number }): FacilitatorClient {
  return {
    async getSupported() {
      if (calls) calls.n++;
      if (delayMs) await sleep(delayMs);
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE_MAINNET }], extensions: [], signers: {} } as SupportedResponse;
    },
    async verify() { return { isValid: true, payer: 'P' } as never; },
    async settle(): Promise<SettleResponse> { return { success: true, transaction: '0x1', network: BASE_MAINNET as SettleResponse['network'], payer: 'P' }; },
  };
}

const route: PaidRoute = {
  path: '/x402/job', priceUsd: 0.05, description: 'counts words',
  fromQuery: (q) => q.get('text'),
  check: (input) => (input.trim() ? null : 'send some text'),
  run: async (input) => ({ words: input.trim().split(/\s+/).length }),
};
const ledger = () => {
  const store = new Map<string, LedgerEntry>();
  return storageLedger({ get: async (k) => store.get(k), put: async (k, e) => { store.set(k, e); }, delete: async (k) => { store.delete(k); } });
};
async function solChain(accountsDelayMs = 0): Promise<ChainReader> {
  const usdcAta = await ataOf(PAY_TO, USDC_MAINNET.mint, SPL_TOKEN);
  return {
    async loadTx() { return null; },
    async recentSignatures() { return []; },
    async accounts(addrs) {
      if (accountsDelayMs) await sleep(accountsDelayMs);
      return { slot: 1, accounts: addrs.map((a) => (a === usdcAta ? { owner: SPL_TOKEN, data: new Uint8Array(165) } : null)) };
    },
  };
}
async function timed(h: (r: Request) => Promise<Response | null>) {
  const t = Date.now();
  const r = (await h(new Request(URL_)))!;
  return { r, ms: Date.now() - t, body: await r.json() as { accepts: { extra?: { feePayer?: string } }[] } };
}

describe('withTimeLimit', () => {
  it('returns the value when in time, the fallback when late, and the default /supported limit is 8 s', async () => {
    expect(await withTimeLimit(Promise.resolve(1), 50, 'late')).toBe(1);
    expect(await withTimeLimit(sleep(200).then(() => 1), 20, 'late')).toBe('late');
    await expect(withTimeLimit(Promise.reject(new Error('x')), 50, 'late')).rejects.toThrow('x');
    expect(SUPPORTED_TIMEOUT_MS).toBe(8_000);
  });
});

describe('unpaid 402 time limits (Solana)', () => {
  it('skips a slow first facilitator after supportedTimeoutMs and quotes the next one', async () => {
    clearSupportedCache();
    const chain = await solChain();
    const h2 = paidRouteHandler(route, () => ({
      payTo: PAY_TO, chain, ledger: ledger(),
      facilitators: [{ name: 'slow', assets: ['USDC'], client: solClient(FEE_A, 1_000) }, { name: 'fast', assets: ['USDC'], client: solClient(FEE_B) }],
      gate: { supportedTimeoutMs: 50, confirmDelaysMs: [] },
    }));
    const { r, ms, body } = await timed(h2);
    expect(r.status).toBe(402);
    expect(ms).toBeLessThan(600);
    expect(body.accepts[0].extra?.feePayer).toBe(FEE_B);
  });

  it('keeps a late answer: the next request quotes the first facilitator again', async () => {
    clearSupportedCache();
    const chain = await solChain();
    const h = paidRouteHandler(route, () => ({
      payTo: PAY_TO, ledger: ledger(), chain,
      facilitators: [{ name: 'late', assets: ['USDC'], client: solClient(FEE_A, 150) }, { name: 'fast', assets: ['USDC'], client: solClient(FEE_B) }],
      gate: { supportedTimeoutMs: 30, confirmDelaysMs: [] },
    }));
    expect((await timed(h)).body.accepts[0].extra?.feePayer).toBe(FEE_B);
    await sleep(300);
    const second = await timed(h);
    expect(second.r.status).toBe(402);
    expect(second.body.accepts[0].extra?.feePayer).toBe(FEE_A);
  });

  it('does not wait on a slow receiving-account check: same 402 as a fast check', async () => {
    clearSupportedCache();
    const okChain = await solChain();
    const slowChain = await solChain(1_000);
    const a = paidRouteHandler(route, () => ({ payTo: PAY_TO, chain: okChain, ledger: ledger(), facilitators: [{ name: 'f', assets: ['USDC'], client: solClient(FEE_A) }], gate: { confirmDelaysMs: [] } }));
    const b = paidRouteHandler(route, () => ({ payTo: PAY_TO, chain: slowChain, ledger: ledger(), facilitators: [{ name: 'f', assets: ['USDC'], client: solClient(FEE_A) }], gate: { confirmDelaysMs: [], receivingCheckTimeoutMs: 50 } }));
    const ra = await timed(a);
    const rb = await timed(b);
    expect(rb.r.status).toBe(402);
    expect(rb.ms).toBeLessThan(600);
    expect(rb.body).toEqual(ra.body);
    expect(rb.r.headers.get('payment-required')).toBe(ra.r.headers.get('payment-required'));
  });

  it('fast facilitator and chain: explicit limits give the same 402 bytes as the defaults', async () => {
    const chain = await solChain();
    clearSupportedCache();
    const d = await timed(paidRouteHandler(route, () => ({ payTo: PAY_TO, chain, ledger: ledger(), facilitators: [{ name: 'f', assets: ['USDC'], client: solClient(FEE_A) }], gate: { confirmDelaysMs: [] } })));
    clearSupportedCache();
    const e = await timed(paidRouteHandler(route, () => ({ payTo: PAY_TO, chain, ledger: ledger(), facilitators: [{ name: 'f', assets: ['USDC'], client: solClient(FEE_A) }], gate: { confirmDelaysMs: [], supportedTimeoutMs: 5_000, receivingCheckTimeoutMs: 5_000 } })));
    expect(e.body).toEqual(d.body);
    expect(e.r.headers.get('payment-required')).toBe(d.r.headers.get('payment-required'));
  });
});

describe('unpaid 402 time limits (Base)', () => {
  it('skips a slow first facilitator and keeps its late answer for the next request', async () => {
    const slowCalls = { n: 0 };
    const fastCalls = { n: 0 };
    const h = paidRouteHandler(route, () => ({
      ledger: ledger(),
      base: { payTo: '0x979f00000000000000000000000000000000fa6a', chain: { async authorizationUsed() { return null; } },
        facilitators: [{ name: 'slow', client: evmClient(150, slowCalls) }, { name: 'fast', client: evmClient(0, fastCalls) }] },
      gate: { supportedTimeoutMs: 30 },
    }));
    const first = await timed(h);
    expect(first.r.status).toBe(402);
    expect(first.ms).toBeLessThan(140);
    expect(first.body.accepts).toHaveLength(1);
    expect(fastCalls.n).toBe(1);
    await sleep(300);
    const second = await timed(h);
    expect(second.r.status).toBe(402);
    expect(slowCalls.n).toBe(1); // late answer cached, not asked again
  });
});
