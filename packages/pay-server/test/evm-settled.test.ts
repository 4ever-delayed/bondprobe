// Queue 412: the Base gate's optional onSettled hook records what the facilitator reported for discovery
// (CDP's EXTENSION-RESPONSES "bazaar" entry) after a paid response is settled. Record only: the 402, the payment checks,
// the PAYMENT-RESPONSE header and the response stay the same, and a throwing hook changes nothing.
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentRequirements, SettleResponse, SupportedResponse } from '@x402/core/types';
import { SOLANA_MAINNET, type LedgerEntry } from '@bondprobe/pay-server';
import { storageLedger } from '@bondprobe/pay-server/route';
import { BASE_MAINNET, createEvmPaymentGate, extensionResponseStatus, type SettledInfo } from '@bondprobe/pay-server/evm';

const PAY_TO = '0x1111111111111111111111111111111111111111';
const BUYER = '0x2222222222222222222222222222222222222222';
const URL_ = 'https://seller.example/x402/csv';
const NOW = 1_800_000_000_000;
let n = 100;

function setup(ext: Record<string, unknown> | undefined, hook: (i: SettledInfo) => void | Promise<void>) {
  const client: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: BASE_MAINNET }, { x402Version: 2, scheme: 'exact', network: SOLANA_MAINNET, extra: { feePayer: Keypair.generate().publicKey.toBase58() } }], extensions: [], signers: {} } as SupportedResponse;
    },
    async verify() { return { isValid: true, payer: BUYER } as never; },
    async settle(): Promise<SettleResponse> {
      return { success: true, transaction: '0xabc', network: BASE_MAINNET as SettleResponse['network'], payer: BUYER, ...(ext ? { extensionResponses: ext } : {}) };
    },
  };
  const used = new Set<string>();
  const store = new Map<string, LedgerEntry>();
  const gate = createEvmPaymentGate({
    network: BASE_MAINNET, payTo: PAY_TO, priceUsd: 0.01, facilitators: [{ name: 'fake', client }],
    chain: { async authorizationUsed(_a, from, nonce) { return used.has(`${from.toLowerCase()}|${nonce}`); } },
    ledger: storageLedger({ get: async (k) => store.get(k), put: async (k, e) => { store.set(k, e); }, delete: async (k) => { store.delete(k); } }),
    now: () => NOW, confirmDelaysMs: [], handlerTimeoutMs: 1000, resource: { description: 'csv' }, onSettled: hook,
  });
  return { h: gate.withPayment(async () => Response.json({ ok: true })), used };
}
async function paid(s: ReturnType<typeof setup>) {
  const r402 = await s.h(new Request(URL_));
  const accepted = decodePaymentRequiredHeader(r402.headers.get('payment-required')!).accepts[0] as PaymentRequirements;
  const authorization = { from: BUYER, to: accepted.payTo, value: accepted.amount, validAfter: '0', validBefore: String(NOW / 1000 + 300), nonce: `0x${(++n).toString(16).padStart(64, '0')}` };
  s.used.add(`${BUYER.toLowerCase()}|${authorization.nonce}`);
  const header = encodePaymentSignatureHeader({ x402Version: 2, resource: { url: URL_ }, accepted, payload: { signature: '0x' + '1'.repeat(130), authorization } } as never);
  return s.h(new Request(URL_, { headers: { 'payment-signature': header } }));
}

describe('pay-server evm gate onSettled (412)', () => {
  it('passes the Bazaar extension response to the hook; PAYMENT-RESPONSE does not carry it', async () => {
    const seen: SettledInfo[] = [];
    const r = await paid(setup({ bazaar: { status: 'rejected', rejectedReason: 'input_not_402' } }, (i) => { seen.push(i); }));
    expect(r.status).toBe(200);
    expect(seen).toEqual([{ transaction: '0xabc', confirmation: 'confirmed', bazaar: { status: 'rejected', reason: 'input_not_402' } }]);
    expect(JSON.stringify(decodePaymentResponseHeader(r.headers.get('payment-response')!))).not.toContain('input_not_402');
  });
  it('absent when the facilitator sent no extension response', async () => {
    const seen: SettledInfo[] = [];
    await paid(setup(undefined, (i) => { seen.push(i); }));
    expect(seen[0].bazaar).toEqual({ status: 'absent' });
  });
  it('a throwing hook changes nothing for the buyer', async () => {
    const r = await paid(setup({ bazaar: { status: 'processing' } }, () => { throw new Error('storage down'); }));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(r.headers.get('x-payment-confirmation')).toBe('confirmed');
  });
  it('extensionResponseStatus reads status and the first reason field, and cuts long strings', () => {
    expect(extensionResponseStatus(null)).toEqual({ status: 'absent' });
    expect(extensionResponseStatus({ extensionResponses: { other: { status: 'x' } } })).toEqual({ status: 'absent' });
    expect(extensionResponseStatus({ extensionResponses: { bazaar: 'processing' } })).toEqual({ status: 'absent' });
    expect(extensionResponseStatus({ extensionResponses: { bazaar: {} } })).toEqual({ status: 'unknown' });
    expect(extensionResponseStatus({ extensionResponses: { bazaar: { status: 'processing' } } })).toEqual({ status: 'processing' });
    expect(extensionResponseStatus({ extensionResponses: { bazaar: { status: 'rejected', reason: 'r'.repeat(300) } } }).reason).toHaveLength(200);
  });
});
