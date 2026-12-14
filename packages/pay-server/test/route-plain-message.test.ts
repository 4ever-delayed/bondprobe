// @bondprobe/pay-server/route `plainPriceMessage`: a plain-language price sentence in the unpaid 402 body.
// Locks in: off by default (402 unchanged), the PAYMENT-REQUIRED header never changes, paid and refused requests are untouched.
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentRequirements, SettleResponse, SupportedResponse } from '@x402/core/types';
import { SOLANA_MAINNET, USDC_MAINNET, type ChainReader, type ChainTx, type LedgerEntry } from '@bondprobe/pay-server';
import { clearSupportedCache } from '@bondprobe/pay-server/x402';
import { ataOf, SPL_TOKEN } from '@bondprobe/pay-server/chain';
import { BASE_MAINNET, BASE_SEPOLIA, BASE_USDC } from '@bondprobe/pay-server/evm';
import { type PaidRoute, paidRouteHandler, plainPriceText, storageLedger, withPlainPriceMessage } from '@bondprobe/pay-server/route';
import { presentSignatures } from '@bondprobe/pay-server/x402';

/** 185: a settled transaction carries the buyer's own signature (the gate checks it); the fake facilitator records it here */
let lastBuyerSigs: string[] = [];
const buyerSigsOf = (p: unknown) => { try { return presentSignatures(((p as { payload?: { transaction?: string } }).payload?.transaction) ?? ''); } catch { return []; } };


const pk = () => Keypair.generate().publicKey.toBase58();
const PAY_TO = pk();
const FEE = pk();
const URL_ = 'https://seller.example/x402/job';
const payTx = () => btoa(String.fromCharCode(...new Uint8Array([2, ...new Uint8Array(64), ...Array.from({ length: 64 }, () => Math.floor(Math.random() * 250) + 1), 9, 9])));

async function setup(plainPriceMessage?: boolean) {
  clearSupportedCache();
  const client: FacilitatorClient = {
    async getSupported() { return { kinds: [{ x402Version: 2, scheme: 'exact', network: SOLANA_MAINNET, extra: { feePayer: FEE } }], extensions: [], signers: {} } as SupportedResponse; },
    async verify() { return { isValid: true, payer: 'P' } as never; },
    async settle(payload: unknown): Promise<SettleResponse> { lastBuyerSigs = buyerSigsOf(payload); return { success: true, transaction: 'SETTLED', network: SOLANA_MAINNET as SettleResponse['network'], payer: 'P' }; },
  };
  const usdcAta = await ataOf(PAY_TO, USDC_MAINNET.mint, SPL_TOKEN);
  const settled: ChainTx = {
    signature: 'SETTLED', err: false, accountKeys: ['FEE'], signatures: ['SETTLED'],
    preTokenBalances: [{ accountIndex: 1, mint: USDC_MAINNET.mint, owner: PAY_TO, amount: '0' }],
    postTokenBalances: [{ accountIndex: 1, mint: USDC_MAINNET.mint, owner: PAY_TO, amount: '50000' }],
  };
  const chain: ChainReader = {
    async loadTx(s) { return s === 'SETTLED' ? { ...settled, signatures: ['SETTLED', ...lastBuyerSigs] } : null; },
    async recentSignatures() { return []; },
    async accounts(addrs) { return { slot: 1, accounts: addrs.map((a) => (a === usdcAta ? { owner: SPL_TOKEN, data: new Uint8Array(165) } : null)) }; },
  };
  const store = new Map<string, LedgerEntry>();
  const route: PaidRoute = {
    path: '/x402/job', priceUsd: 0.05, description: 'counts words',
    fromQuery: (q) => q.get('text'),
    check: (input) => (input.trim() ? null : 'send some text'),
    run: async (input) => ({ words: input.trim().split(/\s+/).length }),
    ...(plainPriceMessage === undefined ? {} : { plainPriceMessage }),
  };
  return paidRouteHandler(route, () => ({
    payTo: PAY_TO, rpcUrl: 'http://unused', serviceName: 'test',
    ledger: storageLedger({ get: async (k) => store.get(k), put: async (k, e) => { store.set(k, e); }, delete: async (k) => { store.delete(k); } }),
    facilitators: [{ name: 'fake', assets: ['USDC'], client }],
    chain, gate: { confirmDelaysMs: [], handlerTimeoutMs: 1000 },
  }));
}

const SOL_TEXT = 'Payment required: 0.05 USD per request, paid in USDC on Solana. This endpoint uses x402 (HTTP 402); an x402-capable client or wallet can pay it. Nothing was charged.';

describe('paid route plainPriceMessage', () => {
  it('is off by default and when false: the unpaid 402 body has no message', async () => {
    for (const opt of [undefined, false]) {
      const r = (await (await setup(opt))(new Request(URL_)))!;
      expect(r.status).toBe(402);
      const body = await r.json() as Record<string, unknown>;
      expect(body.error).toBe('Payment required');
      expect('message' in body).toBe(false);
    }
  });
  it('when on, adds the sentence and keeps status, the PAYMENT-REQUIRED header and the rest of the body', async () => {
    const off = (await (await setup())(new Request(URL_)))!;
    const on = (await (await setup(true))(new Request(URL_)))!;
    expect(on.status).toBe(402);
    expect(on.headers.get('payment-required')).toBe(off.headers.get('payment-required'));
    expect(on.headers.get('access-control-expose-headers')).toBe(off.headers.get('access-control-expose-headers'));
    const a = await off.json() as Record<string, unknown>;
    const b = await on.json() as Record<string, unknown>;
    expect(b.message).toBe(SOL_TEXT);
    const { message: _m, ...rest } = b;
    expect(rest).toEqual(a);
  });
  it('also on a valid input without payment (POST), not on bad input (400) or on a paid request (200)', async () => {
    const h = await setup(true);
    const unpaid = (await h(new Request(URL_, { method: 'POST', body: 'one two' })))!;
    expect(unpaid.status).toBe(402);
    expect(((await unpaid.json()) as { message: string }).message).toBe(SOL_TEXT);
    const refused = (await h(new Request(`${URL_}?text=%20`)))!;
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { message: string }).message).toBe('send some text');
    const accepted = (await (await h(new Request(URL_)))!.json() as { accepts: PaymentRequirements[] }).accepts[0];
    const sig = encodePaymentSignatureHeader({ x402Version: 2, resource: { url: URL_ }, accepted, payload: { transaction: payTx() } } as never);
    const paid = (await h(new Request(URL_, { method: 'POST', body: 'one two', headers: { 'payment-signature': sig } })))!;
    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual({ words: 2 });
  });
});

describe('plainPriceText', () => {
  it('names the networks in accepts order and formats the price', () => {
    const accepts = [
      { network: SOLANA_MAINNET, asset: USDC_MAINNET.mint },
      { network: BASE_MAINNET, asset: BASE_USDC[BASE_MAINNET].address },
    ];
    expect(plainPriceText(0.05, accepts)).toBe('Payment required: 0.05 USD per request, paid in USDC on Solana or Base. This endpoint uses x402 (HTTP 402); an x402-capable client or wallet can pay it. Nothing was charged.');
    expect(plainPriceText(0.01, [{ network: BASE_SEPOLIA, asset: BASE_USDC[BASE_SEPOLIA].address.toLowerCase() }])).toMatch(/^Payment required: 0\.01 USD per request, paid in USDC on Base Sepolia \(testnet\)\. /);
    expect(plainPriceText(0.1 + 0.2, [])).toMatch(/^Payment required: 0\.3 USD per request, paid in USDC\. /);
  });
  it('says when other assets are listed, and never names an amount for them', () => {
    const t = plainPriceText(0.05, [{ network: SOLANA_MAINNET, asset: USDC_MAINNET.mint }, { network: SOLANA_MAINNET, asset: pk() }]);
    expect(t).toContain('paid in USDC on Solana (other assets are listed in accepts).');
  });
});

describe('withPlainPriceMessage', () => {
  const pr = { 'payment-required': 'x', 'content-type': 'application/json' };
  it('leaves non-402 responses, 402s without the header, and bodies that already have a message unchanged', async () => {
    const ok = Response.json({ a: 1 });
    expect(await withPlainPriceMessage(ok, 0.05)).toBe(ok);
    const noHeader = Response.json({ accepts: [] }, { status: 402 });
    expect(await withPlainPriceMessage(noHeader, 0.05)).toBe(noHeader);
    const hasMsg = Response.json({ accepts: [], message: 'Payment was not accepted (x).' }, { status: 402, headers: pr });
    expect(await withPlainPriceMessage(hasMsg, 0.05)).toBe(hasMsg);
    const notJson = new Response('nope', { status: 402, headers: pr });
    expect(await withPlainPriceMessage(notJson, 0.05)).toBe(notJson);
  });
});
