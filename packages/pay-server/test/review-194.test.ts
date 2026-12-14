// 194: re-review of 191/192. The seller's on-chain check must accept a deal opened from its own prepareOpen
// (191 compared terms the job record did not hold, so every v2 deal looked like a mismatch).
import { Keypair, PublicKey, type Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import * as client from '@bondprobe/bond-client/v2';
import { createBondSellerV2 } from '@bondprobe/pay-server/bond-v2';
import { memoryBondStore } from '@bondprobe/pay-server/bond';
import { pendingUnknownOpen, type BondV2Deps } from '@bondprobe/pay-mcp/bond-v2';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { redactUrl } from '@bondprobe/pay-mcp/history';

const key = () => Keypair.generate().publicKey;
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

function rawFrom(seller: PublicKey, buyer: PublicKey, t: { price: string; sellerBond: string; buyerDeposit: string; deliverBy: string; grace: string; reviewWindow: string; sellerShareBps: number; arbiter: string | null; arbiterWindow: string }, jobHashHex: string) {
  const raw = Buffer.alloc(450);
  Buffer.from(client.ACCOUNT_DISC_V2.Deal).copy(raw);
  seller.toBuffer().copy(raw, 9); buyer.toBuffer().copy(raw, 41); USDC.toBuffer().copy(raw, 73);
  if (t.arbiter) new PublicKey(t.arbiter).toBuffer().copy(raw, 105);
  raw.writeBigUInt64LE(BigInt(t.price), 249); raw.writeBigUInt64LE(BigInt(t.sellerBond), 257); raw.writeBigUInt64LE(BigInt(t.buyerDeposit), 265);
  raw.writeBigInt64LE(BigInt(t.deliverBy), 273); raw.writeBigInt64LE(BigInt(t.grace), 281); raw.writeBigInt64LE(BigInt(t.reviewWindow), 289); raw.writeBigInt64LE(BigInt(t.arbiterWindow), 297);
  raw.writeUInt16LE(t.sellerShareBps, 305);
  raw[331] = client.STATE.Open;
  Buffer.from(jobHashHex, 'hex').copy(raw, 352);
  return client.decodeDealV2(raw);
}

describe('194 seller matches a deal opened from its own prepareOpen', () => {
  for (const share of [0, 1000]) it(`share ${share} bps`, async () => {
    const kp = Keypair.generate();
    const clock = Buffer.alloc(40); clock.writeBigInt64LE(1_800_000_000n, 32);
    const fetchImpl = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const b = JSON.parse(String(init!.body)) as { id: number; method: string };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
      if (b.method === 'getLatestBlockhash') return ok({ value: { blockhash: key().toBase58() } });
      if (b.method === 'getAccountInfo') return ok({ value: { data: [clock.toString('base64'), 'base64'] } });
      throw new Error(b.method);
    }) as typeof fetch;
    const mk = (reviewWindow: bigint) => createBondSellerV2({
      rpcUrl: 'http://rpc.test', programId: client.BOND_V2_PROGRAM_ID, mint: USDC, tokenProgram: TOKEN, store, fetchImpl,
      signer: { publicKey: kp.publicKey, signTransaction: async (t: Transaction) => { t.partialSign(kp); return t; }, signMessage: async () => new Uint8Array(64) } as never,
      terms: { price: 1_000_000n, sellerBond: 100_000n, buyerDeposit: 300_000n, deliverSeconds: 3600n, grace: 3600n, reviewWindow, sellerShareBps: share },
    });
    const store = memoryBondStore();
    const buyer = key();
    const o = await mk(86_400n).prepareOpen(buyer.toBase58(), 'input');
    const d = rawFrom(kp.publicKey, buyer, o.terms, o.jobHash);
    expect(await mk(86_400n).matches(o.deal, d)).toBe(true);
    // a configuration change after preparing does not orphan the deal
    expect(await mk(7_200n).matches(o.deal, d)).toBe(true);
    // a deal with other terms still does not match
    expect(await mk(86_400n).matches(o.deal, rawFrom(kp.publicKey, buyer, { ...o.terms, reviewWindow: '60' }, o.jobHash))).toBe(false);
  });
});

describe('194 buyer: no second open while an earlier one may still land', () => {
  it('refuses within 3 minutes of an unknown open with the same seller', async () => {
    const seller = key().toBase58();
    const now = new Date('2026-12-06T10:00:00Z');
    const entries = [{ at: '2026-12-06T09:58:30Z', url: 'bond:v2-open:DealX', host: 'agent402-bond', payTo: seller, result: 'unknown' }];
    const d = (accountsAnswer: unknown[]) => ({ now: () => now, history: { list: () => entries }, v2Program: client.BOND_V2_PROGRAM_ID.toBase58(), accounts: async () => accountsAnswer } as unknown as BondV2Deps);
    expect(await pendingUnknownOpen(d([null]), seller)).toContain('may still land');
    expect(await pendingUnknownOpen(d([null]), key().toBase58())).toBeNull();
    const later = { ...d([null]), now: () => new Date('2026-12-06T10:05:00Z') } as unknown as BondV2Deps;
    expect(await pendingUnknownOpen(later, seller)).toBeNull();
  });
});


describe('194 buyer settings fail closed', () => {
  it('refuses a mistyped network or limit instead of falling back', () => {
    expect(() => policyFromEnv({ X402_NETWORK: 'Devnet' })).toThrow(/X402_NETWORK/);
    expect(() => policyFromEnv({ X402_NETWORK: 'testnet' })).toThrow(/X402_NETWORK/);
    expect(policyFromEnv({ X402_NETWORK: 'devnet' }).network).not.toBe(policyFromEnv({}).network);
    expect(() => policyFromEnv({ X402_MAX_USD: '0.01USD' })).toThrow(/X402_MAX_USD/);
    expect(() => policyFromEnv({ X402_MAX_USD_PER_DAY: '0,10' })).toThrow(/X402_MAX_USD_PER_DAY/);
    expect(() => policyFromEnv({ X402_MAX_PAYMENTS_PER_DAY: '5calls' })).toThrow(/X402_MAX_PAYMENTS_PER_DAY/);
    expect(() => policyFromEnv({ X402_MAX_USD_PER_RECIPIENT_PER_DAY: 'ten' })).toThrow(/RECIPIENT/);
    expect(policyFromEnv({ X402_MAX_USD_PER_RECIPIENT_PER_DAY: 'off' }).maxUsdPerRecipientPerDay).toBeNull();
    expect(policyFromEnv({ X402_MAX_USD: '0.2', X402_MAX_USD_PER_DAY: '' })).toMatchObject({ maxUsdPerPayment: 0.2, maxUsdPerDay: 1 });
    expect(() => policyFromEnv({ X402_CONFIRM_ABOVE_PREQ_ATOMIC: '1e6' } as never)).toThrow(/CONFIRM_ABOVE_PREQ/);
  });
  it('history URLs lose credentials, others stay exactly as given', () => {
    expect(redactUrl('https://u:p@api.example.com/x?api_key=SECRET&q=1')).toBe('https://api.example.com/x?api_key=REDACTED&q=1');
    expect(redactUrl('https://api.example.com')).toBe('https://api.example.com');
    expect(redactUrl('bond:v2-open:Deal1')).toBe('bond:v2-open:Deal1');
  });
});
