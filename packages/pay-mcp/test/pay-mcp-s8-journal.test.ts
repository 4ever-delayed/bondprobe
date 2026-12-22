// S8 §5 journal store: chained records, checkpoint outside the journal, store identity, key identity, lock, corruption.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonical, JournalHalted, openJournal, type JournalPaths } from '../src/s8-journal.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function paths(): JournalPaths & { root: string } {
  const root = mkdtempSync(join(tmpdir(), 's8j-'));
  dirs.push(root);
  return { root, dir: join(root, 'journal'), configPath: join(root, 'cfg', 'store.json'), keyPath: join(root, 'cfg', 'store.key') };
}
const halt = (f: () => unknown) => { try { f(); return 'ok'; } catch (e) { return e instanceof JournalHalted ? e.code : `other:${(e as Error).message}`; } };
const jfile = (p: JournalPaths) => join(p.dir, 'journal.jsonl');

describe('S8 journal: create, append, reopen', () => {
  it('creates a store with a genesis record and reopens it with all records', () => {
    const p = paths();
    const j = openJournal(p);
    expect(j.records).toHaveLength(1);
    j.append({ type: 'x', n: 1 });
    j.append({ type: 'x', n: 2 });
    const id = j.storeId;
    j.close();
    const j2 = openJournal(p);
    expect(j2.storeId).toBe(id);
    expect(j2.records.map((r) => r.seq)).toEqual([0, 1, 2]);
    expect(j2.records[2]!.body).toEqual({ type: 'x', n: 2 });
    j2.close();
  });
  it('files are owner-only', () => {
    const p = paths();
    openJournal(p).close();
    for (const f of [jfile(p), p.configPath, p.keyPath]) expect(statSync(f).mode & 0o077).toBe(0);
  });
  it('canonical JSON sorts keys and refuses non-plain values', () => {
    expect(canonical({ b: 1, a: [true, null, 'x'] })).toBe('{"a":[true,null,"x"],"b":1}');
    expect(() => canonical({ a: NaN })).toThrow();
    expect(() => canonical(new Date())).toThrow();
    expect(() => canonical({ a: 1n } as unknown)).toThrow();
  });
});

describe('S8 journal: start checks stop automatic payment', () => {
  it('edited record → journal_corrupt', () => {
    const p = paths();
    const j = openJournal(p); j.append({ type: 'x', amount: '10' }); j.close();
    writeFileSync(jfile(p), readFileSync(jfile(p), 'utf8').replace('"10"', '"11"'));
    expect(halt(() => openJournal(p))).toBe('journal_corrupt');
  });
  it('torn last line → journal_corrupt', () => {
    const p = paths();
    openJournal(p).close();
    appendFileSync(jfile(p), '{"seq":1');
    expect(halt(() => openJournal(p))).toBe('journal_corrupt');
  });
  it('removed middle record (sequence gap) → journal_corrupt', () => {
    const p = paths();
    const j = openJournal(p); j.append({ n: 1 }); j.append({ n: 2 }); j.close();
    const lines = readFileSync(jfile(p), 'utf8').split('\n');
    writeFileSync(jfile(p), [lines[0], lines[2], ''].join('\n'));
    expect(halt(() => openJournal(p))).toBe('journal_corrupt');
  });
  it('journal cut back behind the checkpoint → journal_behind', () => {
    const p = paths();
    const j = openJournal(p); j.append({ n: 1 }); j.checkpoint(); j.close();
    const lines = readFileSync(jfile(p), 'utf8').split('\n');
    writeFileSync(jfile(p), lines[0] + '\n');
    expect(halt(() => openJournal(p))).toBe('journal_behind');
  });
  it('records after the checkpoint are fine (checkpoint only moves forward)', () => {
    const p = paths();
    const j = openJournal(p); j.append({ n: 1 }); j.close();
    expect(halt(() => openJournal(p).close())).toBe('ok');
  });
  it('journal deleted → journal_missing (no new empty journal)', () => {
    const p = paths();
    openJournal(p).close();
    unlinkSync(jfile(p));
    expect(halt(() => openJournal(p))).toBe('journal_missing');
    expect(existsSync(jfile(p))).toBe(false);
  });
  it('checkpoint deleted → store_config_missing', () => {
    const p = paths();
    openJournal(p).close();
    unlinkSync(p.configPath);
    expect(halt(() => openJournal(p))).toBe('store_config_missing');
  });
  it('journal from another store → store_id_mismatch', () => {
    const p = paths(), q = paths();
    openJournal(p).close(); openJournal(q).close();
    writeFileSync(jfile(p), readFileSync(jfile(q)));
    expect(halt(() => openJournal(p))).toBe('store_id_mismatch');
  });
  it('key missing → key_missing; other key → key_mismatch (never a new key)', () => {
    const p = paths();
    openJournal(p).close();
    const k = readFileSync(p.keyPath, 'utf8');
    unlinkSync(p.keyPath);
    expect(halt(() => openJournal(p))).toBe('key_missing');
    expect(existsSync(p.keyPath)).toBe(false);
    writeFileSync(p.keyPath, 'ab'.repeat(32) + '\n');
    expect(halt(() => openJournal(p))).toBe('key_mismatch');
    writeFileSync(p.keyPath, k);
    expect(halt(() => openJournal(p).close())).toBe('ok');
  });
  it('a second open while the first holds the lock → lock_held; a stale lock is reported (lock_stale), never taken over', () => {
    const p = paths();
    const j = openJournal(p);
    expect(halt(() => openJournal(p))).toBe('lock_held');
    j.close();
    const stale = `999999999 ${'de'.repeat(16)}\n`;
    writeFileSync(join(p.dir, 'journal.lock'), stale);
    expect(halt(() => openJournal(p))).toBe('lock_stale');
    expect(readFileSync(join(p.dir, 'journal.lock'), 'utf8')).toBe(stale);
    unlinkSync(join(p.dir, 'journal.lock'));
    expect(halt(() => openJournal(p).close())).toBe('ok');
  });
});

describe('S8 journal: keyed hashes', () => {
  it('are stable per store and purpose, differ between stores and purposes, and never equal the value', () => {
    const p = paths(), q = paths();
    const a = openJournal(p), b = openJournal(q);
    expect(a.keyed('request', 'r1')).toBe(a.keyed('request', 'r1'));
    expect(a.keyed('request', 'r1')).not.toBe(a.keyed('resource', 'r1'));
    expect(a.keyed('request', 'r1')).not.toBe(b.keyed('request', 'r1'));
    expect(a.keyed('request', 'r1')).toMatch(/^[0-9a-f]{64}$/);
    const before = a.keyed('request', 'r1');
    a.close(); b.close();
    const a2 = openJournal(p);
    expect(a2.keyed('request', 'r1')).toBe(before);
    a2.close();
  });
});

describe('S8 journal: lock, writes, claim', () => {
  it('a lock file that is empty or half-written means the owner cannot be established → lock_held (not taken over)', () => {
    const p = paths();
    openJournal(p).close();
    for (const c of ['', '123', '0 abc\n']) {
      writeFileSync(join(p.dir, 'journal.lock'), c);
      expect(halt(() => openJournal(p))).toBe('lock_held');
    }
  });
  it('the lock never appears without its full content (created by linking a complete file)', () => {
    const p = paths();
    const j = openJournal(p);
    expect(readFileSync(join(p.dir, 'journal.lock'), 'utf8')).toMatch(/^\d+ [0-9a-f]{32}\n$/);
    j.close();
    expect(existsSync(join(p.dir, 'journal.lock'))).toBe(false);
  });
  it('an owner whose lock file was replaced stops writing (lock_lost) and does not remove the other lock', () => {
    const p = paths();
    const j = openJournal(p);
    writeFileSync(join(p.dir, 'journal.lock'), `${process.pid} ${'ab'.repeat(16)}\n`);
    expect(halt(() => j.append({ n: 1 }))).toBe('lock_lost');
    // permanently: even with the old lock file back, this open journal stays stopped (and says why)
    expect(halt(() => j.checkpoint())).toBe('lock_lost');
    j.close();
    expect(existsSync(join(p.dir, 'journal.lock'))).toBe(true);
  });
  it('records and their bodies are frozen copies', () => {
    const p = paths();
    const j = openJournal(p);
    const body = { n: 1, nested: { a: '1' } };
    const r = j.append(body);
    body.nested.a = '2';
    expect((r.body as { nested: { a: string } }).nested.a).toBe('1');
    expect(() => { (r.body as { n: number }).n = 5; }).toThrow();
    expect(Object.isFrozen(j.records[1])).toBe(true);
    j.close();
  });
  it('after claim(), plain append and a second claim are refused', () => {
    const p = paths();
    const j = openJournal(p);
    const put = j.claim();
    expect(() => j.append({ n: 1 })).toThrow(/claimed/);
    expect(() => j.claim()).toThrow(/claimed/);
    expect(put({ n: 1 }).seq).toBe(1);
    j.close();
  });
});

describe('S8 journal: private records, fixed paths', () => {
  it('records is a frozen copy: changing it changes nothing', () => {
    const p = paths();
    const j = openJournal(p);
    j.append({ n: 1 });
    const rs = j.records as unknown as unknown[];
    expect(() => rs.pop()).toThrow();
    expect(j.records).toHaveLength(2);
    j.close();
  });
  it('paths are fixed when opened: changing the caller object later changes nothing', () => {
    const p = paths();
    const j = openJournal(p);
    const original = p.configPath;
    p.configPath = join(p.dir, '..', 'elsewhere.json');
    j.append({ n: 1 });
    j.checkpoint();
    j.close();
    expect(JSON.parse(readFileSync(original, 'utf8')).lastSeq).toBe(1);
    expect(existsSync(p.configPath)).toBe(false);
  });
});

describe('S8 journal: new folders are flushed into their parents', () => {
  it('creates nested journal and config folders and reopens them', () => {
    const p = paths();
    const deep = { dir: join(p.dir, 'a', 'b'), configPath: join(p.dir, '..', 'cfg2', 'x', 'store.json'), keyPath: join(p.dir, '..', 'cfg2', 'x', 'store.key') };
    openJournal(deep).close();
    expect(halt(() => openJournal(deep).close())).toBe('ok');
  });
});
