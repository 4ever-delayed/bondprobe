// S2 test fixtures: deterministic test keys and a builder for the 4-instruction exact SVM payment (no real addresses).
import { ed25519 } from '@noble/curves/ed25519';
import { getAddressDecoder, getAddressEncoder, type Address } from '@solana/kit';
import { ataOf, TOKEN_PROGRAM } from '../../src/bond-tx.js';
import { COMPUTE_BUDGET_PROGRAM, MEMO_V2_PROGRAM } from '../../src/svm-verify.js';

const dec = getAddressDecoder(), enc = getAddressEncoder();
export const toB58 = (b: Uint8Array) => dec.decode(b) as string;
export const addrBytes = (a: string) => Uint8Array.from(enc.encode(a as Address));
export const testKey = (seed: number) => { const sk = new Uint8Array(32).fill(seed); return { sk, pk: toB58(ed25519.getPublicKey(sk)) }; };
const cu16 = (v: number) => { const o: number[] = []; do { let x = v & 0x7f; v >>= 7; if (v) x |= 0x80; o.push(x); } while (v); return o; };
const le = (v: bigint, n: number) => Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));

export const wallet = testKey(7), feePayer = testKey(8), payTo = testKey(9), mintK = testKey(10);
export const BH = new Uint8Array(32).fill(5);
export const DEFAULT_MEMO = new TextEncoder().encode('0123456789abcdef0123456789abcdef');

export interface Build { version?: 'legacy' | 'v0'; amount?: bigint; decimals?: number; memo?: Uint8Array; cuLimit?: number; cuPrice?: bigint; tokenProgram?: string; extraIx?: boolean; dstOwner?: string; feePayerSig?: Uint8Array; trailing?: boolean; signWith?: Uint8Array; mint?: string; memoProgram?: string; transferAccounts?: number[] }
export async function buildTx(o: Build = {}): Promise<string> {
  const tp = o.tokenProgram ?? TOKEN_PROGRAM, mint = o.mint ?? mintK.pk;
  const src = await ataOf(wallet.pk, mint, tp), dst = await ataOf(o.dstOwner ?? payTo.pk, mint, tp);
  const keys = [feePayer.pk, wallet.pk, src, dst, mint, COMPUTE_BUDGET_PROGRAM, tp, o.memoProgram ?? MEMO_V2_PROGRAM];
  const memo = o.memo ?? DEFAULT_MEMO;
  const ixs: number[][] = [
    [5, ...cu16(0), ...cu16(5), 0x02, ...le(BigInt(o.cuLimit ?? 20000), 4)],
    [5, ...cu16(0), ...cu16(9), 0x03, ...le(o.cuPrice ?? 1n, 8)],
    [6, ...cu16((o.transferAccounts ?? [2, 4, 3, 1]).length), ...(o.transferAccounts ?? [2, 4, 3, 1]), ...cu16(10), 0x0c, ...le(o.amount ?? 10000n, 8), o.decimals ?? 6],
    [7, ...cu16(0), ...cu16(memo.length), ...memo],
  ];
  if (o.extraIx) ixs.push([7, ...cu16(0), ...cu16(1), 0x41]);
  const v0 = (o.version ?? 'v0') === 'v0';
  const msg = Uint8Array.from([...(v0 ? [0x80] : []), 2, 1, 4, ...cu16(8), ...keys.flatMap((k) => [...addrBytes(k)]), ...BH, ...cu16(ixs.length), ...ixs.flat(), ...(v0 ? [0] : [])]);
  const sig = ed25519.sign(msg, o.signWith ?? wallet.sk);
  return Buffer.from(Uint8Array.from([...cu16(2), ...(o.feePayerSig ?? new Uint8Array(64)), ...sig, ...msg, ...(o.trailing ? [0] : [])])).toString('base64');
}

/** 82-byte initialized Token mint with the given decimals and no authorities. */
export function tokenMintBytes(decimals = 6): Uint8Array { const b = new Uint8Array(82); b[44] = decimals; b[45] = 1; return b; }
