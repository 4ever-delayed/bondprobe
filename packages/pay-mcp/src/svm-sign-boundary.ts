// S2 signing boundary for one Solana exact payment: guarded signer → official client → safe copy → public check
// (envelope, mint, transaction) → binding to what the guard actually signed → header encode and strict re-decode.
// Any failure: nothing is returned for sending, and the error says whether a wallet signature was made.
import type { KeyPairSigner } from '@solana/kit';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import { guardSigner, identityOf, signingState } from './signer-guard.js';
import { copyAccountBytes, CopyRefused, safeCopy } from './safe-copy.js';
import { parseStrictJson } from './strict-json.js';
import { assetRowOf, checkUnsignedMessage, deepEqual, verifyExactSvmPayment, type AssetRow } from './svm-payment.js';
import { checkMint } from './svm-mint.js';
import { parseTx, strictBase64, strictEd25519Verify } from './svm-verify.js';
import { getAddressEncoder, type Address } from '@solana/kit';

export type SignedState = 'signed' | 'unsigned' | 'unknown';
export class SvmSignBoundaryError extends Error {
  constructor(readonly code: string, readonly signedState: SignedState) { super(code); }
}

/** Paths where `undefined` means "key absent" (S2 §2-1). */
const UNDEFINED_PATHS = new Set(['resource', 'extensions', 'accepted.extra.memo', 'accepted.extra.recentBlockhash']);

export interface MintReader { (network: string, mint: string): Promise<{ exists: boolean; owner: string; executable: boolean; data: Uint8Array }> }
export interface PayloadMaker { (signer: unknown, pr: PaymentRequired): Promise<unknown> }

export interface BoundaryInput {
  signer: KeyPairSigner;
  resource: PaymentRequired['resource'] | undefined;
  requirement: PaymentRequirements;
  extensions?: Record<string, unknown>;
  assetTable: AssetRow[];
  readMint: MintReader;
  /** Builds the payload with the official client using the given (guarded) signer. */
  makePayload: PayloadMaker;
}

/** Signs and checks one payment. Returns the header string only when every check passed. */
export async function signWithBoundary(i: BoundaryInput): Promise<string> {
  // Trusted configuration read once (R1 B3): the signer, its address and the asset table are not consulted again later
  // Address and private key captured together before the first await (R1 v2 A1): the pre-check and the signature use the same identity
  let id: ReturnType<typeof identityOf>;
  try { id = identityOf(i.signer); } catch { throw new SvmSignBoundaryError('signer_identity', 'unsigned'); }
  const wallet = id.address as string;
  let table: AssetRow[];
  try { table = safeCopy(i.assetTable, new Set()) as AssetRow[]; } catch { throw new SvmSignBoundaryError('asset_table', 'unsigned'); }
  // Approval snapshot: frozen copies; the official client gets its own copy.
  let approved: { requirement: unknown; resource?: unknown; extensions?: unknown };
  try {
    approved = safeCopy({ requirement: i.requirement, resource: i.resource, extensions: i.extensions }, new Set(['resource', 'extensions', 'requirement.extra.memo', 'requirement.extra.recentBlockhash']));
  } catch (e) { throw new SvmSignBoundaryError(`approval_input: ${e instanceof CopyRefused ? e.code : 'refused'}`, 'unsigned'); }
  const req = approved.requirement as { network: string; asset: string };

  // Mint state from the trusted RPC for the approved network (before signing)
  let mint;
  try {
    const m = await i.readMint(req.network, req.asset);
    mint = { network: req.network, mint: req.asset, exists: m.exists === true, owner: String(m.owner), executable: m.executable === true, data: m.exists === true ? copyAccountBytes(m.data) : new Uint8Array() };
  } catch { throw new SvmSignBoundaryError('mint_read_failed', 'unsigned'); }
  const row = assetRowOf(table, req);
  if (!row) throw new SvmSignBoundaryError('asset_unregistered', 'unsigned');
  let mintCodes: string[];
  try { mintCodes = checkMint({ exists: mint.exists, owner: mint.owner, executable: mint.executable, data: mint.data }, row); } catch { mintCodes = ['mint_check_error']; }
  if (mintCodes.length) throw new SvmSignBoundaryError(`mint_check:${mintCodes.join(',')}`, 'unsigned');

  // The guard checks the exact message against the approval before it signs (R1 A1)
  const g = guardSigner(id, (msg) => checkUnsignedMessage(msg, approved, table, wallet));
  // From here every exit goes through one place that knows whether a signature exists (R1 A6)
  let signedState: SignedState = 'unknown';
  const state = (evidence: boolean | null): SignedState => signingState(g, evidence);
  try {
    const pr = JSON.parse(JSON.stringify({ x402Version: 2, resource: approved.resource, accepts: [approved.requirement], ...(approved.extensions ? { extensions: approved.extensions } : {}) })) as PaymentRequired;
    let returned: unknown;
    try {
      returned = await i.makePayload(g.signer, pr);
    } catch {
      g.close();
      signedState = state(null);
      if (g.record.violation?.startsWith('unapproved_message')) throw new SvmSignBoundaryError(`signed_tx_mismatch:signer_${g.record.violation}`, signedState);
      throw new SvmSignBoundaryError(signedState === 'signed' ? 'signing_failed_after_signature' : signedState === 'unsigned' ? 'signing_failed_before_signature' : 'signing_state_unknown', signedState);
    }
    g.close();
    const pub = Uint8Array.from(getAddressEncoder().encode(wallet as Address));

    // Safe copy first (R1 A4): nothing is read from the returned object except through this copy
    let payload: Record<string, unknown> | null = null;
    let copyCode = '';
    try { payload = safeCopy(returned, UNDEFINED_PATHS); } catch (e) { copyCode = e instanceof CopyRefused ? e.code : 'refused'; }
    // Signature evidence independent of eligibility, from the safe copy only
    let evidence: boolean | null = null;
    if (payload) {
      try {
        const raw = strictBase64((payload.payload as { transaction?: unknown } | undefined)?.transaction);
        const p = raw ? parseTx(raw) : null;
        evidence = p && !('code' in p) ? p.tx.sigs.some((sg) => strictEd25519Verify(sg, p.tx.message, pub)) : null;
      } catch { evidence = null; }
    }
    signedState = state(payload ? evidence : null);
    const mismatch = (codes: string[]): never => { throw new SvmSignBoundaryError(`signed_tx_mismatch:${codes.join(',')}`, signedState); };
    if (g.record.violation) mismatch([`signer_${g.record.violation}`]);
    if (!g.record.signature || !g.record.message) mismatch(['signer_not_used']);
    if (!payload) return mismatch([`payload_copy_${copyCode}`]);

    const result = await verifyExactSvmPayment(payload, approved, table, {
      wallet, allowedVersions: ['legacy', 'v0'], computeUnitLimit: 20000, computeUnitPrice: 1, mintState: mint,
    });
    if (!result.ok) mismatch(result.reasons);

    // Bind to what this attempt's guard signed: same message bytes, same signature bytes in signatures[1].
    const raw = strictBase64((payload.payload as { transaction: string }).transaction);
    if (!raw) return mismatch(['tx_base64']);
    const p = parseTx(raw);
    if ('code' in p) return mismatch([p.code]);
    const msg = g.record.message!, sig = g.record.signature!;
    const slot = p.tx.sigs.length === 2 ? p.tx.sigs[1] : null;
    const sameMsg = p.tx.message.length === msg.length && p.tx.message.every((x, k) => x === msg[k]);
    const sameSig = !!slot && slot.length === 64 && sig.length === 64 && slot.every((x, k) => x === sig[k]);
    if (!sameMsg) mismatch(['signer_message_differs']);
    if (!sameSig) mismatch(['signer_signature_differs']);
    if (!strictEd25519Verify(sig, msg, pub)) mismatch(['signer_signature_invalid']);

    // Encode, then strictly decode and compare with the checked payload itself (R1 B1); only this exact string may be sent.
    let header: string;
    try { header = encodePaymentSignatureHeader(payload as never); } catch { return mismatch(['header_encode']); }
    const hb = strictBase64(header);
    if (!hb) return mismatch(['header_base64']);
    let back: unknown;
    try { back = parseStrictJson(hb); } catch { return mismatch(['header_redecode']); }
    if (!deepEqual(back, payload)) mismatch(['header_redecode']);
    // A violation recorded while the checks above were running (a late call on a retained signer) still refuses (R1 A5)
    if (g.record.violation) mismatch([`signer_${g.record.violation}`]);
    return header;
  } catch (e) {
    g.close();
    if (e instanceof SvmSignBoundaryError) throw e;
    // Unexpected failure: fixed code, with the best known signing state (a recorded signature always counts)
    throw new SvmSignBoundaryError('internal_error', signedState === 'signed' ? 'signed' : signingState(g));
  }
}
