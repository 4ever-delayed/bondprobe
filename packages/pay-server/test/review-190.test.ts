// 190: Bond v2 payout accounts. The program pays to the recorded payout account and fails if it was closed; only an
// associated token account can be recreated by someone else, so the buyer requires one for the seller and recreates it
// at accept time, and the seller recreates a closed associated payout account before retrying a claim.
import { Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { describe, expect, it } from 'vitest';
import * as client from '@bondprobe/bond-client/v2';
import { createAtaIdempotentIx } from '@bondprobe/pay-mcp/bond-tx';
import { bondV2Quote, type BondV2Deps } from '@bondprobe/pay-mcp/bond-v2';
import { bondPolicyFromEnv } from '@bondprobe/pay-mcp/bond-sign';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { JOB_PROTOCOL_V2 } from '@bondprobe/bond-client/job-v2';
import { createBondSellerV2 } from '@bondprobe/pay-server/bond-v2';
import { memoryBondStore } from '@bondprobe/pay-server/bond';

const key = () => Keypair.generate().publicKey;
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

describe('190 buyer side', () => {
  it('the idempotent create instruction matches spl-token', async () => {
    const payer = key(), owner = key();
    const ours = await createAtaIdempotentIx(payer.toBase58(), owner.toBase58(), USDC.toBase58());
    const ref = createAssociatedTokenAccountIdempotentInstruction(payer, getAssociatedTokenAddressSync(USDC, owner, true), owner, USDC);
    expect(ours.programId).toBe(ref.programId.toBase58());
    expect(ours.keys.map((k) => [k.pubkey, k.isSigner, k.isWritable])).toEqual(ref.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
    expect(Buffer.from(ours.data)).toEqual(ref.data);
  });

  it('a quote whose seller payout is not the seller associated token account is refused', async () => {
    const seller = key();
    const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: 'seller.example' });
    const quote = (sellerPayout: string) => ({ protocol: JOB_PROTOCOL_V2, program: client.BOND_V2_PROGRAM_ID.toBase58(), seller: seller.toBase58(), sellerPayout, mint: policy.mints.USDC, tokenProgram: TOKEN.toBase58(),
      price: '1000000', sellerBond: '100000', buyerDeposit: '300000', deliverSeconds: '3600', grace: '86400', reviewWindow: '86400', sellerShareBps: 0, arbiter: null, arbiterWindow: '0' });
    const deps = (q: unknown) => ({ policy, bond: bondPolicyFromEnv({ X402_BOND_SELLERS: seller.toBase58(), X402_BOND_MAX_USD: '10' }), v2Program: client.BOND_V2_PROGRAM_ID.toBase58(), v2: { arbiters: [], allowShare: false },
      fetch: (async () => new Response(JSON.stringify(q), { headers: { 'content-type': 'application/json' } })) as typeof fetch }) as unknown as BondV2Deps;
    const bad = await bondV2Quote(deps(quote(key().toBase58())), 'https://seller.example/job');
    expect(bad.result).toBe('refused');
    expect(JSON.stringify(bad)).toContain('associated token account');
    const good = await bondV2Quote(deps(quote(getAssociatedTokenAddressSync(USDC, seller, true).toBase58())), 'https://seller.example/job');
    expect(good.result).toBe('ok');
  });
});

describe('190 seller side', () => {
  it('a failed buyer claim to a closed associated payout account is retried with the account recreated', async () => {
    const kp = Keypair.generate();
    const buyer = key();
    const raw = Buffer.alloc(450);
    Buffer.from(client.ACCOUNT_DISC_V2.Deal).copy(raw);
    kp.publicKey.toBuffer().copy(raw, 9); buyer.toBuffer().copy(raw, 41); USDC.toBuffer().copy(raw, 73);
    key().toBuffer().copy(raw, 105); kp.publicKey.toBuffer().copy(raw, 137);
    getAssociatedTokenAddressSync(USDC, kp.publicKey, true).toBuffer().copy(raw, 169);
    getAssociatedTokenAddressSync(USDC, buyer, true).toBuffer().copy(raw, 201);
    raw[331] = 3; raw.writeBigUInt64LE(500_000n, 333); raw.writeBigUInt64LE(200_000n, 341);
    raw[350] = 1; // seller already claimed: only the buyer claim is owed
    const sent: number[] = [];
    let n = 0;
    const fetchImpl = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const b = JSON.parse(String(init!.body)) as { id: number; method: string; params: unknown[] };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
      switch (b.method) {
        case 'getMultipleAccounts': return ok({ value: [{ owner: client.BOND_V2_PROGRAM_ID.toBase58(), data: [raw.toString('base64'), 'base64'] }] });
        case 'getTokenAccountBalance': return ok({ value: { amount: '200000' } });
        case 'getLatestBlockhash': return ok({ value: { blockhash: key().toBase58() } });
        case 'sendTransaction': {
          const t = Transaction.from(Buffer.from(String(b.params[0]), 'base64'));
          sent.push(t.instructions.length);
          if (n++ === 0) return new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, error: { message: 'AccountNotInitialized' } }));
          return ok(`tx${n}`);
        }
        case 'getSignatureStatuses': return ok({ value: [{ err: null, confirmationStatus: 'confirmed' }] });
        default: throw new Error(b.method);
      }
    }) as typeof fetch;
    const store = memoryBondStore();
    const deal = key().toBase58();
    await store.put({ deal, buyer: buyer.toBase58(), nonce: '1', terms: {} as never, preparedAt: new Date().toISOString(), meta: { v2: { protocol: 2, jobHash: '00'.repeat(32) } } });
    const seller = createBondSellerV2({
      rpcUrl: 'http://rpc.test', programId: client.BOND_V2_PROGRAM_ID, mint: USDC, tokenProgram: TOKEN, store, fetchImpl,
      signer: { publicKey: kp.publicKey, signTransaction: async (t: Transaction) => { t.partialSign(kp); return t; }, signMessage: async () => new Uint8Array(64) } as never,
      terms: { price: 1_000_000n, sellerBond: 100_000n, buyerDeposit: 300_000n, deliverSeconds: 3600n, grace: 3600n, reviewWindow: 3600n },
    });
    const r = await seller.settleAndClaim(deal);
    expect(sent).toEqual([1, 2]);
    expect(r.failed).toEqual([]);
    expect(r.txs.length).toBe(1);
  });
});
