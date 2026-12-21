// S2 signer guard: exactly one message, exactly once; nothing after close; late results not handed on.
import { describe, expect, it } from 'vitest';
import { createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit';
import { guardSigner as rawGuard, identityOf, signingState } from '../src/signer-guard.js';
import type { KeyPairSigner } from '@solana/kit';
// Signer mechanics only: the pre-signing check approves everything here (the boundary tests cover the real check)
const untilSigning = async (g: { record: { state: string } }) => { for (let k = 0; k < 100 && g.record.state !== 'signing'; k++) await Promise.resolve(); expect(g.record.state).toBe('signing'); };
const guardSigner = (s: KeyPairSigner, check: (m: Uint8Array) => Promise<string[]> = async () => []) => rawGuard(identityOf(s), check);
import { strictEd25519Verify } from '../src/svm-verify.js';
import { addrBytes } from './helpers/s2-fixtures.js';

const signer = () => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(7));
const msg = () => ({ messageBytes: Uint8Array.from([1, 2, 3, 4]) });

describe('S2 guardSigner', () => {
  it('signs one message once; keeps its own copies; the signature verifies', async () => {
    const s = await signer(); const g = guardSigner(s);
    const m = msg();
    const [out] = await g.signer.signTransactions([m]);
    m.messageBytes[0] = 99; // caller changes its buffer afterwards
    expect([...g.record.message!]).toEqual([1, 2, 3, 4]);
    expect(strictEd25519Verify(out[s.address], Uint8Array.from([1, 2, 3, 4]), addrBytes(s.address))).toBe(true);
    out[s.address][0] ^= 1; // caller changes the returned signature
    expect(strictEd25519Verify(g.record.signature!, Uint8Array.from([1, 2, 3, 4]), addrBytes(s.address))).toBe(true);
    expect(g.record.state).toBe('done');
    expect(g.record.violation).toBeNull();
  });
  it('refuses a second request and records a permanent violation', async () => {
    const g = guardSigner(await signer());
    await g.signer.signTransactions([msg()]);
    await expect(g.signer.signTransactions([msg()])).rejects.toThrow('signer_second_request');
    expect(g.record.violation).toBe('second_request');
  });
  it('refuses two messages in one call before signing', async () => {
    const g = guardSigner(await signer());
    await expect(g.signer.signTransactions([msg(), msg()])).rejects.toThrow('signer_message_count');
    expect(g.record.state).toBe('idle');
    expect(g.record.violation).toBe('message_count');
  });
  it('refuses any request after close (nothing signed)', async () => {
    const g = guardSigner(await signer());
    g.close();
    await expect(g.signer.signTransactions([msg()])).rejects.toThrow('signer_closed');
    expect(g.record.state).toBe('idle');
    expect(g.record.signature).toBeNull();
  });
  it('a signature finished after close is not handed back and is kept only for reflection blocking', async () => {
    const g = guardSigner(await signer());
    const p = g.signer.signTransactions([msg()]);
    await untilSigning(g);
    g.close(); // closes while the signing operation is in flight
    await expect(p).rejects.toThrow('signer_closed');
    expect(g.record.signature).toBeNull();
    expect(g.record.lateSignature).not.toBeNull();
  });
  it('a second request while the first is in flight marks the attempt failed; the first result is not handed on', async () => {
    const g = guardSigner(await signer());
    const first = g.signer.signTransactions([msg()]);
    await untilSigning(g);
    await expect(g.signer.signTransactions([msg()])).rejects.toThrow('signer_second_request');
    await expect(first).rejects.toThrow('signer_closed');
    expect(g.record.violation).toBe('second_request');
    expect(g.record.lateSignature).not.toBeNull();
  });
});

describe('S2 guardSigner — signing check additions', () => {
  it('a late signature (violation during signing) counts as a signature for hasSignature()', async () => {
    const g = guardSigner(await signer());
    const first = g.signer.signTransactions([msg()]);
    await untilSigning(g);
    await g.signer.signTransactions([msg()]).catch(() => undefined); // second request while signing
    await expect(first).rejects.toThrow('signer_closed');
    expect(g.record.signature).toBeNull();
    expect(g.record.lateSignature).not.toBeNull();
    expect(g.hasSignature()).toBe(true);
  });
  it('the pre-signing check sees the exact snapshot; a refusal signs nothing', async () => {
    const seen: number[][] = [];
    const g = guardSigner(await signer(), async (m) => { seen.push([...m]); return ['transfer_amount']; });
    await expect(g.signer.signTransactions([msg()])).rejects.toThrow('signer_unapproved_message');
    expect(seen).toEqual([[1, 2, 3, 4]]);
    expect(g.record.state).toBe('refused');
    expect(g.hasSignature()).toBe(false);
    expect(g.record.violation).toBe('unapproved_message:transfer_amount');
  });
  it('a proxy or a look-alike object as message bytes is refused without signing', async () => {
    for (const bad of [new Proxy(Uint8Array.from([1, 2]), {}), { length: 2, 0: 1, 1: 2 }, Object.setPrototypeOf(Uint8Array.from([1]), Object.create(Uint8Array.prototype))]) {
      const g = guardSigner(await signer());
      await expect(g.signer.signTransactions([{ messageBytes: bad as Uint8Array }])).rejects.toThrow('signer_message_type');
      expect(g.hasSignature()).toBe(false);
    }
  });
  it('closing during the pre-signing check: nothing is signed', async () => {
    let release!: () => void;
    const g = guardSigner(await signer(), () => new Promise((r) => { release = () => r([]); }));
    const p = g.signer.signTransactions([msg()]);
    await new Promise((r) => setTimeout(r, 0));
    g.close(); release();
    await expect(p).rejects.toThrow('signer_closed');
    expect(g.hasSignature()).toBe(false);
    expect(g.record.violation).toBe('closed_before_signing');
  });
});

describe('S2 guardSigner — R1 v2 additions', () => {
  it('closing while the pre-signing check is still running: state "unsigned" at once, and the release signs nothing', async () => {
    let release!: () => void;
    const g = guardSigner(await signer(), () => new Promise((r) => { release = () => r([]); }));
    const p = g.signer.signTransactions([msg()]);
    await new Promise((r) => setTimeout(r, 0));
    g.close();
    expect(signingState(g)).toBe('unsigned');
    release();
    await expect(p).rejects.toThrow('signer_closed');
    expect(signingState(g)).toBe('unsigned');
  });
  it('the identity is captured once: changing the signer object afterwards changes nothing', async () => {
    const s = { ...(await signer()) } as { address: string; keyPair: CryptoKeyPair };
    const id = identityOf(s as never);
    const other = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(9));
    const g = rawGuard(id, async () => []);
    s.address = other.address;
    s.keyPair = other.keyPair;
    const [out] = await g.signer.signTransactions([msg()]);
    expect(Object.keys(out)).toEqual([id.address]);
    expect(strictEd25519Verify(out[id.address], Uint8Array.from([1, 2, 3, 4]), addrBytes(id.address))).toBe(true);
  });
});
