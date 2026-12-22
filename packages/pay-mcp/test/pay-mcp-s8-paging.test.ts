// On-chain check of a released payment beyond the 25 newest transactions: pages of 25 with an exclusive `before` cursor,
// at most 8 pages, whole-page validation, the seller hint with its own time limit, and only completed lookups remembered.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ataOf } from '../src/bond-tx.js';
import { checkAttempt, rpcChainReader, validPage, type AttemptFacts, type ChainReader, type ChainTxView } from '../src/s8-chain.js';
import { parseTx, strictBase64 } from '../src/svm-verify.js';
import { buildTx, mintK, payTo, wallet } from './helpers/s2-fixtures.js';

async function facts(txB64: string, over: Partial<AttemptFacts> = {}): Promise<AttemptFacts> {
  const p = parseTx(strictBase64(txB64)!);
  if ('code' in p) throw new Error('fixture');
  return { msgHash: createHash('sha256').update(p.tx.message).digest('hex'), slot: 1000, wallet: wallet.pk, mint: mintK.pk, amount: '10000', payTo: payTo.pk, sourceAta: await ataOf(wallet.pk, mintK.pk), destAta: await ataOf(payTo.pk, mintK.pk), ...over };
}
const view = (txBase64: string): ChainTxView => ({
  txBase64, err: null,
  pre: [{ accountIndex: 2, mint: mintK.pk, amount: '50000' }, { accountIndex: 3, mint: mintK.pk, amount: '0' }],
  post: [{ accountIndex: 2, mint: mintK.pk, amount: '40000' }, { accountIndex: 3, mint: mintK.pk, amount: '10000' }],
});

/** History of n unrelated signatures newest first (slots n+1000 … 1001), then the payment at `paySlot`, then older ones */
function history(newer: number, paySlot = 1000, older = 0) {
  const list: { signature: string; slot: number }[] = [];
  for (let i = newer; i >= 1; i--) list.push({ signature: `n${i}`, slot: 1000 + i });
  list.push({ signature: 'PAY', slot: paySlot });
  for (let i = 1; i <= older; i++) list.push({ signature: `o${i}`, slot: 999 - i });
  return list;
}
/** A reader that pages a fixed history like getSignaturesForAddress (exclusive `before`) */
function pager(all: { signature: string; slot: number }[], tx: string, o: { hint?: (sig: string, signal?: AbortSignal) => Promise<ChainTxView | null>; page?: (n: number, list: { signature: string; slot: number }[]) => unknown } = {}) {
  const calls: { before?: string; size: number }[] = [];
  const fetched: string[] = [];
  let n = 0;
  const r: ChainReader = {
    async signaturesFor(_a, limit, _s, before) {
      const from = before ? all.findIndex((x) => x.signature === before) + 1 : 0;
      const list = all.slice(from, from + limit);
      calls.push({ ...(before ? { before } : {}), size: list.length });
      return (o.page ? o.page(n++, list) : list) as never;
    },
    async transaction(sig, signal) {
      fetched.push(sig);
      if (o.hint && sig === 'HINT') return o.hint(sig, signal);
      return sig === 'PAY' || sig === 'HINT' ? view(tx) : null;
    },
  };
  return { r, calls, fetched };
}

describe('S8 follow-up: paging the payer token account history', () => {
  it('finds the payment on page 1, 3 and 8; not on page 9', async () => {
    const tx = await buildTx(), f = await facts(tx);
    for (const [newer, want, pages] of [[0, 'chain_success_matched', 1], [60, 'chain_success_matched', 3], [199, 'chain_success_matched', 8], [200, 'unknown', 8]] as const) {
      const p = pager(history(newer), tx);
      expect(await checkAttempt(p.r, f)).toBe(want);
      expect(p.calls.length).toBe(pages);
    }
  });

  it('60 newer transactions: pages 25/25/11 with the exact cursors', async () => {
    const tx = await buildTx(), f = await facts(tx);
    const p = pager(history(60), tx);
    expect(await checkAttempt(p.r, f)).toBe('chain_success_matched');
    expect(p.calls).toEqual([{ size: 25 }, { before: 'n36', size: 25 }, { before: 'n11', size: 11 }]);
  });

  it('stops at a short page and when a page already reaches below the recorded slot', async () => {
    const tx = await buildTx(), f = await facts(tx, { msgHash: 'f'.repeat(64) });
    const short = pager(history(10), tx);
    expect(await checkAttempt(short.r, f)).toBe('unknown');
    expect(short.calls.length).toBe(1);
    const below = pager(history(20, 1000, 40), tx);
    expect(await checkAttempt(below.r, f)).toBe('unknown');
    expect(below.calls.length).toBe(1);
    expect(below.fetched.some((s) => s.startsWith('o'))).toBe(false);
  });

  it('payment exactly at the recorded slot, and equal slots across a page boundary', async () => {
    const tx = await buildTx(), f = await facts(tx);
    const all = [...Array.from({ length: 30 }, (_, i) => ({ signature: `s${i}`, slot: 1000 })), { signature: 'PAY', slot: 1000 }];
    const p = pager(all, tx);
    expect(await checkAttempt(p.r, f)).toBe('chain_success_matched');
    expect(p.calls.map((c) => c.size)).toEqual([25, 6]);
  });

  it('a malformed page is not used: oversized, bad entry, empty signature, negative slot, repeat, cursor repeat, order break', async () => {
    const tx = await buildTx(), f = await facts(tx);
    const bad: ((n: number, l: { signature: string; slot: number }[]) => unknown)[] = [
      (_n, l) => [...l, { signature: 'x', slot: 1 }],
      (_n, l) => [...l.slice(0, 3), { signature: 7, slot: 1 }],
      (_n, l) => [{ signature: '', slot: 1001 }, ...l.slice(1)],
      (_n, l) => [{ signature: 'neg', slot: -1 }, ...l.slice(1)],
      (_n, l) => [l[0], l[0], ...l.slice(2)],
      (n, l) => (n === 1 ? [{ signature: 'n36', slot: 1036 }, ...l.slice(1)] : l),
      (n, l) => (n === 1 ? [{ signature: 'up', slot: 99_999 }, ...l.slice(1)] : l),
      (_n, l) => [l[1], l[0], ...l.slice(2)],
      () => ({ not: 'a list' }),
    ];
    for (const page of bad) {
      const p = pager(history(60), tx, { page });
      expect(await checkAttempt(p.r, f)).toBe('unknown');
      expect(p.fetched).not.toContain('PAY');
    }
  });

  it('validPage keeps state across pages only when the page is accepted', () => {
    const seen = new Set<string>();
    expect(validPage([{ signature: 'a', slot: 5 }, { signature: 'b', slot: 5 }], 25, seen, undefined, Number.MAX_SAFE_INTEGER)).toBe(true);
    expect([...seen]).toEqual(['a', 'b']);
    expect(validPage([{ signature: 'c', slot: 6 }], 25, seen, 'b', 5)).toBe(false);
    expect(seen.has('c')).toBe(false);
  });

  it('the seller hint: a judged hint returns early; a hint that times out or fails does not stop the history search and is fetched again there', async () => {
    const tx = await buildTx(), f = await facts(tx);
    const early = pager(history(60), tx);
    expect(await checkAttempt(early.r, f, 'HINT')).toBe('chain_success_matched');
    expect(early.calls.length).toBe(0);
    // the hint never answers: aborted after hintMs, then found in the history under the same signature
    const all = history(5).map((x) => (x.signature === 'PAY' ? { ...x, signature: 'HINT' } : x));
    let hintCalls = 0;
    const stall = pager(all, tx, { hint: (_s, signal) => { hintCalls++; return hintCalls === 1 ? new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))) : Promise.resolve(view(tx)); } });
    expect(await checkAttempt(stall.r, f, 'HINT', 25, undefined, { hintMs: 20 })).toBe('chain_success_matched');
    expect(hintCalls).toBe(2);
    // a hint that is in the history and was read completely is not fetched twice
    const dup = pager(history(5), tx);
    expect(await checkAttempt(dup.r, await facts(tx, { msgHash: 'f'.repeat(64) }), 'PAY')).toBe('unknown');
    expect(dup.fetched.filter((s) => s === 'PAY').length).toBe(1);
  });

  it('abort mid-paging ends with unknown and nothing more is asked', async () => {
    const tx = await buildTx(), f = await facts(tx);
    const ac = new AbortController();
    const p = pager(history(100), tx, { page: (n, l) => { if (n === 1) ac.abort(); return l; } });
    expect(await checkAttempt(p.r, f, undefined, 25, ac.signal)).toBe('unknown');
    expect(p.calls.length).toBe(2);
    expect(p.fetched).not.toContain('PAY');
  });

  it('an answer that arrives after the time limit is not used; a failed history lookup ends the search as unknown', async () => {
    const tx = await buildTx(), f = await facts(tx);
    // the payment's transaction answers only after the signal was aborted
    const ac = new AbortController();
    const late: ChainReader = {
      async signaturesFor(_a, limit) { return history(3).slice(0, limit); },
      async transaction(sig) { if (sig !== 'PAY') return null; ac.abort(); return view(tx); },
    };
    expect(await checkAttempt(late, f, undefined, 25, ac.signal)).toBe('unknown');
    // a late hint answer is not used either, and the hint is fetched again in the history
    let hintCalls = 0;
    const all = history(2).map((x) => (x.signature === 'PAY' ? { ...x, signature: 'HINT' } : x));
    const lateHint = pager(all, tx, { hint: (_s, signal) => { hintCalls++; return hintCalls === 1 ? new Promise((res) => signal?.addEventListener('abort', () => res(view(tx)))) : Promise.resolve(view(tx)); } });
    expect(await checkAttempt(lateHint.r, f, 'HINT', 25, undefined, { hintMs: 20 })).toBe('chain_success_matched');
    expect(hintCalls).toBe(2);
    // a history lookup that fails: unknown, and nothing after it is asked
    const fetched: string[] = [];
    const failing: ChainReader = {
      async signaturesFor(_a, limit) { return history(5).slice(0, limit); },
      async transaction(sig) { fetched.push(sig); if (sig === 'n3') throw new Error('rate limited'); return sig === 'PAY' ? view(tx) : null; },
    };
    expect(await checkAttempt(failing, f)).toBe('unknown');
    expect(fetched).toEqual(['n5', 'n4', 'n3']);
  });

  it('the RPC reader refuses a page with any malformed entry instead of dropping it, and passes the cursor', async () => {
    const seen: unknown[] = [];
    const rpc = async (_m: string, params: unknown[]) => { seen.push(params[1]); return [{ signature: 'a', slot: 1 }, { signature: 'b' }]; };
    await expect(rpcChainReader(rpc).signaturesFor('ADDR', 25, undefined, 'CUR')).rejects.toThrow('rpc_shape');
    expect(seen[0]).toEqual({ limit: 25, commitment: 'finalized', before: 'CUR' });
  });
});
