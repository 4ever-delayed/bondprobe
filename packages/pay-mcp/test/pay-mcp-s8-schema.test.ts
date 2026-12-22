// Every journal record is checked when the journal is opened, and before it is written: exact keys, field types and
// formats, references and allowed transitions. A record that is not exactly in the expected form stops the journal
// (journal_corrupt); journals written by the payment state itself still open unchanged.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JournalHalted, openJournal, type Journal, type JournalPaths } from '../src/s8-journal.js';
import { PaymentState, type Approval } from '../src/s8-state.js';
import { recordBodyOk } from '../src/s8-schema.js';

const dirs: string[] = [];
const open: Journal[] = [];
afterEach(() => { while (open.length) { try { open.pop()!.close(); } catch { /* closed */ } } while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function paths(): JournalPaths {
  const root = mkdtempSync(join(tmpdir(), 's8schema-'));
  dirs.push(root);
  return { dir: join(root, 'j'), configPath: join(root, 'c', 'store.json'), keyPath: join(root, 'c', 'store.key') };
}
const now = () => new Date('2026-12-23T01:00:00Z');
const ok = () => [] as string[];
const hex = (c: string) => c.repeat(64);
const msg = (c: string) => ({ msgHash: hex(c), blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 100, slot: 50 });

/** A journal that holds every record type the payment state writes, in allowed order */
let refKey = '';
function reference(): Record<string, unknown>[] {
  const p = paths();
  refKey = p.keyPath;
  const j = openJournal(p, now); open.push(j);
  const s = new PaymentState(j, { now });
  const appr = (res: string): Approval => ({ wallet: 'W1', network: 'solana:mainnet', asset: 'USDC', amount: '1000', payTo: 'P1', resource: j.keyed('resource', res), ext: '' });
  // A: an attempt that ended before it left, a retry that was released, an anomaly, then a failure on chain, service unknown
  const a = s.reserve(appr('a'), 'ra', ok);
  const t1 = s.beginSigning(a.intent.intentId, msg('1'), ok);
  s.endBeforeRelease(t1.attemptId, t1.gen);
  const t2 = s.beginSigning(a.intent.intentId, msg('2'), ok);
  s.recordSigned(t2.attemptId, t2.gen, hex('f'));
  s.release(t2.attemptId, t2.gen, ok);
  s.markResult(t2.attemptId, 'unknown', { anomaly: true });
  s.markResult(t2.attemptId, 'chain_failed');
  s.setService(a.intent.intentId, 'unknown');
  // B: paid; C: closed without payment
  const b = s.reserve({ ...appr('b'), ext: j.keyed('ext', 'x') }, undefined, ok);
  const tb = s.beginSigning(b.intent.intentId, msg('3'), ok);
  s.recordSigned(tb.attemptId, tb.gen, hex('e'));
  s.release(tb.attemptId, tb.gen, ok);
  s.markResult(tb.attemptId, 'chain_success_matched');
  const c = s.reserve(appr('c'), 'rc', ok);
  s.closeUnpaid(c.intent.intentId);
  const bodies = j.records.slice(1).map((r) => structuredClone(r.body) as Record<string, unknown>);
  j.close();
  return bodies;
}
/** Writes the bodies into a fresh journal (same key) with a valid hash chain and checkpoint, then opens the payment state on it */
function replay(bodies: Record<string, unknown>[]): string {
  const p = paths();
  // The same journal key as the reference journal (approval keys are keyed hashes)
  mkdirSync(join(p.configPath, '..'), { recursive: true });
  copyFileSync(refKey, p.keyPath);
  const raw = openJournal(p, now); open.push(raw);
  for (const b of bodies) raw.append(b);
  raw.checkpoint();
  raw.close();
  const j = openJournal(p, now); open.push(j);
  try { new PaymentState(j, { now }); return 'ok'; } catch (e) { return e instanceof JournalHalted ? e.code : `other:${(e as Error).message}`; }
}

describe('S8 follow-up: strict journal records', () => {
  it('compatibility: a journal written by the payment state (every record type) opens', () => {
    const ref = reference();
    expect(new Set(ref.map((b) => b.type))).toEqual(new Set(['intent', 'attempt', 'ended_unreleased', 'signed', 'released', 'result', 'service', 'closed_unpaid']));
    for (const b of ref) expect(recordBodyOk(b)).toBe(true);
    expect(replay(ref)).toBe('ok');
  });

  it('each record: a missing key, an extra key or a wrongly typed value stops the journal as journal_corrupt', () => {
    const ref = reference();
    ref.forEach((body, i) => {
      for (const k of Object.keys(body).filter((x) => x !== 'type')) {
        // anomaly is the one optional key (its absence is a plain unknown result)
        if (k !== 'anomaly') { const missing = structuredClone(ref); delete missing[i]![k]; expect([i, k, replay(missing)]).toEqual([i, k, 'journal_corrupt']); }
        const typed = structuredClone(ref); typed[i]![k] = typeof body[k] === 'number' ? String(body[k]) : 12;
        expect([i, k, replay(typed)]).toEqual([i, k, 'journal_corrupt']);
      }
      const extra = structuredClone(ref); extra[i]!.note = 'x';
      expect([i, replay(extra)]).toEqual([i, 'journal_corrupt']);
    });
  });

  it('formats: bad hash, id, timestamp, amount, approval key set, result value, anomaly on a non-unknown result', () => {
    const ref = reference();
    const at = (type: string) => ref.findIndex((b) => b.type === type);
    const cases: ((r: Record<string, unknown>[]) => void)[] = [
      (r) => { r[at('attempt')]!.msgHash = 'ABC'; },
      (r) => { r[at('signed')]!.sigHash = hex('g'); },
      (r) => { r[at('intent')]!.intentId = 'int_x'; },
      (r) => { r[at('attempt')]!.slot = -1; },
      (r) => { r[at('released')]!.at = '2026-12-23 01:00'; },
      (r) => { (r[at('intent')]!.approval as Record<string, unknown>).amount = '1e3'; },
      (r) => { (r[at('intent')]!.approval as Record<string, unknown>).extra = ''; },
      (r) => { (r[at('intent')]!.approval as Record<string, unknown>).ext = 'nothex'; },
      (r) => { r[at('result')]!.result = 'paid'; },
      (r) => { const i = r.findIndex((b) => b.type === 'result' && b.result === 'chain_failed'); r[i]!.anomaly = true; },
      (r) => { r[at('service')]!.service = 'maybe'; },
      (r) => { r[at('attempt')]!.blockhash = 'x'; },
      // base58 of the right length but not 32 bytes (24 and 33 bytes)
      (r) => { r[at('attempt')]!.blockhash = 'z'.repeat(32); },
      (r) => { r[at('attempt')]!.blockhash = 'z'.repeat(44); },
      // a timestamp in the right shape that is not a real calendar instant
      (r) => { r[at('released')]!.at = '2026-02-30T01:00:00.000Z'; },
      (r) => { r[at('intent')]!.at = '2026-12-23T24:00:00.000Z'; },
      // an approval key that does not belong to the recorded approval
      (r) => { r[at('intent')]!.approvalKey = hex('a'); },
    ];
    for (const c of cases) { const r = structuredClone(ref); c(r); expect(replay(r)).toBe('journal_corrupt'); }
  });

  it('references and transitions: unknown intent or attempt, duplicate ids or request, out-of-order steps', () => {
    const ref = reference();
    const idx = (f: (b: Record<string, unknown>) => boolean) => ref.findIndex(f);
    const cases: Record<string, unknown>[][] = [];
    { const r = structuredClone(ref); r[idx((b) => b.type === 'attempt')]!.intentId = `int_${'0'.repeat(24)}`; cases.push(r); }
    { const r = structuredClone(ref); r[idx((b) => b.type === 'signed')]!.attemptId = `att_${'0'.repeat(24)}`; cases.push(r); }
    { const r = structuredClone(ref); r.splice(1, 0, structuredClone(ref[0]!)); cases.push(r); }
    { const r = structuredClone(ref); const i = idx((b) => b.type === 'intent' && b !== ref[0]); r[i]!.request = ref[0]!.request; cases.push(r); }
    { const r = structuredClone(ref); const i = idx((b) => b.type === 'released'); r.splice(i, 0, structuredClone(ref[i]!)); r.splice(i - 1, 1); cases.push(r); }
    { const r = structuredClone(ref); const i = idx((b) => b.type === 'released'); r.splice(i + 1, 0, structuredClone(ref[i]!)); cases.push(r); }
    { const r = structuredClone(ref); const i = idx((b) => b.type === 'closed_unpaid'); r.splice(i, 0, { ...structuredClone(ref[idx((b) => b.type === 'ended_unreleased')]!) }); cases.push(r); }
    // a second genesis, right after the first or later
    const g = { type: 'genesis', storeId: 'f'.repeat(32), at: '2026-12-23T01:00:00.000Z' };
    { const r = structuredClone(ref); r.unshift(structuredClone(g)); cases.push(r); }
    { const r = structuredClone(ref); r.splice(3, 0, structuredClone(g)); cases.push(r); }
    for (const r of cases) expect(replay(r)).toBe('journal_corrupt');
  });

  it('writer: a record not in the expected form is not written; the last recorded state stays and nothing more is written', () => {
    const p = paths();
    const j = openJournal(p, now); open.push(j);
    const s = new PaymentState(j, { now });
    const r = s.reserve({ wallet: 'W1', network: 'solana:mainnet', asset: 'USDC', amount: '1000', payTo: 'P1', resource: j.keyed('resource', 'a'), ext: '' }, 'r1', ok);
    const t = s.beginSigning(r.intent.intentId, msg('1'), ok);
    s.recordSigned(t.attemptId, t.gen, hex('f'));
    s.release(t.attemptId, t.gen, ok);
    s.markResult(t.attemptId, 'chain_success_matched');
    const n = j.records.length;
    expect(() => s.setService(r.intent.intentId, 'later' as never)).toThrow(JournalHalted);
    expect(j.records.length).toBe(n);
    expect(s.intent(r.intent.intentId)!.status).toBe('paid');
    expect(s.stopped()).toBe('journal_corrupt');
    expect(() => s.setService(r.intent.intentId, 'delivered')).toThrow(JournalHalted);
    expect(j.records.length).toBe(n);
  });
});
