// S2 signing boundary: checks a signed x402 exact SVM payment transaction byte by byte against what the user approved.
// Pure: no RPC, clock or randomness. Every rule from the S2 design (§2-4 a–g) is checked from the raw bytes; nothing
// from the seller or from a caller-supplied parse result is trusted. Reasons are fixed codes in a fixed check order.
import { ed25519 } from '@noble/curves/ed25519';
import { createHash } from 'node:crypto';
import { getAddressDecoder, getAddressEncoder, type Address } from '@solana/kit';
import { ataOf, TOKEN_PROGRAM } from './bond-tx.js';

export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
export const MEMO_V2_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
export const EXPECTED_CU_LIMIT = 20_000;
export const EXPECTED_CU_PRICE = 1n;
const U64_MAX = (1n << 64n) - 1n;
/** Solana's packet limit for a whole transaction, and its base64 length (R4a B2) */
export const MAX_TX_BYTES = 1232;
const MAX_TX_BASE64 = Math.ceil(MAX_TX_BYTES / 3) * 4;

/** Fixed reason codes, in check order. */
export const TX_CODES = [
  'asset_entry', 'approved_amount', 'tx_size', 'tx_base64', 'tx_format', 'tx_version', 'tx_lookup_tables', 'tx_trailing_bytes', 'tx_not_canonical',
  'signature_count', 'header', 'account_keys', 'fee_payer', 'wallet_position', 'writable_set',
  'fee_payer_signature_slot', 'wallet_signature',
  'instruction_count', 'compute_unit_limit', 'compute_unit_price', 'transfer_program', 'transfer_opcode', 'transfer_accounts',
  'transfer_source', 'transfer_mint', 'transfer_destination', 'transfer_authority', 'transfer_amount', 'transfer_decimals',
  'memo', 'recent_blockhash',
] as const;
export type TxCode = (typeof TX_CODES)[number];

export interface ApprovedSvm {
  network: string; asset: string; amount: string; payTo: string;
  feePayer: string; memo?: string; recentBlockhash?: string;
}
export interface AssetEntry { network: string; mint: string; tokenProgram: string; decimals: number }
export interface TxContext { wallet: string; allowedVersions: ReadonlyArray<'legacy' | 'v0'>; /** pre-signing check of the message only (must be exactly true): the wallet slot must be empty instead of signed; the fee payer slot is empty in both modes */ presign?: boolean }
export interface TxResult { ok: boolean; reasons: TxCode[] }

const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();
const toB58 = (b: Uint8Array) => addrDec.decode(b) as string;
const b58Bytes = (a: string) => Uint8Array.from(addrEnc.encode(a as Address));

/** Strict base64: standard alphabet, exact padding, decode→encode round trip equal to the input. */
export function strictBase64(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || s.length === 0 || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  const b = Buffer.from(s, 'base64');
  if (b.toString('base64') !== s) return null;
  return new Uint8Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

class Cur {
  i = 0;
  constructor(readonly b: Uint8Array) {}
  left() { return this.b.length - this.i; }
  u8(): number { if (this.left() < 1) throw new Error('eof'); return this.b[this.i++]; }
  bytes(n: number): Uint8Array { if (n < 0 || this.left() < n) throw new Error('eof'); const r = this.b.slice(this.i, this.i + n); this.i += n; return r; }
  /** compact-u16, shortest encoding only (≤ 3 bytes). */
  cu16(): number {
    let v = 0;
    for (let k = 0; k < 3; k++) {
      const x = this.u8();
      v |= (x & 0x7f) << (7 * k);
      if (!(x & 0x80)) {
        if (k > 0 && x === 0) throw new Error('noncanonical');
        if (k === 2 && x > 3) throw new Error('overflow');
        return v;
      }
    }
    throw new Error('overflow');
  }
}
function cu16Bytes(v: number): number[] {
  const o: number[] = [];
  do { let x = v & 0x7f; v >>= 7; if (v) x |= 0x80; o.push(x); } while (v);
  return o;
}

interface ParsedIx { prog: number; accts: number[]; data: Uint8Array }
interface ParsedTx {
  sigs: Uint8Array[]; message: Uint8Array; version: 'legacy' | 'v0';
  header: [number, number, number]; keys: string[]; blockhash: Uint8Array; ixs: ParsedIx[];
}

type ParseOut = { tx: ParsedTx } | { code: TxCode };

/** Parses the wire transaction. Unknown versions, lookup tables, trailing bytes and non-canonical forms are errors. */
export function parseTx(raw: Uint8Array): ParseOut {
  const c = new Cur(raw);
  try {
    const nSig = c.cu16();
    const sigs: Uint8Array[] = [];
    for (let k = 0; k < nSig; k++) sigs.push(c.bytes(64));
    const msgStart = c.i;
    let version: 'legacy' | 'v0' = 'legacy';
    const first = c.b[c.i];
    if (first === undefined) return { code: 'tx_format' };
    if (first & 0x80) {
      if (first !== 0x80) return { code: 'tx_version' };
      version = 'v0';
      c.u8();
    }
    const header: [number, number, number] = [c.u8(), c.u8(), c.u8()];
    const nKeys = c.cu16();
    const keys: string[] = [];
    for (let k = 0; k < nKeys; k++) keys.push(toB58(c.bytes(32)));
    const blockhash = c.bytes(32);
    const nIx = c.cu16();
    const ixs: ParsedIx[] = [];
    for (let k = 0; k < nIx; k++) {
      const prog = c.u8();
      const na = c.cu16();
      const accts = Array.from(c.bytes(na));
      const nd = c.cu16();
      ixs.push({ prog, accts, data: c.bytes(nd) });
    }
    if (version === 'v0') {
      const nAlt = c.cu16();
      if (nAlt !== 0) return { code: 'tx_lookup_tables' };
    }
    if (c.left() !== 0) return { code: 'tx_trailing_bytes' };
    const tx: ParsedTx = { sigs, message: raw.slice(msgStart), version, header, keys, blockhash, ixs };
    if (!bytesEq(serialize(tx), raw)) return { code: 'tx_not_canonical' };
    return { tx };
  } catch (e) {
    return { code: (e as Error).message === 'noncanonical' ? 'tx_not_canonical' : 'tx_format' };
  }
}

function serialize(t: ParsedTx): Uint8Array {
  const o: number[] = [...cu16Bytes(t.sigs.length)];
  for (const s of t.sigs) o.push(...s);
  if (t.version === 'v0') o.push(0x80);
  o.push(...t.header, ...cu16Bytes(t.keys.length));
  for (const k of t.keys) o.push(...b58Bytes(k));
  o.push(...t.blockhash, ...cu16Bytes(t.ixs.length));
  for (const ix of t.ixs) o.push(ix.prog, ...cu16Bytes(ix.accts.length), ...ix.accts, ...cu16Bytes(ix.data.length), ...ix.data);
  if (t.version === 'v0') o.push(0);
  return Uint8Array.from(o);
}

const bytesEq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---- Ed25519, RFC 8032 pure, cofactorless, with canonical/prime-order checks on R and A (S2 design §2-4 c) ----
const L = ed25519.CURVE.n;
const Pt = ed25519.Point;
function leBig(b: Uint8Array): bigint { let v = 0n; for (let k = b.length - 1; k >= 0; k--) v = (v << 8n) | BigInt(b[k]); return v; }
function strictPoint(bytes: Uint8Array) {
  try {
    const p = Pt.fromHex(bytes, false);
    if (p.is0() || p.isSmallOrder() || !p.isTorsionFree()) return null;
    if (!bytesEq(p.toBytes(), bytes)) return null;
    return p;
  } catch { return null; }
}
/** Valid Ed25519 public key under the S2 rules (canonical, on curve, not identity, prime-order subgroup). */
export const strictPublicKey = (pub: Uint8Array) => pub.length === 32 && strictPoint(pub) !== null;
export function strictEd25519Verify(sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): boolean {
  if (sig.length !== 64 || pub.length !== 32) return false;
  const A = strictPoint(pub); if (!A) return false;
  const Rb = sig.slice(0, 32); const R = strictPoint(Rb); if (!R) return false;
  const S = leBig(sig.slice(32)); if (S >= L) return false;
  const k = leBig(new Uint8Array(createHash('sha512').update(Rb).update(pub).update(msg).digest())) % L;
  const left = S === 0n ? Pt.ZERO : Pt.BASE.multiply(S);
  const right = k === 0n ? R : R.add(A.multiply(k));
  return left.equals(right);
}

const u32le = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
const u64le = (d: Uint8Array, o: number) => { let v = 0n; for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(d[o + k]); return v; };

/**
 * Checks one signed exact SVM transaction (base64) against the approved requirement. Format and table checks stop at the
 * first failure that makes later checks impossible; value checks collect every mismatch.
 */
export async function verifyExactSvmTx(txBase64: unknown, a: ApprovedSvm, asset: AssetEntry, ctx: TxContext): Promise<TxResult> {
  const fail = (...r: TxCode[]): TxResult => ({ ok: false, reasons: r });
  // The asset entry must be the one for this requirement (same network and mint), so token program and decimals cannot
  // come from another asset's row (R4a A1); the amount must be a canonical positive u64 before any BigInt (R4a A1/B1)
  if (asset.network !== a.network || asset.mint !== a.asset) return fail('asset_entry');
  if (typeof a.amount !== 'string' || !/^[1-9][0-9]{0,19}$/.test(a.amount) || BigInt(a.amount) > U64_MAX) return fail('approved_amount');
  if (typeof txBase64 === 'string' && txBase64.length > MAX_TX_BASE64) return fail('tx_size');
  const raw = strictBase64(txBase64);
  if (!raw) return fail('tx_base64');
  if (raw.length > MAX_TX_BYTES) return fail('tx_size');
  const p = parseTx(raw);
  if ('code' in p) return fail(p.code);
  const t = p.tx;
  if (!ctx.allowedVersions.includes(t.version)) return fail('tx_version');
  if (t.sigs.length !== 2) return fail('signature_count');
  if (t.header[0] !== 2 || t.header[1] !== 1 || t.header[2] !== 4) return fail('header');

  const tp = asset.tokenProgram;
  const [src, dst] = await Promise.all([ataOf(ctx.wallet, a.asset, tp), ataOf(a.payTo, a.asset, tp)]);
  const role = { feePayer: a.feePayer, wallet: ctx.wallet, src, dst, mint: a.asset, cb: COMPUTE_BUDGET_PROGRAM, tp, memo: MEMO_V2_PROGRAM };
  const roleKeys = Object.values(role);
  if (new Set(roleKeys).size !== 8 || t.keys.length !== 8 || new Set(t.keys).size !== 8 || !roleKeys.every((k) => t.keys.includes(k))) return fail('account_keys');
  if (t.keys[0] !== role.feePayer) return fail('fee_payer');
  if (t.keys[1] !== role.wallet) return fail('wallet_position');
  // Writable: signers [0] writable, [1] read-only; unsigned [2..8): first (8-2-4)=2 writable, last 4 read-only.
  const writable = new Set([t.keys[0], t.keys[2], t.keys[3]]);
  if (!(writable.size === 3 && writable.has(role.feePayer) && writable.has(src) && writable.has(dst))) return fail('writable_set');

  const reasons: TxCode[] = [];
  if (!t.sigs[0].every((x) => x === 0)) reasons.push('fee_payer_signature_slot');
  if (ctx.presign === true) { if (!t.sigs[1].every((x) => x === 0)) reasons.push('wallet_signature'); }
  else if (!strictEd25519Verify(t.sigs[1], t.message, b58Bytes(ctx.wallet))) reasons.push('wallet_signature');

  if (t.ixs.length !== 4) return fail(...reasons, 'instruction_count');
  const k = (i: number) => t.keys[i];
  const [cul, cup, tr, memo] = t.ixs;
  if (k(cul.prog) !== role.cb || cul.accts.length !== 0 || cul.data.length !== 5 || cul.data[0] !== 0x02 || u32le(cul.data, 1) !== EXPECTED_CU_LIMIT) reasons.push('compute_unit_limit');
  if (k(cup.prog) !== role.cb || cup.accts.length !== 0 || cup.data.length !== 9 || cup.data[0] !== 0x03 || u64le(cup.data, 1) !== EXPECTED_CU_PRICE) reasons.push('compute_unit_price');
  if (k(tr.prog) !== tp) reasons.push('transfer_program');
  if (tr.data.length !== 10 || tr.data[0] !== 0x0c) reasons.push('transfer_opcode');
  if (tr.accts.length !== 4) reasons.push('transfer_accounts');
  else {
    if (k(tr.accts[0]) !== src) reasons.push('transfer_source');
    if (k(tr.accts[1]) !== a.asset) reasons.push('transfer_mint');
    if (k(tr.accts[2]) !== dst) reasons.push('transfer_destination');
    if (k(tr.accts[3]) !== ctx.wallet) reasons.push('transfer_authority');
  }
  if (tr.data.length === 10) {
    if (u64le(tr.data, 1) !== BigInt(a.amount)) reasons.push('transfer_amount');
    if (tr.data[9] !== asset.decimals) reasons.push('transfer_decimals');
  }
  const memoOk = k(memo.prog) === role.memo && memo.accts.length === 0 && (
    a.memo ? bytesEq(memo.data, new TextEncoder().encode(a.memo))
      : memo.data.length === 32 && memo.data.every((x) => (x >= 0x30 && x <= 0x39) || (x >= 0x61 && x <= 0x66)));
  if (!memoOk) reasons.push('memo');
  if (a.recentBlockhash !== undefined && !bytesEq(t.blockhash, b58Bytes(a.recentBlockhash))) reasons.push('recent_blockhash');
  // Every instruction's account indexes must be in range (already implied by key lookups above returning role keys).
  return { ok: reasons.length === 0, reasons: TX_CODES.filter((c) => reasons.includes(c)) };
}

export { U64_MAX, TOKEN_PROGRAM };
