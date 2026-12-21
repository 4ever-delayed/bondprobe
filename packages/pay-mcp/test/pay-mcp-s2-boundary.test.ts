// S2 signing boundary end to end with the official client (@x402/svm 2.31.0) against a local fake RPC (test keys only).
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

describe('S2 signWithBoundary (official client)', () => {
  it('returns a header for the approved payment', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const h = await signWithBoundary({ signer, resource: { url: 'https://seller.example/api', description: 't', mimeType: 'application/json' }, requirement: requirement(), assetTable: table, readMint, makePayload: official });
    const back = JSON.parse(Buffer.from(h, 'base64').toString());
    expect(back.accepted.amount).toBe('10000');
  });
  it('refuses (signed) when the client returns a payload that differs from the approval', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const tamper = async (s: unknown, pr: PaymentRequired) => { const p = await official(s, pr) as Record<string, unknown>; return { ...p, accepted: { ...(p.accepted as object), amount: '10001' } }; };
    const e = await signWithBoundary({ signer, resource: { url: 'https://seller.example/api' }, requirement: requirement(), assetTable: table, readMint, makePayload: tamper }).catch((x) => x);
    expect(e).toBeInstanceOf(SvmSignBoundaryError);
    expect(e.message).toBe('signed_tx_mismatch:accepted_mismatch');
    expect(e.signedState).toBe('signed');
  });
  it('refuses (unsigned) when the mint does not match the asset table, before any signature', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    let called = 0;
    const e = await signWithBoundary({ signer, resource: { url: 'https://seller.example/api' }, requirement: requirement(), assetTable: table, readMint: async () => ({ ...(await readMint()), data: tokenMintBytes(9) }), makePayload: async (s, pr) => { called++; return official(s, pr); } }).catch((x) => x);
    expect(e.message).toBe('mint_check:mint_decimals');
    expect(e.signedState).toBe('unsigned');
    expect(called).toBe(0); // refused before the client could sign
  });
  it('refuses a payload the client built without using this attempt’s guarded signer', async () => {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const other = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
    const sneaky = (_s: unknown, pr: PaymentRequired) => official(other, pr);
    const e = await signWithBoundary({ signer, resource: { url: 'https://seller.example/api' }, requirement: requirement(), assetTable: table, readMint, makePayload: sneaky }).catch((x) => x);
    expect(e.message).toBe('signed_tx_mismatch:signer_not_used');
    // the returned transaction carries a valid signature of this wallet (same key): counted as signed, never sent
    expect(e.signedState).toBe('signed');
  });
});
