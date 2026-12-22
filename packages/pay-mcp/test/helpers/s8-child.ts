// Child process for the S8 kill tests: opens a journal, drives one payment intent up to the given step, reports
// "ready" on stdout and then waits to be killed (no cleanup runs).
import { join } from 'node:path';
import { openJournal } from '../../src/s8-journal.js';
import { PaymentState, type Approval } from '../../src/s8-state.js';

const [dir, stage] = process.argv.slice(2) as [string, string];
const j = openJournal({ dir: join(dir, 'j'), configPath: join(dir, 'c', 'store.json'), keyPath: join(dir, 'c', 'store.key') });
const s = new PaymentState(j);
const approval: Approval = { wallet: 'W1', network: 'solana:test', asset: 'USDC', amount: '1000', payTo: 'P1', resource: j.keyed('resource', 'GET https://seller.example/a'), ext: '' };
const r = s.reserve(approval, 'kill-1', () => []);
if (stage !== 'reserved') {
  const t = s.beginSigning(r.intent.intentId, { msgHash: 'a'.repeat(64), blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 100, slot: 50 }, () => []);
  if (stage !== 'signing') {
    s.recordSigned(t.attemptId, t.gen, 'f'.repeat(64));
    if (stage !== 'signed') s.release(t.attemptId, t.gen, () => []);
  }
}
process.stdout.write('ready\n');
setInterval(() => { /* wait to be killed */ }, 1_000);
