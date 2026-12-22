// A finalized on-chain finding (chain_failed or chain_success_matched) is final for its attempt: the writer records nothing
// more for it, and a journal that holds a later result for such an attempt stops as journal_corrupt when it is opened.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { JournalHalted, openJournal, type Journal, type JournalPaths } from '../src/s8-journal.js';
import { PaymentState, S8Refused, type Approval } from '../src/s8-state.js';

const dirs: string[] = [];
const open: Journal[] = [];
afterEach(() => { while (open.length) { try { open.pop()!.close(); } catch { /* closed */ } } while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function paths(): JournalPaths {
  const root = mkdtempSync(join(tmpdir(), 's8final-'));
  dirs.push(root);
  return { dir: join(root, 'j'), configPath: join(root, 'c', 'store.json'), keyPath: join(root, 'c', 'store.key') };
}
const now = () => new Date('2026-12-23T01:00:00Z');
const ok = () => [] as string[];
const hex = (c: string) => c.repeat(64);
const msg = (c: string) => ({ msgHash: hex(c), blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 100, slot: 50 });
const code = (f: () => unknown) => { try { f(); return 'ok'; } catch (e) { return e instanceof S8Refused ? e.code : e instanceof JournalHalted ? `halted:${e.code}` : `other:${(e as Error).message}`; } };

function released(p: JournalPaths) {
  const j = openJournal(p, now); open.push(j);
  const s = new PaymentState(j, { now });
  const a: Approval = { wallet: 'W1', network: 'solana:mainnet', asset: 'USDC', amount: '1000', payTo: 'P1', resource: j.keyed('resource', 'GET https://seller.example/a'), ext: '' };
  const r = s.reserve(a, 'r1', ok);
  const t = s.beginSigning(r.intent.intentId, msg('a'), ok);
  s.recordSigned(t.attemptId, t.gen, hex('f'));
  s.release(t.attemptId, t.gen, ok);
  return { j, s, intentId: r.intent.intentId, attemptId: t.attemptId };
}
type Kind = 'chain_success_matched' | 'chain_failed' | 'unknown' | 'anomaly';
const KINDS: Kind[] = ['chain_success_matched', 'chain_failed', 'unknown', 'anomaly'];
const mark = (s: PaymentState, id: string, k: Kind) => (k === 'anomaly' ? s.markResult(id, 'unknown', { anomaly: true }) : s.markResult(id, k));

describe('S8 follow-up: finalized findings are final for their attempt', () => {
  it('writer: after chain_failed or chain_success_matched, every later result is refused and nothing is written', () => {
    for (const first of ['chain_failed', 'chain_success_matched'] as const) {
      for (const k of KINDS) {
        const { j, s, attemptId } = released(paths());
        s.markResult(attemptId, first);
        const n = j.records.length;
        expect(code(() => mark(s, attemptId, k))).toBe('bad_state');
        expect(j.records.length).toBe(n);
      }
    }
  });

  it('replay: a result after a terminal status stops the journal as journal_corrupt (every result kind)', () => {
    for (const first of ['chain_failed', 'chain_success_matched'] as const) {
      for (const k of KINDS) {
        const p = paths();
        const { j, s, attemptId } = released(p);
        s.markResult(attemptId, first);
        j.close();
        // Hand-made record that no writer produces, appended with the journal's own key and checkpoint
        const raw = openJournal(p, now); open.push(raw);
        raw.append({ type: 'result', attemptId, result: k === 'anomaly' ? 'unknown' : k, ...(k === 'anomaly' ? { anomaly: true } : {}), at: now().toISOString() });
        raw.checkpoint();
        raw.close();
        const again = openJournal(p, now); open.push(again);
        expect(code(() => new PaymentState(again, { now }))).toBe('halted:journal_corrupt');
      }
    }
  });

  it('control: the same journal without the contradictory record opens, with the failed attempt and pending intent kept', () => {
    const p = paths();
    const { j, s, intentId, attemptId } = released(p);
    s.markResult(attemptId, 'chain_failed');
    j.close();
    const again = openJournal(p, now); open.push(again);
    const s2 = new PaymentState(again, { now });
    expect(s2.intent(intentId)!.status).toBe('pending');
    expect(s2.intent(intentId)!.attempts.map((a) => a.status)).toEqual(['chain_failed']);
  });

  it('released and unknown attempts still take findings (unchanged)', () => {
    const { s, attemptId } = released(paths());
    s.markResult(attemptId, 'unknown');
    s.markResult(attemptId, 'unknown', { anomaly: true });
    s.markResult(attemptId, 'chain_failed');
    expect(code(() => s.markResult(attemptId, 'chain_success_matched'))).toBe('bad_state');
  });
});
