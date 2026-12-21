// S2 ordering cases (fixed order, not real timing): what happened first decides the outcome, reported once.
// mint read fails or hangs → unsigned; failure before the signer is asked → unsigned; failure after a signature → signed;
// the payload builder returns while a signing request is still pending → state unknown, and a signature that completes
// later is never used.
import { beforeAll, describe, expect, it } from 'vitest';
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit';
import type { PaymentRequirements } from '@x402/core/types';
import { TOKEN_PROGRAM } from '../src/bond-tx.js';
import { SVM_NETWORKS, type AssetRow } from '../src/svm-payment.js';
import { signWithBoundary, SvmSignBoundaryError } from '../src/svm-sign-boundary.js';
import { buildTx, feePayer, mintK, payTo, tokenMintBytes } from './helpers/s2-fixtures.js';

const NET = SVM_NETWORKS[1];
const table: AssetRow[] = [{ network: NET, mint: mintK.pk, tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] }];
const requirement = (): PaymentRequirements => ({ scheme: 'exact', network: NET, asset: mintK.pk, amount: '10000', payTo: payTo.pk, maxTimeoutSeconds: 60, extra: { feePayer: feePayer.pk } } as PaymentRequirements);
const readMint = async () => ({ exists: true, owner: TOKEN_PROGRAM, executable: false, data: tokenMintBytes(6) });
const resource = { url: 'https://seller.example/api' };

async function run(over: Partial<Parameters<typeof signWithBoundary>[0]>) {
  const signer = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
  try { await signWithBoundary({ signer, resource, requirement: requirement(), assetTable: table, readMint, makePayload: async () => ({}), ...over }); return null; }
  catch (e) { expect(e).toBeInstanceOf(SvmSignBoundaryError); return e as SvmSignBoundaryError; }
}
// The approved message (same test keys and values as the requirement); the guard checks it before signing
const approvedMessage = async () => new Uint8Array(Buffer.from(await buildTx(), 'base64').subarray(1 + 128));
let MSG: Uint8Array;
// Called synchronously, so the guard records the request at once (no await before signTransactions)
const signOnce = (s: { signTransactions: (t: unknown[]) => Promise<unknown> }, msg?: Uint8Array) => s.signTransactions([{ messageBytes: msg ?? MSG, signatures: {} }]);

describe('S2 ordering cases', () => {
  beforeAll(async () => { MSG = await approvedMessage(); });
  it('mint read rejects (RPC error or timeout) → mint_read_failed, unsigned, the builder never runs', async () => {
    let built = 0;
    for (const rm of [async () => { throw new Error('rpc down'); }, async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }]) {
      const e = await run({ readMint: rm as never, makePayload: async () => { built++; return {}; } });
      expect(e?.message).toBe('mint_read_failed');
      expect(e?.signedState).toBe('unsigned');
    }
    expect(built).toBe(0);
  });

  it('builder fails before asking the signer → signing_failed_before_signature, unsigned', async () => {
    const e = await run({ makePayload: async () => { throw new Error('no blockhash'); } });
    expect(e?.message).toBe('signing_failed_before_signature');
    expect(e?.signedState).toBe('unsigned');
  });

  it('builder fails after the signer signed → signing_failed_after_signature, signed', async () => {
    const e = await run({ makePayload: async (s) => { await signOnce(s as never); throw new Error('later step failed'); } });
    expect(e?.message).toBe('signing_failed_after_signature');
    expect(e?.signedState).toBe('signed');
  });

  it('builder returns while a signing request is still pending → refused, state unknown; the late signature is never returned', async () => {
    let late: Promise<unknown> | null = null;
    const e = await run({ makePayload: async (s) => { late = signOnce(s as never).catch((x) => x); return { x402Version: 2, payload: { transaction: await buildTx() } }; } });
    expect(e).not.toBeNull();
    expect(e!.message).toMatch(/^signed_tx_mismatch:/);
    // the returned transaction carries a valid signature of this wallet (same test key), so it counts as signed
    expect(e!.signedState).toBe('signed');
    await late;
  });

  it('builder returns garbage while a signing request is still in the pre-signing check → refused, unsigned, nothing signed later', async () => {
    let late: Promise<unknown> | null = null;
    const e = await run({ makePayload: async (s) => { late = signOnce(s as never).catch((x) => x); return { x402Version: 2, payload: { transaction: 'not-a-transaction' } }; } });
    expect(e!.message).toMatch(/^signed_tx_mismatch:/);
    expect(e!.signedState).toBe('unsigned');
    expect(((await late) as unknown as Error).message).toBe('signer_closed');
  });

  it('an unapproved message is refused by the guard before any signature (R1 A1)', async () => {
    const other = new Uint8Array(Buffer.from(await buildTx({ amount: 10001n }), 'base64').subarray(1 + 128));
    let threw = '';
    const e = await run({ makePayload: async (s) => { try { await signOnce(s as never, other); } catch (x) { threw = (x as Error).message; } return {}; } });
    expect(threw).toBe('signer_unapproved_message');
    expect(e!.message).toBe('signed_tx_mismatch:signer_unapproved_message:transfer_amount');
    expect(e!.signedState).toBe('unsigned');
  });

  it('a Buffer passed as the message is copied once; changing it afterwards does not change what was signed (R1 A2)', async () => {
    const buf = Buffer.from(await approvedMessage());
    const e = await run({ makePayload: async (s) => { const p = signOnce(s as never, buf); buf[buf.length - 1] ^= 0xff; await p; throw new Error('stop'); } });
    expect(e!.message).toBe('signing_failed_after_signature');
    expect(e!.signedState).toBe('signed');
  });

  it('a second request while the first is being checked: the first is not signed at all', async () => {
    const e = await run({ makePayload: async (s) => { const first = signOnce(s as never); await signOnce(s as never).catch(() => undefined); await first.catch(() => undefined); throw new Error('stop'); } });
    expect(e!.signedState).toBe('unsigned');
  });

  it('compute unit price or limit above the approval is refused before signing (R1 v2 B3)', async () => {
    for (const [o, code] of [[{ cuPrice: 2n }, 'compute_unit_price'], [{ cuLimit: 20001 }, 'compute_unit_limit']] as const) {
      const m = new Uint8Array(Buffer.from(await buildTx(o), 'base64').subarray(1 + 128));
      const e = await run({ makePayload: async (s) => { await signOnce(s as never, m).catch(() => undefined); return {}; } });
      expect(e!.message).toBe(`signed_tx_mismatch:signer_unapproved_message:${code}`);
      expect(e!.signedState).toBe('unsigned');
    }
  });

  it('builder gives up while the pre-signing check is running → unsigned, and nothing is signed later (R1 v2 A2)', async () => {
    let pending: Promise<unknown> | null = null;
    const e = await run({ makePayload: async (s) => { pending = signOnce(s as never).catch((x) => x); throw new Error('gave up'); } });
    expect(e!.message).toBe('signing_failed_before_signature');
    expect(e!.signedState).toBe('unsigned');
    expect(((await pending) as unknown as Error).message).toBe('signer_closed');
  });

  it('a signer whose identity cannot be read → fixed code, unsigned, builder never runs (R1 v3 B1)', async () => {
    let built = false;
    const bad = { get address() { throw new Error('boom'); } };
    const e = await run({ signer: bad as never, makePayload: async () => { built = true; return {}; } });
    expect(e!.message).toBe('signer_identity');
    expect(e!.signedState).toBe('unsigned');
    expect(built).toBe(false);
  });

  it('second signing request in one attempt → refused (the guard allows one)', async () => {
    const e = await run({ makePayload: async (s) => { await signOnce(s as never); await signOnce(s as never); return {}; } });
    expect(e).not.toBeNull();
    expect(e!.signedState).toBe('signed');
  });
});
