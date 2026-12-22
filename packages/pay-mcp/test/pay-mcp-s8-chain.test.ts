// S8 §2-4 / §4: on-chain check of a released attempt by message hash (test keys, fake reader).
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ataOf } from '../src/bond-tx.js';
import { checkAttempt, judgeCandidate, type AttemptFacts, type ChainReader, type ChainTxView } from '../src/s8-chain.js';
import { parseTx, strictBase64 } from '../src/svm-verify.js';
import { buildTx, mintK, payTo, testKey, wallet } from './helpers/s2-fixtures.js';

async function facts(txB64: string, over: Partial<AttemptFacts> = {}): Promise<AttemptFacts> {
  const p = parseTx(strictBase64(txB64)!);
  if ('code' in p) throw new Error('fixture');
  return { msgHash: createHash('sha256').update(p.tx.message).digest('hex'), slot: 100, wallet: wallet.pk, mint: mintK.pk, amount: '10000', payTo: payTo.pk, sourceAta: await ataOf(wallet.pk, mintK.pk), destAta: await ataOf(payTo.pk, mintK.pk), ...over };
}
// keys order in the fixture: [feePayer, wallet, src(2), dst(3), mint, ...]
const view = (txBase64: string, o: { err?: unknown; out?: bigint; into?: bigint } = {}): ChainTxView => ({
  txBase64, err: o.err ?? null,
  pre: [{ accountIndex: 2, mint: mintK.pk, amount: '50000' }, { accountIndex: 3, mint: mintK.pk, amount: '0' }],
  post: [{ accountIndex: 2, mint: mintK.pk, amount: String(50000n + (o.out ?? -10000n)) }, { accountIndex: 3, mint: mintK.pk, amount: String(o.into ?? 10000n) }],
});

describe('S8 judgeCandidate', () => {
  it('same message, valid wallet signature, no error, exact movement → chain_success_matched', async () => {
    const tx = await buildTx();
    expect(judgeCandidate(view(tx), await facts(tx))).toBe('chain_success_matched');
  });
  it('another message → not this attempt (null)', async () => {
    const tx = await buildTx(), other = await buildTx({ amount: 10001n });
    expect(judgeCandidate(view(other), await facts(tx))).toBeNull();
  });
  it('same message, execution error → chain_failed (no new payment right by itself)', async () => {
    const tx = await buildTx();
    expect(judgeCandidate(view(tx, { err: { InstructionError: [2, 'Custom'] } }), await facts(tx))).toBe('chain_failed');
  });
  it('same message, movement differs from the approval → anomaly', async () => {
    const tx = await buildTx();
    expect(judgeCandidate(view(tx, { out: -20000n, into: 20000n }), await facts(tx))).toBe('anomaly');
  });
  it('same message without this wallet’s valid signature → anomaly', async () => {
    const tx = await buildTx({ signWith: testKey(33).sk });
    expect(judgeCandidate(view(tx), await facts(tx))).toBe('anomaly');
  });
  it('token balances missing from the meta → unknown (never read as zero, never paid)', async () => {
    const tx = await buildTx();
    expect(judgeCandidate({ txBase64: tx, err: null, pre: [], post: [] }, await facts(tx))).toBe('unknown');
  });
  it('malformed execution error → unknown; a real error shape → chain_failed', async () => {
    const tx = await buildTx();
    expect(judgeCandidate({ ...view(tx), err: 42 }, await facts(tx))).toBe('unknown');
    expect(judgeCandidate({ ...view(tx), err: { a: 1, b: 2 } }, await facts(tx))).toBe('unknown');
    expect(judgeCandidate({ ...view(tx), err: 'NotAVariant' }, await facts(tx))).toBe('unknown');
    expect(judgeCandidate({ ...view(tx), err: { InstructionError: [0, { Custom: -1 }] } }, await facts(tx))).toBe('unknown');
    expect(judgeCandidate({ ...view(tx), err: { InstructionError: [300, 'InvalidArgument'] } }, await facts(tx))).toBe('unknown');
    expect(judgeCandidate({ ...view(tx), err: { InstructionError: [0, { Custom: 1 }] } }, await facts(tx))).toBe('chain_failed');
    expect(judgeCandidate({ ...view(tx), err: 'BlockhashNotFound' }, await facts(tx))).toBe('chain_failed');
    expect(judgeCandidate({ ...view(tx), err: { InsufficientFundsForRent: { account_index: 2 } } }, await facts(tx))).toBe('chain_failed');
  });
  it('execution status missing → unknown (never paid or failed)', async () => {
    const tx = await buildTx();
    expect(judgeCandidate({ ...view(tx), err: undefined }, await facts(tx))).toBe('unknown');
  });
  it('a malformed balance in the meta → unknown', async () => {
    const tx = await buildTx();
    expect(judgeCandidate({ ...view(tx), post: [{ accountIndex: 2, mint: mintK.pk, amount: 'x' }, { accountIndex: 3, mint: mintK.pk, amount: '10000' }] }, await facts(tx))).toBe('unknown');
  });
});

function reader(map: Record<string, ChainTxView | null | 'throw'>, sigs: { signature: string; slot: number }[] | 'throw'): ChainReader & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async signaturesFor() { if (sigs === 'throw') throw new Error('rpc'); return sigs; },
    async transaction(s) { asked.push(s); const v = map[s]; if (v === 'throw') throw new Error('rpc'); return v ?? null; },
  };
}

describe('S8 checkAttempt', () => {
  it('finds the transaction in the payer’s token account history', async () => {
    const tx = await buildTx(), other = await buildTx({ amount: 5n });
    const r = reader({ a: view(other), b: view(tx) }, [{ signature: 'a', slot: 150 }, { signature: 'b', slot: 120 }]);
    expect(await checkAttempt(r, await facts(tx))).toBe('chain_success_matched');
  });
  it('the seller-reported id is only a hint: it must match the message too', async () => {
    const tx = await buildTx(), other = await buildTx({ amount: 5n });
    const r = reader({ seller: view(other) }, []);
    expect(await checkAttempt(r, await facts(tx), 'seller')).toBe('unknown');
    const r2 = reader({ seller: view(tx) }, []);
    expect(await checkAttempt(r2, await facts(tx), 'seller')).toBe('chain_success_matched');
  });
  it('candidates older than the recorded slot are skipped', async () => {
    const tx = await buildTx();
    const r = reader({ old: view(tx) }, [{ signature: 'old', slot: 99 }]);
    expect(await checkAttempt(r, await facts(tx))).toBe('unknown');
    expect(r.asked).toEqual([]);
  });
  it('not found, or history unreadable → unknown (absence is never proof)', async () => {
    const tx = await buildTx();
    expect(await checkAttempt(reader({}, []), await facts(tx))).toBe('unknown');
    expect(await checkAttempt(reader({}, 'throw'), await facts(tx))).toBe('unknown');
    expect(await checkAttempt(reader({ x: 'throw' }, [{ signature: 'x', slot: 200 }]), await facts(tx))).toBe('unknown');
  });
});
