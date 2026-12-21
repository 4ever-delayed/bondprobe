// S2 §2-3: mint account check from raw account bytes (no RPC here; the caller passes what its trusted RPC returned).
// Token: exactly 82 bytes. Token-2022 with extensions: ≥166 bytes, zero padding 82..164, AccountType Mint at 165, then a
// fully parsed TLV list whose extension set must equal the asset table's set exactly. Only metadataPointer and
// tokenMetadata are supported in S2. Lengths are checked against the remaining TLV range before any allocation.
import { TOKEN_PROGRAM } from './bond-tx.js';
import { TOKEN_2022_PROGRAM } from './svm-verify.js';

export const EXT_METADATA_POINTER = 18;
export const EXT_TOKEN_METADATA = 19;
export const SUPPORTED_EXTENSIONS: Readonly<Record<string, number>> = Object.freeze({ metadataPointer: EXT_METADATA_POINTER, tokenMetadata: EXT_TOKEN_METADATA });

export const MINT_CODES = [
  'mint_config', 'mint_missing', 'mint_executable', 'mint_owner', 'mint_length', 'mint_uninitialized', 'mint_coption',
  'mint_decimals', 'mint_padding', 'mint_account_type', 'mint_tlv', 'mint_extensions',
] as const;
export type MintCode = (typeof MINT_CODES)[number];

export interface MintAsset { tokenProgram: string; decimals: number; extensions: string[] }
export interface MintAccount { exists: boolean; owner: string; executable: boolean; data: Uint8Array }

const u16 = (d: Uint8Array, o: number) => d[o] | (d[o + 1] << 8);
const u32 = (d: Uint8Array, o: number) => (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;

/** Exactly consumes a tokenMetadata value (Borsh). Returns false on any bound or length problem. */
function tokenMetadataOk(v: Uint8Array): boolean {
  let i = 64; // updateAuthority, mint
  if (v.length < i) return false;
  const str = () => { if (v.length - i < 4) return false; const n = u32(v, i); i += 4; if (n > v.length - i) return false; i += n; return true; };
  if (!str() || !str() || !str()) return false; // name, symbol, uri
  if (v.length - i < 4) return false;
  const pairs = u32(v, i); i += 4;
  if (pairs > (v.length - i) / 8) return false; // each pair needs at least 8 bytes of length prefixes
  for (let k = 0; k < pairs; k++) if (!str() || !str()) return false;
  return i === v.length;
}

export function checkMint(acct: MintAccount, asset: MintAsset): MintCode[] {
  const allowed = new Set(Object.keys(SUPPORTED_EXTENSIONS));
  const extId = (e: string) => (Object.hasOwn(SUPPORTED_EXTENSIONS, e) ? SUPPORTED_EXTENSIONS[e]! : -1);
  if (asset.tokenProgram !== TOKEN_PROGRAM && asset.tokenProgram !== TOKEN_2022_PROGRAM) return ['mint_config'];
  if (asset.extensions.some((e) => !allowed.has(e)) || new Set(asset.extensions).size !== asset.extensions.length) return ['mint_config'];
  if (asset.tokenProgram === TOKEN_PROGRAM && asset.extensions.length) return ['mint_config'];
  if (!Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 18) return ['mint_config'];
  if (!acct.exists) return ['mint_missing'];
  if (acct.executable) return ['mint_executable'];
  if (acct.owner !== asset.tokenProgram) return ['mint_owner'];
  const d = acct.data;
  const withExt = asset.extensions.length > 0;
  if (withExt ? d.length < 166 || d.length === 355 : d.length !== 82) return ['mint_length'];
  const out: MintCode[] = [];
  const tagA = u32(d, 0), tagF = u32(d, 46);
  if (tagA > 1 || tagF > 1) out.push('mint_coption');
  if (d[45] !== 1) out.push('mint_uninitialized');
  if (d[44] !== asset.decimals) out.push('mint_decimals');
  if (!withExt) return out;
  for (let k = 82; k < 165; k++) if (d[k] !== 0) { out.push('mint_padding'); break; }
  if (d[165] !== 1) { out.push('mint_account_type'); return out; }
  const seen: number[] = [];
  let i = 166;
  while (i < d.length) {
    // A remainder shorter than a TLV header is allowed only as zero padding (Token-2022 pads a mint whose length would be
    // 355, the multisig size, with an Uninitialized marker; R4a B3)
    if (d.length - i < 4) { for (let k = i; k < d.length; k++) if (d[k] !== 0) { out.push('mint_tlv'); return out; } break; }
    const type = u16(d, i), len = u16(d, i + 2);
    if (type === 0) { // uninitialized: rest must be all zero
      for (let k = i; k < d.length; k++) if (d[k] !== 0) { out.push('mint_tlv'); return out; }
      break;
    }
    i += 4;
    if (len > d.length - i) { out.push('mint_tlv'); return out; }
    const v = d.subarray(i, i + len);
    if (type === EXT_METADATA_POINTER ? len !== 64 : type === EXT_TOKEN_METADATA ? !tokenMetadataOk(v) : false) { out.push('mint_tlv'); return out; }
    seen.push(type);
    i += len;
  }
  const want = asset.extensions.map(extId).sort((x, y) => x - y);
  const got = [...seen].sort((x, y) => x - y);
  if (want.length !== got.length || want.some((x, k) => x !== got[k])) out.push('mint_extensions');
  return out;
}
