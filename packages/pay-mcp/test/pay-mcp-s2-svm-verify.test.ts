// S2 signing boundary: verifyExactSvmTx accepts only the exact 4-instruction payment the user approved (test keys only).
import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519';
import { getAddressDecoder, getAddressEncoder, type Address } from '@solana/kit';
import { ataOf, TOKEN_PROGRAM } from '../src/bond-tx.js';
import { COMPUTE_BUDGET_PROGRAM, MEMO_V2_PROGRAM, TOKEN_2022_PROGRAM, parseTx, strictEd25519Verify, verifyExactSvmTx, type ApprovedSvm, type AssetEntry } from '../src/svm-verify.js';

const dec = getAddressDecoder(), encA = getAddressEncoder();
const key = (seed: number) => { const sk = new Uint8Array(32).fill(seed); return { sk, pk: toB58(ed25519.getPublicKey(sk)) }; };
const toB58 = (b: Uint8Array) => dec.decode(b) as string;
const bytes = (a: string) => Uint8Array.from(encA.encode(a as Address));
const cu16 = (v: number) => { const o: number[] = []; do { let x = v & 0x7f; v >>= 7; if (v) x |= 0x80; o.push(x); } while (v); return o; };
const le = (v: bigint, n: number) => Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));

const wallet = key(7), feePayer = key(8), payTo = key(9), mintK = key(10);
const BH = new Uint8Array(32).fill(5);

interface Build { version?: 'legacy' | 'v0'; amount?: bigint; decimals?: number; memo?: Uint8Array; cuLimit?: number; cuPrice?: bigint; tokenProgram?: string; extraIx?: boolean; dstOwner?: string; feePayerSig?: Uint8Array; trailing?: boolean; signWith?: Uint8Array }
async function build(o: Build = {}) {
  const tp = o.tokenProgram ?? TOKEN_PROGRAM;
  const src = await ataOf(wallet.pk, mintK.pk, tp), dst = await ataOf(o.dstOwner ?? payTo.pk, mintK.pk, tp);
  const keys = [feePayer.pk, wallet.pk, src, dst, mintK.pk, COMPUTE_BUDGET_PROGRAM, tp, MEMO_V2_PROGRAM];
  const ixs: number[][] = [
    [5, ...cu16(0), ...cu16(5), 0x02, ...le(BigInt(o.cuLimit ?? 20000), 4)],
    [5, ...cu16(0), ...cu16(9), 0x03, ...le(o.cuPrice ?? 1n, 8)],
    [6, ...cu16(4), 2, 4, 3, 1, ...cu16(10), 0x0c, ...le(o.amount ?? 10000n, 8), o.decimals ?? 6],
    [7, ...cu16(0), ...cu16((o.memo ?? new TextEncoder().encode('0123456789abcdef0123456789abcdef')).length), ...(o.memo ?? new TextEncoder().encode('0123456789abcdef0123456789abcdef'))],
  ];
  if (o.extraIx) ixs.push([7, ...cu16(0), ...cu16(1), 0x41]);
  const v0 = (o.version ?? 'v0') === 'v0';
  const msg = Uint8Array.from([...(v0 ? [0x80] : []), 2, 1, 4, ...cu16(8), ...keys.flatMap((k) => [...bytes(k)]), ...BH, ...cu16(ixs.length), ...ixs.flat(), ...(v0 ? [0] : [])]);
  const sig = ed25519.sign(msg, o.signWith ?? wallet.sk);
  const tx = Uint8Array.from([...cu16(2), ...(o.feePayerSig ?? new Uint8Array(64)), ...sig, ...msg, ...(o.trailing ? [0] : [])]);
  return Buffer.from(tx).toString('base64');
}
const approved: ApprovedSvm = { network: 'solana:test', asset: mintK.pk, amount: '10000', payTo: payTo.pk, feePayer: feePayer.pk };
const asset: AssetEntry = { network: 'solana:test', mint: mintK.pk, tokenProgram: TOKEN_PROGRAM, decimals: 6 };
const ctx = { wallet: wallet.pk, allowedVersions: ['legacy', 'v0'] as const };

describe('S2 verifyExactSvmTx', () => {
  it('accepts the approved payment, legacy and v0', async () => {
    for (const version of ['legacy', 'v0'] as const) expect(await verifyExactSvmTx(await build({ version }), approved, asset, ctx)).toEqual({ ok: true, reasons: [] });
  });
  it('accepts Token-2022 when the asset table says so', async () => {
    const a2 = { ...asset, tokenProgram: TOKEN_2022_PROGRAM };
    expect((await verifyExactSvmTx(await build({ tokenProgram: TOKEN_2022_PROGRAM }), approved, a2, ctx)).ok).toBe(true);
  });
  it('refuses amount ±1, wrong decimals, wrong destination owner', async () => {
    expect((await verifyExactSvmTx(await build({ amount: 10001n }), approved, asset, ctx)).reasons).toEqual(['transfer_amount']);
    expect((await verifyExactSvmTx(await build({ amount: 9999n }), approved, asset, ctx)).reasons).toEqual(['transfer_amount']);
    expect((await verifyExactSvmTx(await build({ decimals: 9 }), approved, asset, ctx)).reasons).toEqual(['transfer_decimals']);
    expect((await verifyExactSvmTx(await build({ dstOwner: key(11).pk }), approved, asset, ctx)).ok).toBe(false);
  });
  it('refuses compute budget changes, extra instruction, memo change, trailing bytes, fee payer slot', async () => {
    expect((await verifyExactSvmTx(await build({ cuLimit: 20001 }), approved, asset, ctx)).reasons).toEqual(['compute_unit_limit']);
    expect((await verifyExactSvmTx(await build({ cuPrice: 2n }), approved, asset, ctx)).reasons).toEqual(['compute_unit_price']);
    expect((await verifyExactSvmTx(await build({ extraIx: true }), approved, asset, ctx)).reasons).toEqual(['instruction_count']);
    expect((await verifyExactSvmTx(await build({ memo: new TextEncoder().encode('0123456789ABCDEF0123456789abcdef') }), approved, asset, ctx)).reasons).toEqual(['memo']);
    expect((await verifyExactSvmTx(await build({ trailing: true }), approved, asset, ctx)).reasons).toEqual(['tx_trailing_bytes']);
    expect((await verifyExactSvmTx(await build({ feePayerSig: new Uint8Array(64).fill(1) }), approved, asset, ctx)).reasons).toEqual(['fee_payer_signature_slot']);
  });
  it('refuses a signature from another key and non-canonical base64', async () => {
    expect((await verifyExactSvmTx(await build({ signWith: key(12).sk }), approved, asset, ctx)).reasons).toEqual(['wallet_signature']);
    const ok = await build();
    expect((await verifyExactSvmTx(ok.replace(/=*$/, ''), approved, asset, ctx)).reasons).toEqual(['tx_base64']);
  });
  it('seller memo must match exactly; blockhash must match when the seller set one', async () => {
    const memo = 'order-42';
    expect((await verifyExactSvmTx(await build({ memo: new TextEncoder().encode(memo) }), { ...approved, memo }, asset, ctx)).ok).toBe(true);
    expect((await verifyExactSvmTx(await build(), { ...approved, recentBlockhash: toB58(new Uint8Array(32).fill(6)) }, asset, ctx)).reasons).toEqual(['recent_blockhash']);
    expect((await verifyExactSvmTx(await build(), { ...approved, recentBlockhash: toB58(BH) }, asset, ctx)).ok).toBe(true);
  });
  it('R4a: the asset entry must match the requirement; the amount must be canonical; oversized input is refused', async () => {
    const tx = await build();
    expect((await verifyExactSvmTx(tx, approved, { ...asset, mint: key(12).pk }, ctx)).reasons).toEqual(['asset_entry']);
    expect((await verifyExactSvmTx(tx, approved, { ...asset, network: 'solana:other' }, ctx)).reasons).toEqual(['asset_entry']);
    for (const amount of ['0', '-1', 'abc', '0x10', ' 10000', '010000', '', '18446744073709551616'])
      expect((await verifyExactSvmTx(tx, { ...approved, amount }, asset, ctx)).reasons).toEqual(['approved_amount']);
    expect((await verifyExactSvmTx(tx, { ...approved, amount: 12 as unknown as string }, asset, ctx)).reasons).toEqual(['approved_amount']);
    expect((await verifyExactSvmTx('A'.repeat(1648), approved, asset, ctx)).reasons).toEqual(['tx_size']);
    expect((await verifyExactSvmTx(Buffer.alloc(1233).toString('base64'), approved, asset, ctx)).reasons).toEqual(['tx_size']);
  });
  it('refuses a version the trusted context does not allow', async () => {
    expect((await verifyExactSvmTx(await build({ version: 'legacy' }), approved, asset, { ...ctx, allowedVersions: ['v0'] })).reasons).toEqual(['tx_version']);
  });
  it('strict Ed25519: S ≥ L and a small-order R are refused', () => {
    const msg = new Uint8Array([1, 2, 3]); const sig = ed25519.sign(msg, wallet.sk); const pub = bytes(wallet.pk);
    expect(strictEd25519Verify(sig, msg, pub)).toBe(true);
    const L = ed25519.CURVE.n; let S = 0n; for (let i = 63; i >= 32; i--) S = (S << 8n) | BigInt(sig[i]);
    const big = S + L; const bad = Uint8Array.from(sig); for (let i = 0; i < 32; i++) bad[32 + i] = Number((big >> BigInt(8 * i)) & 0xffn);
    expect(strictEd25519Verify(bad, msg, pub)).toBe(false);
    const small = Uint8Array.from(sig); small.set(new Uint8Array(32), 0); small[0] = 1; // R = identity encoding
    expect(strictEd25519Verify(small, msg, pub)).toBe(false);
  });
  it('parser refuses lookup tables and non-canonical compact-u16', async () => {
    const raw = Buffer.from(await build(), 'base64'); raw[raw.length - 1] = 1;
    expect('code' in parseTx(Uint8Array.from(raw)) && (parseTx(Uint8Array.from(raw)) as { code: string }).code).toBe('tx_lookup_tables');
    const nc = Uint8Array.from([0x82, 0x00, ...Buffer.from(await build(), 'base64').subarray(1)]);
    expect((parseTx(nc) as { code: string }).code).toBe('tx_not_canonical');
  });
});
