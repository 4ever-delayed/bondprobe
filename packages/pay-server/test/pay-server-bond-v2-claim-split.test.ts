// 183 (external review, seller side): settleAndClaim sends each claim in its own transaction, so a buyer payout account that
// cannot receive tokens no longer blocks the seller's own claim, and tokens sent to the vault beyond the shares are swept.
import { Keypair, PublicKey, type Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import * as client from '@bondprobe/bond-client/v2';
import { createBondSellerV2 } from '@bondprobe/pay-server/bond-v2';
import { memoryBondStore } from '@bondprobe/pay-server/bond';

const key = () => Keypair.generate().publicKey;
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

function settledDeal(o: { buyerClaimed: boolean; sellerClaimed: boolean }) {
  const raw = Buffer.alloc(450);
  Buffer.from(client.ACCOUNT_DISC_V2.Deal).copy(raw);
  for (const off of [9, 41, 105, 137, 169, 201]) key().toBuffer().copy(raw, off);
  USDC.toBuffer().copy(raw, 73);
  raw[331] = 3; // Settled
  raw.writeBigUInt64LE(500_000n, 333); raw.writeBigUInt64LE(200_000n, 341);
  raw[349] = o.buyerClaimed ? 1 : 0; raw[350] = o.sellerClaimed ? 1 : 0;
  return raw;
}

async function setup(o: { buyerClaimed: boolean; sellerClaimed: boolean; vault: bigint; fail: number[] }) {
  const kp = Keypair.generate();
  const raw = settledDeal(o);
  const sent: number[] = [];
  let n = 0;
  const fetchImpl = (async (_u: RequestInfo | URL, init?: RequestInit) => {
    const b = JSON.parse(String(init!.body)) as { id: number; method: string; params: unknown[] };
    const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
    switch (b.method) {
      case 'getMultipleAccounts': return ok({ value: [{ owner: client.BOND_V2_PROGRAM_ID.toBase58(), data: [raw.toString('base64'), 'base64'] }] });
      case 'getTokenAccountBalance': return ok({ value: { amount: o.vault.toString() } });
      case 'getLatestBlockhash': return ok({ value: { blockhash: key().toBase58() } });
      case 'sendTransaction': {
        const i = n++;
        sent.push(i);
        if (o.fail.includes(i)) return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { message: 'custom program error: account frozen' } }));
        return ok(`tx${i}`);
      }
      case 'getSignatureStatuses': return ok({ value: [{ err: null, confirmationStatus: 'confirmed' }] });
      default: throw new Error(b.method);
    }
  }) as typeof fetch;
  const store = memoryBondStore();
  const deal = key().toBase58();
  await store.put({ deal, buyer: key().toBase58(), nonce: '1', terms: {} as never, preparedAt: new Date().toISOString(), meta: { v2: { protocol: 2, jobHash: '00'.repeat(32) } } });
  const seller = createBondSellerV2({
    rpcUrl: 'http://rpc.test', programId: client.BOND_V2_PROGRAM_ID, mint: USDC, tokenProgram: TOKEN, store, fetchImpl,
    signer: { publicKey: kp.publicKey, signTransaction: async (t: Transaction) => { t.partialSign(kp); return t; }, signMessage: async () => new Uint8Array(64) } as never,
    terms: { price: 1_000_000n, sellerBond: 100_000n, buyerDeposit: 300_000n, deliverSeconds: 3600n, grace: 3600n, reviewWindow: 3600n },
  });
  return { seller, deal, sent, store };
}

describe('pay-server Bond v2 settleAndClaim: one claim per transaction', () => {
  it('both claims owed: two transactions', async () => {
    const t = await setup({ buyerClaimed: false, sellerClaimed: false, vault: 700_000n, fail: [] });
    const r = await t.seller.settleAndClaim(t.deal);
    expect(r).toMatchObject({ txs: ['tx0', 'tx1'], failed: [], tx: 'tx1' });
  });
  it('a buyer claim that fails (frozen or closed payout) does not stop the seller claim', async () => {
    const t = await setup({ buyerClaimed: false, sellerClaimed: false, vault: 700_000n, fail: [0] });
    const r = await t.seller.settleAndClaim(t.deal);
    expect(t.sent).toEqual([0, 1]);
    expect(r.txs).toEqual(['tx1']);
    expect(r.failed.join()).toMatch(/frozen/);
    expect(((await t.store.get(t.deal))!.meta as { claimFailed?: string[] }).claimFailed).toHaveLength(1);
  });
  it('both sides claimed but tokens left in the vault: a buyer claim sweeps them', async () => {
    const t = await setup({ buyerClaimed: true, sellerClaimed: true, vault: 1n, fail: [] });
    const r = await t.seller.settleAndClaim(t.deal);
    expect(r.txs).toEqual(['tx0']);
  });
  it('nothing could be sent: throws with the reasons', async () => {
    const t = await setup({ buyerClaimed: true, sellerClaimed: false, vault: 500_000n, fail: [0] });
    await expect(t.seller.settleAndClaim(t.deal)).rejects.toThrow(/claims failed/);
  });
});
