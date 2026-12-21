// S2 §2-4 c / §2-6: one-shot signer for one payment attempt. The official client gets this object as its signer.
// It records the request synchronously before any async work, takes one independent copy of the message, checks that
// exact copy against the approval BEFORE signing, signs it once, keeps its own copies of the message and the
// signature, and refuses everything after it is closed. Late results are never handed on.
import { signBytes, type KeyPairSigner } from '@solana/kit';
import { copyAccountBytes } from './safe-copy.js';

/** idle → checking → signing → done | failed; 'refused' when the pre-signing check rejected the message (nothing signed) */
export type SignerState = 'idle' | 'checking' | 'refused' | 'signing' | 'done' | 'failed';

export interface GuardRecord {
  state: SignerState;
  /** A request broke a rule (second call, ≠1 message, call after close, unapproved message). Permanent for the attempt. */
  violation: string | null;
  closed: boolean;
  /** Exact message bytes passed to the signing operation (our copy). */
  message: Uint8Array | null;
  /** Signature produced (our copy). */
  signature: Uint8Array | null;
  /** Signature produced after the guard was closed or a violation (kept only as evidence, never handed on). */
  lateSignature: Uint8Array | null;
}

/** Checks the exact message bytes against the approval before any signature; returns refusal codes (empty = approved) */
export type MessageCheck = (message: Uint8Array) => Promise<string[]>;

export interface GuardedSigner {
  signer: { address: KeyPairSigner['address']; signTransactions: (txs: readonly { messageBytes: Uint8Array }[]) => Promise<Record<string, Uint8Array>[]> };
  record: Readonly<GuardRecord>;
  close(): void;
  /** True when this attempt produced any wallet signature (in time or late) */
  hasSignature(): boolean;
}

/** The signing identity, captured once by the caller before any await (R1 v2 A1) */
export interface SignerIdentity { address: KeyPairSigner['address']; privateKey: CryptoKey }
export const identityOf = (s: KeyPairSigner): SignerIdentity => ({ address: s.address, privateKey: s.keyPair.privateKey });

/** checkMessage is mandatory (R1 v2 B1): nothing is signed without the pre-signing check */
export function guardSigner(id: SignerIdentity, checkMessage: MessageCheck): GuardedSigner {
  const rec: GuardRecord = { state: 'idle', violation: null, closed: false, message: null, signature: null, lateSignature: null };
  const address = id.address;
  const key = id.privateKey;
  let calls = 0;
  const signer = {
    address,
    async signTransactions(txs: readonly { messageBytes: Uint8Array }[]) {
      // Synchronous bookkeeping before the first await
      calls++;
      if (rec.closed) { rec.violation ??= 'request_after_close'; throw new Error('signer_closed'); }
      if (calls > 1) { rec.violation ??= 'second_request'; throw new Error('signer_second_request'); }
      if (!Array.isArray(txs) || txs.length !== 1) { rec.violation ??= 'message_count'; throw new Error('signer_message_count'); }
      // One independent snapshot (exact Uint8Array/Buffer prototype, intrinsic getters, fresh memory); every later use
      // (the check, the signature, the record) reads only this snapshot
      let snap: Uint8Array;
      try { snap = copyAccountBytes((txs[0] as { messageBytes?: unknown } | undefined)?.messageBytes, 4096); } catch { rec.violation ??= 'message_type'; throw new Error('signer_message_type'); }
      rec.state = 'checking';
      let codes: string[];
      try { codes = await checkMessage(snap.slice()); } catch { codes = ['message_check_error']; }
      if (codes.length) { rec.state = 'refused'; rec.violation ??= `unapproved_message:${codes.join(',')}`; throw new Error('signer_unapproved_message'); }
      if (rec.closed || rec.violation) { rec.state = 'refused'; rec.violation ??= 'closed_before_signing'; throw new Error('signer_closed'); }
      rec.message = snap.slice();
      rec.state = 'signing';
      let sig: Uint8Array;
      try {
        sig = new Uint8Array(await signBytes(key, snap));
      } catch (e) {
        rec.state = 'failed';
        throw e;
      }
      if (rec.closed || rec.violation) {
        rec.lateSignature = sig.slice();
        rec.state = 'done';
        throw new Error('signer_closed');
      }
      rec.signature = sig.slice();
      rec.state = 'done';
      return [{ [address]: sig.slice() }];
    },
  };
  return { signer, record: rec, close() { rec.closed = true; }, hasSignature: () => rec.signature !== null || rec.lateSignature !== null };
}

/**
 * Signing state of an attempt from the guard and optional evidence (R1 v2 A2). No signature is possible while the guard is
 * idle, refused, or still checking after close (it re-checks close before signing), so those are "unsigned".
 */
export function signingState(g: GuardedSigner, evidence: boolean | null = null): 'signed' | 'unsigned' | 'unknown' {
  if (g.hasSignature() || evidence === true) return 'signed';
  const st = g.record.state;
  if (st === 'idle' || st === 'refused' || (st === 'checking' && g.record.closed)) return 'unsigned';
  return 'unknown';
}
