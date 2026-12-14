// Job store in one JSON file (survives restarts, so delivery can still be marked). One process per file.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BondJob, BondJobStore } from '@bondprobe/pay-server/bond';

export function fileBondStore(path: string): BondJobStore {
  let jobs: Record<string, BondJob> | null = null;
  const leases = new Map<string, number>();
  const load = () => {
    if (!jobs) jobs = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { jobs: Record<string, BondJob> }).jobs : {};
    return jobs;
  };
  const save = () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Unpredictable name, created exclusively ('wx' fails if anything, including a symlink, is already there),
    // owner-only, flushed, then renamed over the store in one step
    const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    const buf = Buffer.from(JSON.stringify({ version: 1, jobs: load() }, null, 1), 'utf8');
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try { for (let off = 0; off < buf.length;) off += writeSync(fd, buf, off, buf.length - off); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, path);
    } catch (e) { try { unlinkSync(tmp); } catch { /* already gone */ } throw e; }
  };
  return {
    async get(d) { return load()[d]; },
    async put(j) { load()[j.deal] = j; save(); },
    async list() { return Object.values(load()); },
    async delete(d) { delete load()[d]; save(); },
    async lock(d, ms) { const now = Date.now(); if ((leases.get(d) ?? 0) > now) return false; leases.set(d, now + ms); return true; },
    async unlock(d) { leases.delete(d); },
  };
}
