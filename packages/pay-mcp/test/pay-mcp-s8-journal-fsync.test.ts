// S8 journal: a failed or uncertain flush stops the open journal; reopening replays only what is on disk.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state: { failFsync: boolean; shortWrites: boolean; failDirOpen: boolean; countDirOpen?: () => void } = { failFsync: false, shortWrites: false, failDirOpen: false };
vi.mock('node:fs', async (orig) => {
  const fs = await orig<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync: (fd: number) => { if (state.failFsync) { const e = new Error('EIO') as NodeJS.ErrnoException; e.code = 'EIO'; throw e; } return fs.fsyncSync(fd); },
    openSync: (path: string, flags: string, mode?: number) => {
      if (state.failDirOpen && flags === 'r') { const e = new Error('EACCES') as NodeJS.ErrnoException; e.code = 'EACCES'; throw e; }
      if (flags === 'r') state.countDirOpen?.();
      return fs.openSync(path, flags, mode);
    },
    // Short writes: at most 7 bytes per call
    writeSync: (fd: number, buf: Buffer, off?: number, len?: number) => fs.writeSync(fd, buf, off, state.shortWrites ? Math.min(len ?? buf.length, 7) : len),
  };
});
const { openJournal, JournalHalted } = await import('../src/s8-journal.js');

const dirs: string[] = [];
afterEach(() => { state.failFsync = false; state.shortWrites = false; state.failDirOpen = false; while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function paths() {
  const root = mkdtempSync(join(tmpdir(), 's8f-'));
  dirs.push(root);
  return { dir: join(root, 'j'), configPath: join(root, 'c', 'store.json'), keyPath: join(root, 'c', 'store.key') };
}
const halt = (f: () => unknown) => { try { f(); return 'ok'; } catch (e) { return e instanceof JournalHalted ? e.code : `other:${(e as Error).message}`; } };

describe('S8 journal: durability failures', () => {
  it('short writes are continued until every byte is written', () => {
    const p = paths();
    state.shortWrites = true;
    const j = openJournal(p);
    j.append({ long: 'x'.repeat(500) });
    j.checkpoint();
    j.close();
    state.shortWrites = false;
    const j2 = openJournal(p);
    expect((j2.records[1]!.body as { long: string }).long).toHaveLength(500);
    j2.close();
  });
  it('a failed flush on append stops the open journal (write_failed) and the sequence is never reused', () => {
    const p = paths();
    const j = openJournal(p);
    j.append({ n: 1 });
    state.failFsync = true;
    expect(halt(() => j.append({ n: 2 }))).toBe('write_failed');
    state.failFsync = false;
    expect(halt(() => j.append({ n: 3 }))).toBe('write_failed');
    expect(halt(() => j.checkpoint())).toBe('write_failed');
    j.close();
    // The written-but-unflushed line is on disk here; reopening replays the disk as it is
    const j2 = openJournal(p);
    expect(j2.records.map((r) => r.seq)).toEqual([0, 1, 2]);
    j2.close();
  });
  it('a failed checkpoint stops the open journal too', () => {
    const p = paths();
    const j = openJournal(p);
    j.append({ n: 1 });
    state.failFsync = true;
    expect(halt(() => j.checkpoint())).toBe('write_failed');
    state.failFsync = false;
    expect(halt(() => j.append({ n: 2 }))).toBe('write_failed');
    j.close();
  });
});

describe('S8 journal: directory flush errors are not excused off Windows', () => {
  it('a directory that cannot be opened for flushing stops the checkpoint (write_failed)', () => {
    if (process.platform === 'win32') return;
    const p = paths();
    const j = openJournal(p);
    j.append({ n: 1 });
    state.failDirOpen = true;
    expect(halt(() => j.checkpoint())).toBe('write_failed');
    state.failDirOpen = false;
    j.close();
  });
  it('a failed folder flush right after taking the lock leaves no lock behind', () => {
    if (process.platform === 'win32') return;
    const p = paths();
    openJournal(p).close();
    state.failDirOpen = true;
    expect(halt(() => openJournal(p))).toMatch(/other:|write_failed/);
    state.failDirOpen = false;
    expect(halt(() => openJournal(p).close())).toBe('ok');
  });
});

describe('S8 journal: a failed flush of a new folder entry stops opening', () => {
  it('first open into a new folder fails when the parent cannot be flushed (no journal created half-way)', () => {
    if (process.platform === 'win32') return;
    const p = paths();
    state.failDirOpen = true;
    expect(halt(() => openJournal(p))).toMatch(/other:/);
    state.failDirOpen = false;
  });
});

describe('S8 journal: folder entries are flushed again on the next open', () => {
  it('after a failed parent flush, the next open flushes the chain again (and opens when flushing works)', () => {
    if (process.platform === 'win32') return;
    const p = paths();
    state.failDirOpen = true;
    expect(halt(() => openJournal(p))).toMatch(/other:/);
    state.failDirOpen = false;
    // the folders now exist; reopening must still flush their entries, then create the store normally
    let flushedDirs = 0;
    state.countDirOpen = () => { flushedDirs++; };
    openJournal(p).close();
    state.countDirOpen = undefined;
    expect(flushedDirs).toBeGreaterThan(2);
  });
});
