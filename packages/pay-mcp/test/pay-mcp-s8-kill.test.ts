// S8 §7 real process termination: a child process drives one payment intent to a step and is killed with SIGKILL
// (no cleanup). The next open reports lock_stale; after the user removes the stale lock, the intent is replayed and a
// second payment for it is refused.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openJournal, JournalHalted } from '../src/s8-journal.js';
import { PaymentState, S8Refused, type Approval } from '../src/s8-state.js';

const here = dirname(fileURLToPath(import.meta.url));
const child = join(here, 'helpers', 's8-child.ts');
const paths = (dir: string) => ({ dir: join(dir, 'j'), configPath: join(dir, 'c', 'store.json'), keyPath: join(dir, 'c', 'store.key') });

/** Starts the child, waits until it reports ready, checks lock_held while it lives, then SIGKILLs it */
async function runAndKill(dir: string, stage: string): Promise<{ heldWhileAlive: string; signal: NodeJS.Signals | null }> {
  const p = spawn(process.execPath, ['--import', 'tsx', child, dir, stage], { cwd: join(here, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += String(d); });
  let spawnError: Error | null = null;
  const exited = new Promise<NodeJS.Signals | null>((resolve) => { p.on('exit', (_code, signal) => resolve(signal)); p.on('error', (e) => { spawnError = e; resolve(null); }); });
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`child not ready: ${err}`)), 30_000);
      p.on('error', (e) => { clearTimeout(t); reject(e); });
      p.stdout.on('data', (d) => { if (String(d).includes('ready')) { clearTimeout(t); resolve(); } });
      void exited.then(() => { clearTimeout(t); reject(new Error(`child exited early: ${err}`)); });
    });
  } catch (e) {
    // after a spawn error there may be no exit event: do not wait for one
    if (!spawnError) { p.kill('SIGKILL'); await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]); }
    throw e;
  }
  let heldWhileAlive = '';
  try { openJournal(paths(dir)).close(); heldWhileAlive = 'opened'; } catch (e) { heldWhileAlive = e instanceof JournalHalted ? e.code : String(e); }
  p.kill('SIGKILL');
  return { heldWhileAlive, signal: await exited };
}
const replayed = { reserved: [], signing: ['signing'], signed: ['signed'], released: ['released'] } as const;

describe('S8 §7 SIGKILL at each journal step', () => {
  for (const stage of ['reserved', 'signing', 'signed', 'released'] as const) {
    it(`killed after "${stage}": the next open is lock_stale; after removing the lock nothing new is signed for that request`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'paymcp-s8k-'));
      const k = await runAndKill(dir, stage);
      expect(k.heldWhileAlive).toBe('lock_held');
      expect(k.signal).toBe('SIGKILL');
      let code = '';
      try { openJournal(paths(dir)); } catch (e) { code = e instanceof JournalHalted ? e.code : String(e); }
      expect(code).toBe('lock_stale');
      // the user's documented step: check that no pay-mcp runs, then delete journal.lock
      const lock = join(dir, 'j', 'journal.lock');
      expect(existsSync(lock)).toBe(true);
      unlinkSync(lock);
      const j = openJournal(paths(dir));
      try {
        const s = new PaymentState(j);
        const intent = s.intentForRequest('kill-1');
        expect(intent).toBeDefined();
        expect(intent!.attempts.map((a) => a.status)).toEqual([...replayed[stage]]);
        const approval: Approval = { ...intent!.approval };
        if (stage === 'reserved') {
          // nothing was signed: the same request may continue (one signing), and it counts until settled
          const r = s.reserve(approval, 'kill-1', () => []);
          expect(r.existing).toBe(true);
          expect(r.intent.status).toBe('open');
        } else {
          let refused = '';
          try { s.reserve(approval, 'kill-1', () => []); } catch (e) { refused = e instanceof S8Refused ? e.code : String(e); }
          expect(refused).toBe('request_unresolved');
          let other = '';
          try { s.reserve(approval, 'kill-2', () => []); } catch (e) { other = e instanceof S8Refused ? e.code : String(e); }
          expect(other).toBe('resource_unresolved');
        }
        expect(s.counted(new Date().toISOString().slice(0, 10)).byAsset.get('USDC')).toBe(1000n);
      } finally { j.close(); }
    }, 60_000);
  }
});
