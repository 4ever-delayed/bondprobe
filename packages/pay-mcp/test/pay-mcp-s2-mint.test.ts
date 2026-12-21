// S2 §2-3 mint account check (synthetic test bytes only; no real mint addresses).
import { describe, expect, it } from 'vitest';
import { TOKEN_PROGRAM } from '../src/bond-tx.js';
import { TOKEN_2022_PROGRAM } from '../src/svm-verify.js';
import { checkMint, EXT_METADATA_POINTER, EXT_TOKEN_METADATA } from '../src/svm-mint.js';

const le32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
const le16 = (v: number) => [v & 255, (v >> 8) & 255];
function base(decimals = 6, mintTag = 0, freezeTag = 0): number[] {
  const b = new Array(82).fill(0);
  b.splice(0, 4, ...le32(mintTag)); b[44] = decimals; b[45] = 1; b.splice(46, 4, ...le32(freezeTag));
  return b;
}
const str = (s: string) => { const e = [...new TextEncoder().encode(s)]; return [...le32(e.length), ...e]; };
const metaValue = (pairs = 0) => [...new Array(64).fill(1), ...str('Test'), ...str('TST'), ...str('https://example.test/t.json'), ...le32(pairs)];
const tlv = (type: number, v: number[]) => [...le16(type), ...le16(v.length), ...v];
function t22(exts: number[][], tail: number[] = []): Uint8Array {
  return Uint8Array.from([...base(), ...new Array(83).fill(0), 1, ...exts.flat(), ...tail]);
}
const ok22 = () => t22([tlv(EXT_METADATA_POINTER, new Array(64).fill(2)), tlv(EXT_TOKEN_METADATA, metaValue())]);
const A22 = { tokenProgram: TOKEN_2022_PROGRAM, decimals: 6, extensions: ['metadataPointer', 'tokenMetadata'] };
const acct = (data: Uint8Array, owner = TOKEN_2022_PROGRAM) => ({ exists: true, owner, executable: false, data });

describe('S2 checkMint', () => {
  it('accepts a Token mint and a Token-2022 mint with exactly the two metadata extensions', () => {
    expect(checkMint(acct(Uint8Array.from(base()), TOKEN_PROGRAM), { tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] })).toEqual([]);
    expect(checkMint(acct(ok22()), A22)).toEqual([]);
  });
  it('refuses missing, executable, wrong owner, wrong decimals, bad COption tag, uninitialized', () => {
    expect(checkMint({ ...acct(ok22()), exists: false }, A22)).toEqual(['mint_missing']);
    expect(checkMint({ ...acct(ok22()), executable: true }, A22)).toEqual(['mint_executable']);
    expect(checkMint(acct(ok22(), TOKEN_PROGRAM), A22)).toEqual(['mint_owner']);
    expect(checkMint(acct(Uint8Array.from(base(9)), TOKEN_PROGRAM), { tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] })).toEqual(['mint_decimals']);
    expect(checkMint(acct(Uint8Array.from(base(6, 2)), TOKEN_PROGRAM), { tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] })).toEqual(['mint_coption']);
    const u = base(); u[45] = 0;
    expect(checkMint(acct(Uint8Array.from(u), TOKEN_PROGRAM), { tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: [] })).toEqual(['mint_uninitialized']);
  });
  it('R4a: a short zero remainder (Token-2022 padding) is accepted; a short non-zero remainder is not', () => {
    // Extensions whose total would be 355 bytes (the multisig size) are followed by a two-byte zero marker: 357 bytes
    const meta355 = [...new Array(64).fill(1), ...str('Test'), ...str('TST'), ...str('https://example.test/t123.json'), ...le32(0)];
    const exts = [tlv(EXT_METADATA_POINTER, new Array(64).fill(2)), tlv(EXT_TOKEN_METADATA, meta355)];
    expect(t22(exts).length).toBe(355);
    expect(checkMint(acct(t22(exts)), A22)).toEqual(['mint_length']);
    expect(t22(exts, [0, 0]).length).toBe(357);
    expect(checkMint(acct(t22(exts, [0, 0])), A22)).toEqual([]);
    expect(checkMint(acct(t22(exts, [0, 1])), A22)).toEqual(['mint_tlv']);
    expect(checkMint(acct(t22(exts, [0, 0, 0])), A22)).toEqual([]);
  });
  it('refuses a missing, extra or unknown extension and a truncated or oversized TLV', () => {
    expect(checkMint(acct(t22([tlv(EXT_METADATA_POINTER, new Array(64).fill(2))])), A22)).toEqual(['mint_extensions']);
    expect(checkMint(acct(t22([tlv(EXT_METADATA_POINTER, new Array(64).fill(2)), tlv(EXT_TOKEN_METADATA, metaValue()), tlv(1, new Array(108).fill(0))])), A22)).toEqual(['mint_extensions']);
    expect(checkMint(acct(t22([tlv(EXT_METADATA_POINTER, new Array(63).fill(2)), tlv(EXT_TOKEN_METADATA, metaValue())])), A22)).toEqual(['mint_tlv']);
    // tokenMetadata string length 0xffffffff in a short TLV: refused without allocating
    const huge = [...new Array(64).fill(1), 0xff, 0xff, 0xff, 0xff];
    expect(checkMint(acct(t22([tlv(EXT_METADATA_POINTER, new Array(64).fill(2)), tlv(EXT_TOKEN_METADATA, huge)])), A22)).toEqual(['mint_tlv']);
    // additionalMetadata count 0xffffffff
    const many = [...metaValue().slice(0, -4), 0xff, 0xff, 0xff, 0xff];
    expect(checkMint(acct(t22([tlv(EXT_METADATA_POINTER, new Array(64).fill(2)), tlv(EXT_TOKEN_METADATA, many)])), A22)).toEqual(['mint_tlv']);
  });
  it('refuses non-zero padding, wrong account type, the Multisig length, non-zero bytes after an uninitialized entry', () => {
    const p = ok22(); p[100] = 1;
    expect(checkMint(acct(p), A22)).toEqual(['mint_padding']);
    const t = ok22(); t[165] = 2;
    expect(checkMint(acct(t), A22)).toEqual(['mint_account_type']);
    expect(checkMint(acct(new Uint8Array(355)), A22)).toEqual(['mint_length']);
    expect(checkMint(acct(t22([tlv(EXT_METADATA_POINTER, new Array(64).fill(2)), tlv(EXT_TOKEN_METADATA, metaValue())], [0, 0, 0, 0, 7])), A22)).toEqual(['mint_tlv']);
  });
  it('refuses an asset table with an unsupported extension or Token with extensions (configuration error)', () => {
    expect(checkMint(acct(ok22()), { ...A22, extensions: ['transferHook'] })).toEqual(['mint_config']);
    expect(checkMint(acct(Uint8Array.from(base()), TOKEN_PROGRAM), { tokenProgram: TOKEN_PROGRAM, decimals: 6, extensions: ['metadataPointer'] })).toEqual(['mint_config']);
  });
});
