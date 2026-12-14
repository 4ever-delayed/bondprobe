// 191: buyer-seller flow review. A mark that landed without being recorded is recovered from the stored result;
// a seller configuration change does not orphan deals already open (terms compared with what was prepared).
import { Keypair, PublicKey, type Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import * as client from '@bondprobe/bond-client/v2';
import { outputHashV2 } from '@bondprobe/bond-client/job-v2';
import { createBondSellerV2 } from '@bondprobe/pay-server/bond-v2';
import { memoryBondStore } from '@bondprobe/pay-server/bond';
import { mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileBondStore } from '@bondprobe/bond-seller-mcp/file-store';

const key = () => Keypair.generate().publicKey;
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

describe('191 seller: marked deal recovered, terms from the prepared open', () => {
  it('serves the stored result when the chain already holds its hash; no transaction sent; config change ignored', async () => {
    const kp = Keypair.generate();
    const buyer = key();
    const deal = key().toBase58();
    const jobHash = new Uint8Array(32);
    const oh = await outputHashV2(deal, jobHash, 'ok', 'RESULT');
    const raw = Buffer.alloc(450);
    Buffer.from(client.ACCOUNT_DISC_V2.Deal).copy(raw);
    kp.publicKey.toBuffer().copy(raw, 9); buyer.toBuffer().copy(raw, 41); USDC.toBuffer().copy(raw, 73);
    key().toBuffer().copy(raw, 169); // seller payout changed with set_payout: not compared
    raw.writeBigUInt64LE(1_000_000n, 249); raw.writeBigUInt64LE(100_000n, 257); raw.writeBigUInt64LE(300_000n, 265);
    raw.writeBigInt64LE(5_000n, 273); raw.writeBigInt64LE(3600n, 281); raw.writeBigInt64LE(3600n, 289); raw.writeBigInt64LE(0n, 297);
    raw.writeBigInt64LE(4_000n, 315);
    raw[331] = client.STATE.Marked;
    Buffer.from(jobHash).copy(raw, 352); Buffer.from(oh).copy(raw, 384);
    let sends = 0;
    const fetchImpl = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      const b = JSON.parse(String(init!.body)) as { id: number; method: string };
      const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }));
      if (b.method === 'getMultipleAccounts') return ok({ value: [{ owner: client.BOND_V2_PROGRAM_ID.toBase58(), data: [raw.toString('base64'), 'base64'] }] });
      if (b.method === 'sendTransaction') { sends++; return ok('x'); }
      throw new Error(b.method);
    }) as typeof fetch;
    const store = memoryBondStore();
    await store.put({ deal, buyer: buyer.toBase58(), nonce: '1', preparedAt: new Date().toISOString(),
      terms: { price: '1000000', sellerBond: '100000', buyerDeposit: '300000', deliverBy: '5000', grace: '3600', reviewWindow: '3600', sellerShareBps: 0, arbiter: null, arbiterWindow: '0' } as never,
      meta: { result: 'RESULT', hasResult: true, v2: { protocol: 2, jobHash: '00'.repeat(32), terms: { grace: '3600', reviewWindow: '3600', sellerShareBps: 0, arbiter: null, arbiterWindow: '0' } } } });
    const seller = createBondSellerV2({
      rpcUrl: 'http://rpc.test', programId: client.BOND_V2_PROGRAM_ID, mint: USDC, tokenProgram: TOKEN, store, fetchImpl,
      signer: { publicKey: kp.publicKey, signTransaction: async (t: Transaction) => t, signMessage: async () => new Uint8Array(64) } as never,
      // the configuration changed since this deal was prepared (review window 2 h now)
      terms: { price: 1_000_000n, sellerBond: 100_000n, buyerDeposit: 300_000n, deliverSeconds: 3600n, grace: 3600n, reviewWindow: 7200n },
    });
    const r = await seller.markDelivered(deal, 'ok', 'RESULT');
    expect(r.delivery.outputHash).toBe(Buffer.from(oh).toString('hex'));
    expect(r.delivery.result).toBe('RESULT');
    expect(sends).toBe(0);
    await expect(seller.markDelivered(key().toBase58(), 'ok', 'OTHER')).rejects.toThrow();
  });
});


describe('191 bond-seller-mcp file store', () => {
  it('does not follow a pre-created <store>.tmp symlink and leaves no temporary file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a402-store-'));
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep');
    const path = join(dir, 'jobs.json');
    try { symlinkSync(victim, `${path}.tmp`); } catch { /* symlinks not allowed here (Windows without rights): the name is random anyway */ }
    const s = fileBondStore(path);
    await s.put({ deal: 'D1', buyer: 'B', nonce: '1', preparedAt: 'x', terms: {} as never });
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(JSON.parse(readFileSync(path, 'utf8')).jobs.D1.deal).toBe('D1');
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp') && f !== 'jobs.json.tmp')).toEqual([]);
  });
});
