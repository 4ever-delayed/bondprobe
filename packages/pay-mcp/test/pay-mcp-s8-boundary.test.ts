// S8 hooks on the S2 signing boundary (step ② attribution and record, step ③ signature hash)
// Based on: S2 signing boundary end to end with the official client (@x402/svm 2.31.0) against a local fake RPC (test keys only).
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit';
import { x402Client } from '@x402/fetch';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { TOKEN_PROGRAM } from '../src/bond-tx.js';
import { SVM_NETWORKS, type AssetRow } from '../src/svm-payment.js';
import { signWithBoundary, SvmSignBoundaryError } from '../src/svm-sign-boundary.js';
import { BH, feePayer, mintK, payTo, toB58, tokenMintBytes } from './helpers/s2-fixtures.js';

const NET = SVM_NETWORKS[1];
let server: Server; let rpcUrl = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const j = JSON.parse(body);
      const value = { data: [Buffer.from(tokenMintBytes(6)).toString('base64'), 'base64'], executable: false, lamports: 1461600, owner: TOKEN_PROGRAM, rentEpoch: 0, space: 82 };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { context: { slot: 1 }, value } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  rpcUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

const table: AssetRow[] = [{ network: NET, mint: mintK.pk, tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] }];
const requirement = (): PaymentRequirements => ({ scheme: 'exact', network: NET, asset: mintK.pk, amount: '10000', payTo: payTo.pk, maxTimeoutSeconds: 60, extra: { feePayer: feePayer.pk, recentBlockhash: toB58(BH) } } as PaymentRequirements);
const readMint = async () => ({ exists: true, owner: TOKEN_PROGRAM, executable: false, data: tokenMintBytes(6) });
const official = (signer: unknown, pr: PaymentRequired) => x402Client.fromConfig({ schemes: [{ network: NET as `${string}:${string}`, client: new ExactSvmScheme(signer as never, { rpcUrl }) }], spendControls: { maxAmountPerPayment: '$1', allowedAssets: [{ network: NET as `${string}:${string}`, asset: mintK.pk, maxAmountPerPayment: '100000' }] } }).createPaymentPayload(pr);


const bh = toB58(BH);
const other = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
const res = { url: 'https://seller.example/api' };
function hooks(answers: string[]) {
  const seen: { before: unknown[]; after: string[]; fetches: number } = { before: [], after: [], fetches: 0 };
  return {
    seen,
    s8: {
      async latestBlockhash() { const b = answers[Math.min(seen.fetches, answers.length - 1)]!; seen.fetches++; return { blockhash: b, lastValidBlockHeight: 1000 + seen.fetches, slot: 500 + seen.fetches }; },
      beforeSign(m: unknown) { seen.before.push(m); },
      afterSign(h: string) { seen.after.push(h); },
    },
  };
}

describe('S8 hooks on signWithBoundary', () => {
  it('records ② (message hash, the matching blockhash, its expiry height and slot) before signing and ③ after every check', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const h = hooks([bh]);
    await signWithBoundary({ signer, resource: res, requirement: requirement(), assetTable: table, readMint, makePayload: official, s8: h.s8 });
    expect(h.seen.before).toHaveLength(1);
    expect(h.seen.before[0]).toMatchObject({ blockhash: bh, lastValidBlockHeight: 1001, slot: 501 });
    expect((h.seen.before[0] as { msgHash: string }).msgHash).toMatch(/^[0-9a-f]{64}$/);
    expect(h.seen.after).toHaveLength(1);
    expect(h.seen.after[0]).toMatch(/^[0-9a-f]{64}$/);
  });
  it('accepts the second fetch (made inside the check) when the first one differs', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const h = hooks([other, bh]);
    await signWithBoundary({ signer, resource: res, requirement: requirement(), assetTable: table, readMint, makePayload: official, s8: h.s8 });
    expect(h.seen.before[0]).toMatchObject({ blockhash: bh, lastValidBlockHeight: 1002 });
  });
  it('a message blockhash this wrapper did not fetch is never signed (s8:blockhash_not_attributed, unsigned)', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const h = hooks([other]);
    const e = await signWithBoundary({ signer, resource: res, requirement: requirement(), assetTable: table, readMint, makePayload: official, s8: h.s8 }).catch((x) => x);
    expect(e).toBeInstanceOf(SvmSignBoundaryError);
    expect(e.message).toBe('signed_tx_mismatch:signer_unapproved_message:s8:blockhash_not_attributed');
    expect(e.signedState).toBe('unsigned');
    expect(h.seen.before).toHaveLength(0);
    expect(h.seen.after).toHaveLength(0);
  });
  it('a refusal from step ② stops signing (unsigned) and ③ is not recorded', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const h = hooks([bh]);
    const s8 = { ...h.s8, beforeSign() { throw Object.assign(new Error('x'), { code: 'resource_unresolved' }); } };
    const e = await signWithBoundary({ signer, resource: res, requirement: requirement(), assetTable: table, readMint, makePayload: official, s8 }).catch((x) => x);
    expect(e.message).toBe('signed_tx_mismatch:signer_unapproved_message:s8:resource_unresolved');
    expect(e.signedState).toBe('unsigned');
    expect(h.seen.after).toHaveLength(0);
  });
  it('blockhash unavailable before the client runs → refused, nothing signed', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    let called = 0;
    const s8 = { async latestBlockhash(): Promise<never> { throw new Error('rpc'); }, beforeSign() {}, afterSign() {} };
    const e = await signWithBoundary({ signer, resource: res, requirement: requirement(), assetTable: table, readMint, makePayload: async (s, pr) => { called++; return official(s, pr); }, s8 }).catch((x) => x);
    expect(e.message).toBe('s8:blockhash_unavailable');
    expect(e.signedState).toBe('unsigned');
    expect(called).toBe(0);
  });
  it('a refusal at step ③ refuses the header (signed, never returned)', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const h = hooks([bh]);
    const s8 = { ...h.s8, afterSign() { throw Object.assign(new Error('x'), { code: 'write_failed' }); } };
    const e = await signWithBoundary({ signer, resource: res, requirement: requirement(), assetTable: table, readMint, makePayload: official, s8 }).catch((x) => x);
    expect(e.message).toBe('signed_tx_mismatch:s8:write_failed');
    expect(e.signedState).toBe('signed');
  });
});
