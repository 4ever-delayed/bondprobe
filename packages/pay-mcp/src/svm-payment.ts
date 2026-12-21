// S2 public check: verifyExactSvmPayment(paymentPayload, approved, assetTable, trustedContext).
// Validates every input on its own (schedule A of the S2 design), then the envelope (§2-5), the mint state (§2-3) and the
// signed transaction (§2-4). It never trusts a caller's earlier checks. Pure: no RPC, clock or randomness.
import { getAddressEncoder, type Address } from '@solana/kit';
import { checkMint, SUPPORTED_EXTENSIONS, type MintCode } from './svm-mint.js';
import { strictPublicKey, verifyExactSvmTx, TOKEN_2022_PROGRAM, EXPECTED_CU_LIMIT, EXPECTED_CU_PRICE, type TxCode } from './svm-verify.js';
import { TOKEN_PROGRAM } from './bond-tx.js';
import { copyAccountBytes, isForbiddenKey, safeCopy } from './safe-copy.js';

/** Supported SVM networks (fixed; callers cannot extend). */
export const SVM_NETWORKS = Object.freeze(['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'] as const);
export const ALLOWED_EXTENSION_KEYS = Object.freeze(['payment-identifier', 'bazaar'] as const);

export const PAYMENT_CODES = [
  'trusted_context', 'asset_table', 'approved_shape', 'requirement_invalid', 'accepted_invalid', 'asset_unregistered',
  'self_payment', 'fee_payer_is_wallet', 'envelope_keys', 'envelope_version', 'payload_keys', 'accepted_mismatch',
  'resource_mismatch', 'extensions_mismatch', 'mint_query_mismatch',
] as const;
export type PaymentCode = (typeof PAYMENT_CODES)[number];
export type Code = PaymentCode | MintCode | TxCode;

export interface AssetRow { network: string; mint: string; tokenProgram: string; decimals: number; extensions: string[] }
export interface TrustedContext {
  wallet: string;
  allowedVersions: Array<'legacy' | 'v0'>;
  computeUnitLimit: number;
  computeUnitPrice: number | bigint;
  mintState: { network: string; mint: string; exists: boolean; owner: string; executable: boolean; data: Uint8Array };
}
export interface PaymentResult { ok: boolean; reasons: Code[] }

type Obj = Record<string, unknown>;
const isPlain = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const enc = getAddressEncoder();
function isAddr(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  try { return enc.encode(v as Address).length === 32; } catch { return false; }
}
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** JSON-safe value per S2 §2-1 (plain objects/arrays, safe integers, no -0, no lone surrogates, no undefined). */
export function jsonSafe(v: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (v === null || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isSafeInteger(v) && !Object.is(v, -0);
  if (typeof v === 'string') return !LONE_SURROGATE.test(v);
  if (Array.isArray(v)) {
    if (Object.getPrototypeOf(v) !== Array.prototype || Reflect.ownKeys(v).length !== v.length + 1) return false;
    for (let i = 0; i < v.length; i++) { const d = Object.getOwnPropertyDescriptor(v, i); if (!d || !('value' in d) || !d.enumerable || !jsonSafe(d.value, depth + 1)) return false; }
    return true;
  }
  if (!isPlain(v)) return false;
  for (const k of Reflect.ownKeys(v)) {
    if (typeof k !== 'string' || LONE_SURROGATE.test(k) || isForbiddenKey(k)) return false;
    const d = Object.getOwnPropertyDescriptor(v, k)!;
    if (!('value' in d) || !d.enumerable || !jsonSafe(d.value, depth + 1)) return false;
  }
  return true;
}

/** Structural equality: object key order ignored, array order kept, types exact. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  if (!isPlain(a) || !isPlain(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

const REQ_KEYS = ['scheme', 'network', 'asset', 'amount', 'payTo', 'maxTimeoutSeconds', 'extra'];
const U64_MAX = (1n << 64n) - 1n;
/** The one rule for finding a requirement's asset row (shared by every check so they cannot drift) */
export const assetRowOf = (assets: readonly AssetRow[], r: object): AssetRow | undefined => { const q = r as { network?: unknown; asset?: unknown }; return assets.find((a) => a.network === q.network && a.mint === q.asset); };

function validRequirement(r: unknown, assets: AssetRow[], wallet: string): PaymentCode | null {
  if (!isPlain(r) || !jsonSafe(r)) return 'requirement_invalid';
  const keys = Object.keys(r);
  if (keys.length !== REQ_KEYS.length || !REQ_KEYS.every((k) => Object.hasOwn(r, k))) return 'requirement_invalid';
  if (r.scheme !== 'exact' || typeof r.network !== 'string' || !(SVM_NETWORKS as readonly string[]).includes(r.network)) return 'requirement_invalid';
  if (!isAddr(r.asset) || !isAddr(r.payTo)) return 'requirement_invalid';
  if (typeof r.amount !== 'string' || !/^[1-9]\d*$/.test(r.amount) || BigInt(r.amount) > U64_MAX) return 'requirement_invalid';
  if (typeof r.maxTimeoutSeconds !== 'number' || !Number.isSafeInteger(r.maxTimeoutSeconds) || r.maxTimeoutSeconds <= 0) return 'requirement_invalid';
  const x = r.extra;
  if (!isPlain(x)) return 'requirement_invalid';
  for (const bad of ['splits', 'paymentFlow', 'assetTransferMethod']) if (Object.hasOwn(x, bad)) return 'requirement_invalid';
  if (!Object.hasOwn(x, 'feePayer') || !isAddr(x.feePayer)) return 'requirement_invalid';
  if (Object.hasOwn(x, 'memo') && (typeof x.memo !== 'string' || new TextEncoder().encode(x.memo).length > 256)) return 'requirement_invalid';
  if (Object.hasOwn(x, 'recentBlockhash') && !isAddr(x.recentBlockhash)) return 'requirement_invalid';
  if (!assetRowOf(assets, r)) return 'asset_unregistered';
  if (r.payTo === wallet) return 'self_payment';
  if (x.feePayer === wallet) return 'fee_payer_is_wallet';
  return null;
}
function validResource(v: unknown) {
  return isPlain(v) && jsonSafe(v) && Object.hasOwn(v, 'url') && typeof v.url === 'string'
    && (!Object.hasOwn(v, 'description') || typeof v.description === 'string')
    && (!Object.hasOwn(v, 'mimeType') || typeof v.mimeType === 'string');
}
function validExtensions(v: unknown) {
  return isPlain(v) && jsonSafe(v) && Object.keys(v).every((k) => (ALLOWED_EXTENSION_KEYS as readonly string[]).includes(k) && v[k] !== null);
}

function validContext(c: TrustedContext): boolean {
  if (!isPlain(c) || typeof c.wallet !== 'string' || typeof c.computeUnitLimit !== 'number'
    || !(typeof c.computeUnitPrice === 'number' ? Number.isSafeInteger(c.computeUnitPrice) : typeof c.computeUnitPrice === 'bigint')) return false;
  const pub = (() => { try { return Uint8Array.from(enc.encode(c.wallet as Address)); } catch { return null; } })();
  return !!pub && strictPublicKey(pub)
    && denseArray(c.allowedVersions) && c.allowedVersions.length > 0 && c.allowedVersions.every((v) => v === 'legacy' || v === 'v0')
    && c.computeUnitLimit === EXPECTED_CU_LIMIT && BigInt(c.computeUnitPrice) === EXPECTED_CU_PRICE
    && isPlain(c.mintState) && c.mintState.data instanceof Uint8Array;
}
/** A plain array whose own keys are exactly its indexes and length, each index an enumerable data property (every/some skip
 * holes, and a key count alone can be made up by an extra property; R4b v2 B3) */
function denseArray(v: unknown): v is unknown[] {
  if (!Array.isArray(v) || Object.getPrototypeOf(v) !== Array.prototype || Reflect.ownKeys(v).length !== v.length + 1) return false;
  for (let i = 0; i < v.length; i++) { const d = Object.getOwnPropertyDescriptor(v, i); if (!d || !('value' in d) || !d.enumerable) return false; }
  return true;
}
function validAssets(t: AssetRow[]): boolean {
  if (!denseArray(t)) return false;
  const seen = new Set<string>();
  for (const a of t) {
    if (!isPlain(a) || !denseArray(a.extensions)) return false;
    if (!(SVM_NETWORKS as readonly string[]).includes(a.network) || !isAddr(a.mint)) return false;
    if (a.tokenProgram !== TOKEN_PROGRAM && a.tokenProgram !== TOKEN_2022_PROGRAM) return false;
    if (!Number.isInteger(a.decimals) || a.decimals < 0 || a.decimals > 18) return false;
    if (a.extensions.some((e) => !Object.hasOwn(SUPPORTED_EXTENSIONS, e))) return false;
    if (a.tokenProgram === TOKEN_PROGRAM && a.extensions.length) return false;
    const k = `${a.network} ${a.mint}`;
    if (seen.has(k)) return false;
    seen.add(k);
  }
  return true;
}

/** The transaction-level approval taken from a requirement (the same mapping for the pre-signing and the final check) */
export function approvedSvmOf(r: Obj & { extra: Obj }) {
  // An empty memo means the same as no memo: the transaction then carries the 32-hex nonce memo (x402 exact SVM)
  const memo = Object.hasOwn(r.extra, 'memo') && typeof r.extra.memo === 'string' && r.extra.memo !== '' ? r.extra.memo : undefined;
  return {
    network: r.network as string, asset: r.asset as string, amount: r.amount as string, payTo: r.payTo as string,
    feePayer: r.extra.feePayer as string, memo, recentBlockhash: Object.hasOwn(r.extra, 'recentBlockhash') ? r.extra.recentBlockhash as string : undefined,
  };
}

/** Paths where undefined means "absent" in an approval and in a payment payload (shared with svm-sign-boundary) */
export const APPROVED_UNDEFINED: readonly string[] = Object.freeze(['resource', 'extensions', 'requirement.extra.memo', 'requirement.extra.recentBlockhash']);
export const PAYLOAD_UNDEFINED: readonly string[] = Object.freeze(['resource', 'extensions', 'accepted.extra.memo', 'accepted.extra.recentBlockhash']);
// Private sets built from the frozen lists: nothing outside this module can add an exception (R4b v2 B2)
const APPROVED_UNDEFINED_SET: ReadonlySet<string> = new Set(APPROVED_UNDEFINED);
const PAYLOAD_UNDEFINED_SET: ReadonlySet<string> = new Set(PAYLOAD_UNDEFINED);
/** A frozen copy of an outside value, read once (no getters or proxies can change it between checks; R4b A1), or null */
function snapshot<T>(v: unknown, undefinedPaths: ReadonlySet<string>): T | null {
  try { return safeCopy<T>(v, undefinedPaths); } catch { return null; }
}

/** Pre-signing check: the exact message bytes, with both signature slots empty, against the approval */
export async function checkUnsignedMessage(messageIn: Uint8Array, approvedIn: unknown, assetTableIn: AssetRow[], wallet: string): Promise<string[]> {
  // The message bytes are copied once into fresh memory (genuine Uint8Array over a live, unshared buffer; R4b v2 A1)
  let message: Uint8Array;
  try { message = copyAccountBytes(messageIn, 1232); } catch { return ['approved_shape']; }
  // Same input rules as the final check (R4b A1, B2): snapshots, a valid asset table and approval wrapper
  const assetTable = snapshot<AssetRow[]>(assetTableIn, new Set());
  if (!assetTable || !validAssets(assetTable)) return ['asset_table'];
  const approved = snapshot<unknown>(approvedIn, APPROVED_UNDEFINED_SET);
  if (!isPlain(approved) || !Object.keys(approved).every((k) => ['requirement', 'resource', 'extensions'].includes(k)) || !Object.hasOwn(approved, 'requirement')) return ['approved_shape'];
  if (typeof wallet !== 'string') return ['approved_shape'];
  // resource and extensions are checked here too, so a malformed approval is refused before anything is signed
  if (Object.hasOwn(approved, 'resource') && !validResource(approved.resource)) return ['approved_shape'];
  if (Object.hasOwn(approved, 'extensions') && !validExtensions(approved.extensions)) return ['approved_shape'];
  const rq = validRequirement(approved.requirement, assetTable, wallet);
  if (rq) return [rq];
  const r = approved.requirement as Obj & { extra: Obj };
  const row = assetRowOf(assetTable, r);
  if (!row) return ['asset_unregistered'];
  const tx = Buffer.concat([Buffer.from([2]), Buffer.alloc(128), Buffer.from(message)]).toString('base64');
  const res = await verifyExactSvmTx(tx, approvedSvmOf(r), row, { wallet, allowedVersions: ['legacy', 'v0'], presign: true });
  return res.ok ? [] : res.reasons;
}

export async function verifyExactSvmPayment(paymentPayloadIn: unknown, approvedIn: unknown, assetTableIn: AssetRow[], ctx: TrustedContext): Promise<PaymentResult> {
  const fail = (...r: Code[]): PaymentResult => ({ ok: false, reasons: r });
  if (!validContext(ctx)) return fail('trusted_context');
  // The mint state is read once too: typed fields and the account bytes copied into fresh memory
  let ms: { network: string; mint: string; exists: boolean; owner: string; executable: boolean; data: Uint8Array };
  try {
    const m = ctx.mintState;
    const [network, mint, exists, owner, executable] = [m.network, m.mint, m.exists, m.owner, m.executable];
    if (typeof network !== 'string' || typeof mint !== 'string' || typeof exists !== 'boolean' || typeof owner !== 'string' || typeof executable !== 'boolean') return fail('trusted_context');
    ms = { network, mint, exists, owner, executable, data: copyAccountBytes(m.data) };
  } catch { return fail('trusted_context'); }
  // Every outside value is read once into a frozen copy and only the copy is checked and used (R4b A1)
  const assetTable = snapshot<AssetRow[]>(assetTableIn, new Set());
  if (!assetTable || !validAssets(assetTable)) return fail('asset_table');
  const approved = snapshot<unknown>(approvedIn, APPROVED_UNDEFINED_SET);
  if (approved === null) return fail('approved_shape');
  const paymentPayload = snapshot<unknown>(paymentPayloadIn, PAYLOAD_UNDEFINED_SET);
  if (paymentPayload === null) return fail('envelope_keys');
  if (!isPlain(approved) || !Object.keys(approved).every((k) => ['requirement', 'resource', 'extensions'].includes(k)) || !Object.hasOwn(approved, 'requirement')) return fail('approved_shape');
  const rq = validRequirement(approved.requirement, assetTable, ctx.wallet);
  if (rq) return fail(rq === 'requirement_invalid' ? 'requirement_invalid' : rq);
  if (Object.hasOwn(approved, 'resource') && !validResource(approved.resource)) return fail('approved_shape');
  if (Object.hasOwn(approved, 'extensions') && !validExtensions(approved.extensions)) return fail('approved_shape');

  const p = paymentPayload;
  if (!isPlain(p) || !jsonSafe(p) || !Object.keys(p).every((k) => ['x402Version', 'payload', 'accepted', 'resource', 'extensions'].includes(k))
    || !Object.hasOwn(p, 'x402Version') || !Object.hasOwn(p, 'payload') || !Object.hasOwn(p, 'accepted')) return fail('envelope_keys');
  if (p.x402Version !== 2) return fail('envelope_version');
  if (!isPlain(p.payload) || Object.keys(p.payload).length !== 1 || !Object.hasOwn(p.payload, 'transaction') || typeof p.payload.transaction !== 'string') return fail('payload_keys');
  const acc = validRequirement(p.accepted, assetTable, ctx.wallet);
  if (acc) return fail(acc === 'requirement_invalid' ? 'accepted_invalid' : acc);
  const reasons: Code[] = [];
  if (!deepEqual(p.accepted, approved.requirement)) reasons.push('accepted_mismatch');
  if (Object.hasOwn(p, 'resource') !== Object.hasOwn(approved, 'resource') || (Object.hasOwn(p, 'resource') && !deepEqual(p.resource, approved.resource))) reasons.push('resource_mismatch');
  if (Object.hasOwn(p, 'extensions') !== Object.hasOwn(approved, 'extensions') || (Object.hasOwn(p, 'extensions') && !deepEqual(p.extensions, approved.extensions))) reasons.push('extensions_mismatch');
  if (reasons.length) return fail(...reasons);

  const r = approved.requirement as Obj & { extra: Obj };
  const row = assetRowOf(assetTable, r)!;
  if (ms.network !== r.network || ms.mint !== r.asset) return fail('mint_query_mismatch');
  const mintCodes = checkMint({ exists: ms.exists, owner: ms.owner, executable: ms.executable, data: ms.data }, row);
  if (mintCodes.length) return fail(...mintCodes);
  const tx = await verifyExactSvmTx(p.payload.transaction, approvedSvmOf(r), row, { wallet: ctx.wallet, allowedVersions: ctx.allowedVersions });
  return tx.ok ? { ok: true, reasons: [] } : fail(...tx.reasons);
}
