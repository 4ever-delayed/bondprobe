// S8 §1–§3, §5: intents, attempts, exclusive transitions, unresolved blocking, budget counting, replay.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openJournal, type Journal, type JournalPaths } from '../src/s8-journal.js';
import { PaymentState, S8Refused, type Approval } from '../src/s8-state.js';

const dirs: string[] = [];
const open: Journal[] = [];
afterEach(() => { while (open.length) open.pop()!.close(); while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function paths(): JournalPaths {
  const root = mkdtempSync(join(tmpdir(), 's8s-'));
  dirs.push(root);
  return { dir: join(root, 'j'), configPath: join(root, 'c', 'store.json'), keyPath: join(root, 'c', 'store.key') };
}
let clock = Date.parse('2026-12-22T01:00:00Z');
const now = () => new Date(clock);
function state(p = paths(), o = {}) { const j = openJournal(p, now); open.push(j); return { p, j, s: new PaymentState(j, { now, ...o }) }; }
function reopen(p: JournalPaths, j: Journal, o = {}) { j.close(); open.splice(open.indexOf(j), 1); return state(p, o); }
const ok = () => [] as string[];
const code = (f: () => unknown) => { try { f(); return 'ok'; } catch (e) { return e instanceof S8Refused ? e.code : `other:${(e as Error).message}`; } };
const hex = (c: string) => c.repeat(64);
const appr = (s: PaymentState, over: Partial<Approval> = {}, res = 'GET https://seller.example/a'): Approval => ({ wallet: 'W1', network: 'solana:mainnet', asset: 'USDC', amount: '1000', payTo: 'P1', resource: (s as unknown as { j: Journal }).j.keyed('resource', res), ext: '', ...over });
const msg = (c: string) => ({ msgHash: hex(c), blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 100, slot: 50 });

function payToRelease(s: PaymentState, a: Approval, rid?: string, m = 'a') {
  const r = s.reserve(a, rid, ok);
  const t = s.beginSigning(r.intent.intentId, msg(m), ok);
  s.recordSigned(t.attemptId, t.gen, hex('f'));
  s.release(t.attemptId, t.gen, ok);
  return { r, t };
}

describe('S8 ① reserve: request id and approval', () => {
  it('generates a request id when none is given and stores only its keyed hash', () => {
    const { s, j } = state();
    const r = s.reserve(appr(s), undefined, ok);
    expect(r.requestId).toMatch(/^req_/);
    expect(JSON.stringify(j.records)).not.toContain(r.requestId!);
    expect(s.intentForRequest(r.requestId!)?.intentId).toBe(r.intent.intentId);
  });
  it('refuses malformed request ids', () => {
    const { s } = state();
    for (const bad of ['', ' x', 'a b', 'x'.repeat(65), 'é', 'a\nb', '-lead']) expect(code(() => s.reserve(appr(s), bad, ok))).toBe('request_id_invalid');
  });
  it('same request id with a different approval → request_conflict (nothing overwritten)', () => {
    const { s } = state();
    s.reserve(appr(s), 'r1', ok);
    for (const o of [{ amount: '1001' }, { payTo: 'P2' }, { wallet: 'W2' }, { asset: 'X' }, { network: 'solana:devnet' }, { ext: 'e' }]) expect(code(() => s.reserve(appr(s, o), 'r1', ok))).toBe('request_conflict');
  });
  it('same request id while released → request_unresolved; after paid → existing result, no new intent', () => {
    const { s } = state();
    const { r, t } = payToRelease(s, appr(s), 'r1');
    expect(code(() => s.reserve(appr(s), 'r1', ok))).toBe('request_unresolved');
    s.markResult(t.attemptId, 'chain_success_matched');
    const again = s.reserve(appr(s), 'r1', ok);
    expect(again.existing).toBe(true);
    expect(again.intent.intentId).toBe(r.intent.intentId);
    expect(again.intent.status).toBe('paid');
  });
  it('policy refusal records nothing', () => {
    const { s, j } = state();
    const n = j.records.length;
    expect(code(() => s.reserve(appr(s), 'r1', () => ['daily_limit']))).toBe('policy');
    expect(j.records.length).toBe(n);
  });
});

describe('S8 §3 blocking while unresolved', () => {
  it('same wallet, network and resource unresolved → resource_unresolved; other resource is fine', () => {
    const { s } = state();
    payToRelease(s, appr(s), undefined);
    expect(code(() => s.reserve(appr(s), undefined, ok))).toBe('resource_unresolved');
    expect(code(() => s.reserve(appr(s, {}, 'GET https://seller.example/b'), undefined, ok))).toBe('ok');
  });
  it('paid resource blocked within the window, allowed after it', () => {
    const { s } = state(undefined, { repurchaseWindowMs: 60_000 });
    const { t } = payToRelease(s, appr(s));
    s.markResult(t.attemptId, 'chain_success_matched');
    expect(code(() => s.reserve(appr(s), undefined, ok))).toBe('resource_recently_paid');
    clock += 61_000;
    expect(code(() => s.reserve(appr(s), undefined, ok))).toBe('ok');
  });
  it('too many unresolved intents for a wallet → wallet_paused', () => {
    const { s } = state(undefined, { maxUnresolvedPerWallet: 2 });
    payToRelease(s, appr(s, {}, 'r/1'), undefined, 'a');
    payToRelease(s, appr(s, {}, 'r/2'), undefined, 'b');
    expect(code(() => s.reserve(appr(s, {}, 'r/3'), undefined, ok))).toBe('wallet_paused');
    expect(code(() => s.reserve(appr(s, { wallet: 'W2' }, 'r/3'), undefined, ok))).toBe('ok');
  });
  it('chain_failed and unknown keep the intent unresolved and give no new signing right', () => {
    const { s } = state();
    const { r, t } = payToRelease(s, appr(s), 'r1');
    s.markResult(t.attemptId, 'chain_failed');
    expect(s.intent(r.intent.intentId)!.status).toBe('pending');
    expect(code(() => s.beginSigning(r.intent.intentId, msg('b'), ok))).toBe('bad_state');
    expect(code(() => s.closeUnpaid(r.intent.intentId))).toBe('bad_state');
  });
});

describe('S8 ②–④ ordering and exclusivity', () => {
  it('one message is attributed to at most one attempt', () => {
    const { s } = state();
    const r1 = s.reserve(appr(s, {}, 'x/1'), undefined, ok);
    const r2 = s.reserve(appr(s, {}, 'x/2'), undefined, ok);
    s.beginSigning(r1.intent.intentId, msg('a'), ok);
    expect(code(() => s.beginSigning(r2.intent.intentId, msg('a'), ok))).toBe('message_already_attributed');
  });
  it('steps out of order are refused; release before signed is refused', () => {
    const { s } = state();
    const r = s.reserve(appr(s), undefined, ok);
    const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
    expect(code(() => s.release(t.attemptId, t.gen, ok))).toBe('bad_state');
    expect(code(() => s.beginSigning(r.intent.intentId, msg('b'), ok))).toBe('bad_state');
  });
  it('a worker whose attempt was ended cannot record ③ or ④', () => {
    const { s } = state();
    const r = s.reserve(appr(s), undefined, ok);
    const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
    s.endBeforeRelease(t.attemptId, t.gen);
    expect(code(() => s.recordSigned(t.attemptId, t.gen, hex('f')))).toBe('stale_worker');
    // a new attempt (new message) is allowed after an attempt that never left the wrapper
    const t2 = s.beginSigning(r.intent.intentId, msg('b'), ok);
    s.recordSigned(t2.attemptId, t2.gen, hex('f'));
    expect(code(() => s.release(t.attemptId, t.gen, ok))).toBe('stale_worker');
  });
  it('policy re-checked at ② and ④: refusal stops there and records nothing', () => {
    const { s, j } = state();
    const r = s.reserve(appr(s), undefined, ok);
    let n = j.records.length;
    expect(code(() => s.beginSigning(r.intent.intentId, msg('a'), () => ['paused']))).toBe('policy');
    expect(j.records.length).toBe(n);
    const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
    s.recordSigned(t.attemptId, t.gen, hex('f'));
    n = j.records.length;
    expect(code(() => s.release(t.attemptId, t.gen, () => ['limit']))).toBe('policy');
    expect(j.records.length).toBe(n);
    expect(s.intent(r.intent.intentId)!.status).toBe('open');
  });
  it('release moves the checkpoint (a journal cut back behind it no longer opens)', () => {
    const { s, p, j } = state();
    payToRelease(s, appr(s));
    expect(j.records[j.records.length - 1]!.body).toMatchObject({ type: 'released' });
    j.close(); open.splice(open.indexOf(j), 1);
    const f = join(p.dir, 'journal.jsonl');
    const lines = readFileSync(f, 'utf8').split('\n');
    writeFileSync(f, lines.slice(0, -2).join('\n') + '\n');
    expect(() => openJournal(p, now)).toThrow(/journal_behind/);
  });
  it('closeUnpaid only when no attempt can have left the wrapper', () => {
    const { s } = state();
    const r = s.reserve(appr(s, {}, 'c/1'), undefined, ok);
    s.closeUnpaid(r.intent.intentId);
    expect(s.intent(r.intent.intentId)!.status).toBe('closed_unpaid');
    const { r: r2 } = payToRelease(s, appr(s, {}, 'c/2'));
    expect(code(() => s.closeUnpaid(r2.intent.intentId))).toBe('bad_state');
  });
  it('paid is final: no new result, no new attempt', () => {
    const { s } = state();
    const { r, t } = payToRelease(s, appr(s));
    s.markResult(t.attemptId, 'chain_success_matched');
    expect(code(() => s.markResult(t.attemptId, 'chain_failed'))).toBe('bad_state');
    expect(code(() => s.beginSigning(r.intent.intentId, msg('z'), ok))).toBe('bad_state');
  });
});

describe('S8 §3 budget counting', () => {
  it('unresolved counts in every period; paid counts on its day; closed_unpaid does not count', () => {
    const { s } = state();
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const { t } = payToRelease(s, appr(s, { amount: '500' }, 'b/1'), undefined, 'a');
    payToRelease(s, appr(s, { amount: '300' }, 'b/2'), undefined, 'b');
    const r3 = s.reserve(appr(s, { amount: '200' }, 'b/3'), undefined, ok);
    s.closeUnpaid(r3.intent.intentId);
    s.markResult(t.attemptId, 'chain_success_matched');
    expect(s.counted(day(now())).byAsset.get('USDC')).toBe(800n);
    clock += 2 * 86_400_000;
    expect(s.counted(day(now())).byAsset.get('USDC')).toBe(300n);
  });
});

describe('S8 replay', () => {
  it('reopening rebuilds the same state from the journal alone', () => {
    const { s, p, j } = state();
    const { r, t } = payToRelease(s, appr(s), 'r1');
    s.markResult(t.attemptId, 'unknown');
    const r2 = s.reserve(appr(s, {}, 'q/1'), undefined, ok);
    const { s: s2 } = reopen(p, j);
    expect(s2.intent(r.intent.intentId)).toEqual(s.intent(r.intent.intentId));
    expect(s2.intent(r2.intent.intentId)).toEqual(s.intent(r2.intent.intentId));
    expect(code(() => s2.reserve(appr(s2), 'r1', ok))).toBe('request_unresolved');
    expect(code(() => s2.beginSigning(r2.intent.intentId, msg('a'), ok))).toBe('message_already_attributed');
  });
});

describe('S8 state: snapshots, reentrancy, single owner', () => {
  it('changing the caller approval object after reserve changes nothing (live = replay)', () => {
    const { s, p, j } = state();
    const a = appr(s, { amount: '100' });
    const r = s.reserve(a, undefined, ok);
    a.amount = '1';
    const day = now().toISOString().slice(0, 10);
    expect(s.counted(day).byAsset.get('USDC')).toBe(100n);
    const got = s.intent(r.intent.intentId)!;
    got.approval.amount = '7';
    got.status = 'paid';
    expect(s.intent(r.intent.intentId)!.approval.amount).toBe('100');
    expect(s.intent(r.intent.intentId)!.status).toBe('open');
    const { s: s2 } = reopen(p, j);
    expect(s2.counted(day).byAsset.get('USDC')).toBe(100n);
  });
  it('a transition started from inside a policy callback is refused (no double release)', () => {
    const { s } = state();
    const r = s.reserve(appr(s), undefined, ok);
    const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
    s.recordSigned(t.attemptId, t.gen, hex('f'));
    let inner = 'not run';
    s.release(t.attemptId, t.gen, () => { inner = code(() => s.release(t.attemptId, t.gen, ok)); return []; });
    expect(inner).toBe('bad_state');
    expect(s.intent(r.intent.intentId)!.attempts.filter((x) => x.status === 'released')).toHaveLength(1);
  });
  it('reads are allowed inside a policy callback', () => {
    const { s } = state();
    const day = now().toISOString().slice(0, 10);
    let seen = -1n;
    s.reserve(appr(s), undefined, () => { seen = s.counted(day).byAsset.get('USDC') ?? 0n; return []; });
    expect(seen).toBe(0n);
  });
  it('a second state machine on the same open journal is refused', () => {
    const { j } = state();
    expect(() => new PaymentState(j, { now })).toThrow(/claimed/);
  });
});

describe('S8 state: resume re-checks, stale end', () => {
  it('continuing an open reservation by request id re-runs resource and policy checks', () => {
    const { s } = state();
    const r = s.reserve(appr(s), 'r1', ok);
    const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
    s.endBeforeRelease(t.attemptId, t.gen);
    expect(code(() => s.reserve(appr(s), 'r1', () => ['daily_limit']))).toBe('policy');
    expect(s.reserve(appr(s), 'r1', ok).existing).toBe(true);
  });
  it('a stale worker cannot end an attempt it does not own', () => {
    const { s } = state();
    const r = s.reserve(appr(s), undefined, ok);
    const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
    s.endBeforeRelease(t.attemptId, t.gen);
    const t2 = s.beginSigning(r.intent.intentId, msg('b'), ok);
    expect(code(() => s.endBeforeRelease(t2.attemptId, t.gen))).toBe('stale_worker');
    expect(code(() => s.endBeforeRelease(t.attemptId, t2.gen))).toBe('stale_worker');
  });
});

describe('S8 state: signing data snapshot', () => {
  it('changing the signing data inside the policy callback changes nothing (one message, one attempt)', () => {
    const { s } = state();
    const r1 = s.reserve(appr(s, {}, 'm/1'), undefined, ok);
    const r2 = s.reserve(appr(s, {}, 'm/2'), undefined, ok);
    s.beginSigning(r1.intent.intentId, msg('a'), ok);
    const m = msg('b');
    s.beginSigning(r2.intent.intentId, m, () => { m.msgHash = hex('a'); return []; });
    expect(s.intent(r2.intent.intentId)!.attempts[0]!.msgHash).toBe(hex('b'));
  });
  it('refuses malformed signing data', () => {
    const { s } = state();
    const r = s.reserve(appr(s), undefined, ok);
    for (const bad of [{ blockhash: 'x' }, { blockhash: '2'.repeat(32) }, { blockhash: 'z'.repeat(44) }, { lastValidBlockHeight: -1 }, { slot: -1 }, { slot: 1.5 }]) expect(code(() => s.beginSigning(r.intent.intentId, { ...msg('a'), ...bad }, ok))).toBe('bad_state');
  });
});

describe('S8 limits across midnight (limitIntentsFor)', () => {
  it('a paid intent counts on the UTC day its attempt left, also after a restart, not on the day it was reserved or confirmed', () => {
    const p = paths();
    const saved = clock;
    try {
      clock = Date.parse('2026-12-22T23:59:58Z');
      const { s, j } = state(p);
      const r = s.reserve(appr(s), 'mid', ok);
      const t = s.beginSigning(r.intent.intentId, msg('b'), ok);
      s.recordSigned(t.attemptId, t.gen, hex('f'));
      clock = Date.parse('2026-12-23T00:00:01Z');
      s.release(t.attemptId, t.gen, ok);
      // crash before history was written: reopen and confirm on chain the next day
      const re = reopen(p, j);
      clock = Date.parse('2026-12-24T00:00:05Z');
      re.s.markResult(t.attemptId, 'chain_success_matched');
      const ids = (day: string) => re.s.limitIntentsFor('W1', day).map((x) => x.intentId);
      expect(ids('2026-12-23')).toEqual([r.intent.intentId]);
      expect(ids('2026-12-22')).toEqual([]);
      expect(ids('2026-12-24')).toEqual([]);
    } finally { clock = saved; }
  });
  it('an unsettled intent counts on every day until it settles', () => {
    const { s } = state();
    const { r } = payToRelease(s, appr(s), 'u1');
    expect(s.limitIntentsFor('W1', '2026-12-22').map((x) => x.intentId)).toEqual([r.intent.intentId]);
    expect(s.limitIntentsFor('W1', '2027-01-05').map((x) => x.intentId)).toEqual([r.intent.intentId]);
  });
});
