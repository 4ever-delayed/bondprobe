// S8 payment journal: the one authoritative record of payment intents, attempts and budget reservations.
// Append-only JSON lines. Every record carries its sequence number and a hash chained to the previous record,
// so a cut, edited or reordered journal is detected on start. A checkpoint (store id, last confirmed sequence
// and chain hash, key id) is kept outside the journal; a journal that is behind that checkpoint, belongs to another
// store or does not match the matching key stops automatic payment. Nothing is repaired automatically.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** Why automatic payment is stopped. Fixed codes; no file contents are ever reflected in them. */
export type JournalHalt =
  | 'journal_corrupt'       // checksum, sequence gap or parse failure
  | 'journal_behind'        // journal shorter than, or different from, the last confirmed checkpoint
  | 'journal_missing'       // checkpoint exists but the journal does not
  | 'store_config_missing'  // journal exists but its checkpoint does not
  | 'store_id_mismatch'     // journal and checkpoint belong to different stores
  | 'key_missing'           // the matching key file is missing
  | 'key_mismatch'          // the key file does not match the key id recorded for this store
  | 'lock_held'             // another live process holds the journal lock (or its owner cannot be established)
  | 'lock_stale'            // a lock left by a process that no longer runs: removed only by the user after checking, never automatically
  | 'lock_lost'             // this process no longer holds the journal lock
  | 'write_failed';         // a write or flush failed: this open journal accepts nothing more until reopened

export class JournalHalted extends Error {
  constructor(readonly code: JournalHalt) { super(`payment journal stopped: ${code}`); }
}

export interface StoreConfig {
  v: 1;
  storeId: string;
  /** Last sequence number confirmed durable before a signed payment left the wrapper */
  lastSeq: number;
  /** Chain hash of the record with sequence lastSeq */
  lastHash: string;
  keyId: string;
  keyCheck: string;
}

export interface JournalRecord<B = Record<string, unknown>> { seq: number; prev: string; h: string; body: B }

export interface JournalPaths {
  /** Folder holding journal.jsonl and the lock file */
  dir: string;
  /** Checkpoint file, kept outside the journal folder */
  configPath: string;
  /** Matching key file (32 random bytes, hex), kept outside the journal folder */
  keyPath: string;
}

export interface Journal {
  readonly storeId: string;
  readonly records: readonly JournalRecord[];
  /** Appends one record and makes it durable (written and fsynced) before returning. Refused once the journal is claimed. */
  append(body: Record<string, unknown>): JournalRecord;
  /**
   * Gives one owner (the payment state) the only right to append from now on; any later claim and any plain
   * append() are refused. Returns that owner's append function.
   */
  claim(): (body: Record<string, unknown>) => JournalRecord;
  /** Durably records the current last record as the checkpoint (outside the journal). Throws when that is not certain. */
  checkpoint(): void;
  /** The reason this open journal stopped after a failed or uncertain write or a lost lock (null while usable) */
  halted(): JournalHalt | null;
  /** Keyed hash of a value (never stored in clear): resource ids, request ids, payment ids. */
  keyed(purpose: string, value: string | Uint8Array): string;
  close(): void;
}

const GENESIS_PREV = '0'.repeat(64);
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Canonical JSON: object keys sorted, no whitespace. Only plain data (strings, finite numbers, booleans, null, arrays, objects). */
export function canonical(v: unknown): string {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('journal: non-finite number'); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return `{${Object.keys(v as object).sort().filter((k) => (v as Record<string, unknown>)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  throw new Error('journal: unsupported value');
}

const chainHash = (seq: number, prev: string, body: unknown) => sha256(`${seq}\n${prev}\n${canonical(body)}`);

/** Writes every byte (a short write is continued, no progress is an error). */
function writeAll(fd: number, data: string): void {
  const buf = Buffer.from(data, 'utf8');
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error('journal: write made no progress');
    off += n;
  }
}

/**
 * Flushes a directory entry. Only Windows, where a directory cannot be opened or flushed this way, is excused;
 * on every other platform any error propagates (and stops the journal).
 */
function fsyncDir(dir: string): void {
  const win = process.platform === 'win32';
  let d: number;
  try { d = openSync(dir, 'r'); } catch (e) {
    const c = (e as NodeJS.ErrnoException).code;
    if (win && (c === 'EISDIR' || c === 'EPERM' || c === 'EACCES')) return;
    throw e;
  }
  try { fsyncSync(d); } catch (e) {
    const c = (e as NodeJS.ErrnoException).code;
    if (!(win && (c === 'EPERM' || c === 'EBADF' || c === 'EINVAL'))) throw e;
  } finally { closeSync(d); }
}

/**
 * Creates a directory (and missing parents) and flushes the whole parent chain every time, so a folder entry
 * whose earlier flush failed (or that another process created a moment ago) is flushed before anything relies on it.
 * This needs read access to every folder up to the file-system root, and adds a few flushes to each open and
 * checkpoint; a folder that cannot be opened (outside Windows) stops the journal.
 */
function mkdirDurable(dir: string): void {
  const abs = resolve(dir);
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  for (let d = abs; dirname(d) !== d; d = dirname(d)) fsyncDir(dirname(d));
}

/** Writes a whole file to a temporary name, flushes it, renames it into place and flushes the folder. */
function writeDurable(path: string, data: string): void {
  mkdirDurable(dirname(path));
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeAll(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

/** Deep-frozen copy of plain data, so nothing outside the journal can change a recorded body. */
function frozen<T>(v: T): T {
  const c = structuredClone(v);
  const walk = (x: unknown) => { if (x && typeof x === 'object') { for (const k of Object.keys(x)) walk((x as Record<string, unknown>)[k]); Object.freeze(x); } };
  walk(c);
  return c;
}

function ownerOnly(path: string): void { try { chmodSync(path, 0o600); } catch { /* not supported on this file system */ } }

function readKey(keyPath: string): Buffer | null {
  if (!existsSync(keyPath)) return null;
  let t: string;
  try { t = readFileSync(keyPath, 'utf8').trim(); } catch { return null; }
  if (!/^[0-9a-f]{64}$/.test(t)) return null;
  return Buffer.from(t, 'hex');
}

const keyIdOf = (key: Buffer) => sha256(`bondprobe-s8-key-id\n${key.toString('hex')}`).slice(0, 32);
const keyCheckOf = (key: Buffer, storeId: string) => createHmac('sha256', key).update(`bondprobe-s8-key-check\n${storeId}`).digest('hex');

function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

interface Lock { release(): void; /** Throws lock_lost when the lock file is no longer this process's */ verify(): void }

/**
 * Exclusive lock: the lock file is written in full under a temporary name and then hard-linked into place, so it
 * appears atomically with its owner pid and token (never empty). An existing lock is never taken over: a live
 * owner gives lock_held, a lock left by a process that no longer runs gives lock_stale (the user removes it after
 * checking that no payment process is running). The owner re-checks its token before every write (fencing).
 * Needs a file system with hard links (local disks; some network shares and exFAT do not support them).
 */
function takeLock(dir: string): Lock {
  const p = join(dir, 'journal.lock');
  const token = randomBytes(16).toString('hex');
  const content = `${process.pid} ${token}\n`;
  const tmp = join(dir, `journal.lock.new-${token}`);
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeAll(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
    try {
      linkSync(tmp, p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let seen: string;
      try { seen = readFileSync(p, 'utf8'); } catch { throw new JournalHalted('lock_held'); }
      const m = /^(\d+) ([0-9a-f]{32})\n$/.exec(seen);
      // A well-formed lock of a process that no longer runs is reported, not taken over
      if (m && !pidAlive(Number(m[1]))) throw new JournalHalted('lock_stale');
      throw new JournalHalted('lock_held');
    }
    const release = () => { try { if (readFileSync(p, 'utf8') === content) unlinkSync(p); } catch { /* already gone */ } };
    try { fsyncDir(dir); } catch (e) { release(); throw e; }
    return {
      release,
      verify() {
        let cur: string;
        try { cur = readFileSync(p, 'utf8'); } catch { throw new JournalHalted('lock_lost'); }
        if (cur !== content) throw new JournalHalted('lock_lost');
      },
    };
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

function replay(text: string): JournalRecord[] {
  const out: JournalRecord[] = [];
  const lines = text.split('\n');
  // The file always ends with a newline; anything after the last newline is a torn write
  if (lines[lines.length - 1] !== '') throw new JournalHalted('journal_corrupt');
  lines.pop();
  let prev = GENESIS_PREV;
  for (let i = 0; i < lines.length; i++) {
    let r: JournalRecord;
    try { r = JSON.parse(lines[i]!) as JournalRecord; } catch { throw new JournalHalted('journal_corrupt'); }
    if (!r || typeof r !== 'object' || r.seq !== i || r.prev !== prev || typeof r.h !== 'string' || !r.body || typeof r.body !== 'object') throw new JournalHalted('journal_corrupt');
    let h: string;
    try { h = chainHash(r.seq, r.prev, r.body); } catch { throw new JournalHalted('journal_corrupt'); }
    if (h !== r.h) throw new JournalHalted('journal_corrupt');
    out.push(frozen(r));
    prev = r.h;
  }
  return out;
}

/**
 * Opens (or, when neither the journal nor its checkpoint exists, creates) the payment journal.
 * Throws JournalHalted when automatic payment must stop; never creates a new empty journal over a missing one.
 */
export function openJournal(input: JournalPaths, now: () => Date = () => new Date()): Journal {
  // Absolute paths fixed at open: later changes to the caller's object or working directory change nothing
  const paths: JournalPaths = Object.freeze({ dir: resolve(input.dir), configPath: resolve(input.configPath), keyPath: resolve(input.keyPath) });
  const jpath = join(paths.dir, 'journal.jsonl');
  mkdirDurable(paths.dir);
  try { chmodSync(paths.dir, 0o700); } catch { /* not supported */ }
  const lock = takeLock(paths.dir);
  try {
    const hasJournal = existsSync(jpath), hasConfig = existsSync(paths.configPath);
    let cfg: StoreConfig;
    let key: Buffer | null;
    let records: JournalRecord[];
    if (!hasJournal && !hasConfig) {
      // First use: new store id, new key, genesis record, checkpoint
      key = readKey(paths.keyPath);
      if (!key) {
        if (existsSync(paths.keyPath)) throw new JournalHalted('key_mismatch');
        key = randomBytes(32);
        writeDurable(paths.keyPath, key.toString('hex') + '\n');
      }
      const storeId = randomBytes(16).toString('hex');
      const body = { type: 'genesis', storeId, at: now().toISOString() };
      const g: JournalRecord = { seq: 0, prev: GENESIS_PREV, h: chainHash(0, GENESIS_PREV, body), body };
      writeDurable(jpath, JSON.stringify(g) + '\n');
      cfg = { v: 1, storeId, lastSeq: 0, lastHash: g.h, keyId: keyIdOf(key), keyCheck: keyCheckOf(key, storeId) };
      writeDurable(paths.configPath, JSON.stringify(cfg) + '\n');
      records = [frozen(g)];
    } else {
      if (!hasJournal) throw new JournalHalted('journal_missing');
      if (!hasConfig) throw new JournalHalted('store_config_missing');
      try {
        const c = JSON.parse(readFileSync(paths.configPath, 'utf8')) as StoreConfig;
        if (c.v !== 1 || typeof c.storeId !== 'string' || !Number.isSafeInteger(c.lastSeq) || c.lastSeq < 0 || typeof c.lastHash !== 'string' || typeof c.keyId !== 'string' || typeof c.keyCheck !== 'string') throw new Error();
        cfg = c;
      } catch { throw new JournalHalted('store_config_missing'); }
      let text: string;
      try { text = readFileSync(jpath, 'utf8'); } catch (e) { throw new JournalHalted((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'journal_missing' : 'journal_corrupt'); }
      records = replay(text);
      const g = records[0]?.body as { type?: string; storeId?: string } | undefined;
      if (!g || g.type !== 'genesis' || g.storeId !== cfg.storeId) throw new JournalHalted('store_id_mismatch');
      const at = records[cfg.lastSeq];
      if (!at || at.h !== cfg.lastHash) throw new JournalHalted('journal_behind');
      key = readKey(paths.keyPath);
      if (!key) throw new JournalHalted(existsSync(paths.keyPath) ? 'key_mismatch' : 'key_missing');
      if (!sameHex(keyIdOf(key), cfg.keyId) || !sameHex(keyCheckOf(key, cfg.storeId), cfg.keyCheck)) throw new JournalHalted('key_mismatch');
    }
    ownerOnly(jpath); ownerOnly(paths.configPath); ownerOnly(paths.keyPath);
    const k = key;
    const fd = openSync(jpath, 'a', 0o600);
    let closed = false;
    // After any failed or uncertain write this open journal refuses everything; reopening replays what is on disk
    let broken: JournalHalt | null = null;
    let claimed = false;
    const usable = () => {
      if (closed) throw new Error('journal: closed');
      if (broken) throw new JournalHalted(broken);
      // Losing the lock ends this open journal for good, even if the old lock file comes back
      try { lock.verify(); } catch (e) { broken = 'lock_lost'; throw e; }
    };
    const doAppend = (body: Record<string, unknown>): JournalRecord => {
      usable();
      const last = records[records.length - 1]!;
      const seq = last.seq + 1;
      const b = frozen(body);
      const r: JournalRecord = frozen({ seq, prev: last.h, h: chainHash(seq, last.h, b), body: b });
      try {
        writeAll(fd, JSON.stringify(r) + '\n');
        fsyncSync(fd);
      } catch {
        broken = 'write_failed';
        throw new JournalHalted('write_failed');
      }
      records.push(r);
      return r;
    };
    return {
      storeId: cfg.storeId,
      // A frozen copy: the backing array stays private
      get records() { return Object.freeze(records.slice()); },
      append(body) {
        if (claimed) throw new Error('journal: claimed by the payment state');
        return doAppend(body);
      },
      claim() {
        if (claimed) throw new Error('journal: already claimed');
        claimed = true;
        return doAppend;
      },
      checkpoint() {
        usable();
        const last = records[records.length - 1]!;
        const next = { ...cfg, lastSeq: last.seq, lastHash: last.h };
        try { writeDurable(paths.configPath, JSON.stringify(next) + '\n'); } catch { broken = 'write_failed'; throw new JournalHalted('write_failed'); }
        cfg = next;
      },
      halted() { return broken; },
      keyed(purpose, value) {
        return createHmac('sha256', k).update(`bondprobe-s8:${purpose}\n`).update(typeof value === 'string' ? Buffer.from(value, 'utf8') : value).digest('hex');
      },
      close() {
        if (closed) return;
        closed = true;
        try { closeSync(fd); } finally { lock.release(); }
      },
    };
  } catch (e) {
    lock.release();
    throw e;
  }
}
