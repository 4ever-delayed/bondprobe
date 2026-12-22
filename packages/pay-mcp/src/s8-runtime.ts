// Opt-in payment journal for Solana payments (X402_PAYMENT_JOURNAL=on): opens the journal, checks that the configured RPC
// serves the approved network, and gives the payment path its blockhash source. Any problem here turns Solana
// payments off (fail closed); nothing is repaired automatically.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { openJournal } from './s8-journal.js';
import { PaymentState } from './s8-state.js';
import type { FetchedBlockhash } from './svm-sign-boundary.js';
import { rpcChainReader, type ChainReader } from './s8-chain.js';
import { blockhashOk } from './s8-schema.js';

/** X402_PAYMENT_JOURNAL: unset, empty or 'off' = off; 'on' = on; anything else stops the server at start */
export function paymentJournalFromEnv(env: { X402_PAYMENT_JOURNAL?: string }): boolean {
  const v = (env.X402_PAYMENT_JOURNAL ?? '').trim().toLowerCase();
  if (!v || v === 'off') return false;
  if (v === 'on') return true;
  throw new Error('X402_PAYMENT_JOURNAL must be on or off (or unset)');
}

type Rpc = (method: string, params: unknown[], signal?: AbortSignal) => Promise<unknown>;

export function jsonRpc(url: string, f: typeof fetch = fetch): Rpc {
  return async (method, params, signal) => {
    const r = await f(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: signal ? AbortSignal.any([AbortSignal.timeout(15_000), signal]) : AbortSignal.timeout(15_000) });
    if (!r.ok) throw new Error('rpc_http');
    const j = (await r.json()) as { result?: unknown; error?: unknown };
    if (j.error !== undefined || j.result === undefined) throw new Error('rpc_error');
    return j.result;
  };
}

/** Latest blockhash with the commitment the official client uses (confirmed), its expiry height and the answer's slot */
export function latestBlockhashFrom(rpc: Rpc): () => Promise<FetchedBlockhash> {
  return async () => {
    const r = (await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }])) as { context?: { slot?: unknown }; value?: { blockhash?: unknown; lastValidBlockHeight?: unknown } };
    const blockhash = r?.value?.blockhash, lvbh = r?.value?.lastValidBlockHeight, slot = r?.context?.slot;
    if (!blockhashOk(blockhash) || !Number.isSafeInteger(lvbh) || (lvbh as number) < 0 || !Number.isSafeInteger(slot) || (slot as number) < 0) throw new Error('rpc_shape');
    return { blockhash: blockhash as string, lastValidBlockHeight: lvbh as number, slot: slot as number };
  };
}

/** The RPC must serve the approved network: its genesis hash starts with the CAIP-2 reference (solana:<first 32 characters>) */
export async function rpcServesNetwork(rpc: Rpc, network: string): Promise<boolean> {
  const ref = network.startsWith('solana:') ? network.slice('solana:'.length) : '';
  if (!/^[1-9A-HJ-NP-Za-km-z]{32}$/.test(ref)) return false;
  try { const g = await rpc('getGenesisHash', []); return typeof g === 'string' && g.startsWith(ref); } catch { return false; }
}

export interface S8Runtime { state: PaymentState; keyed: (purpose: string, value: string) => string; latestBlockhash: () => Promise<FetchedBlockhash>; chain: { reader: ChainReader; tokenProgramOf: (mint: string) => string | null }; /** Releases the journal lock (call once at shutdown) */ close: () => void; /** Why the journal stopped after it was opened (lock_lost, write_failed, or journal_corrupt when a record was refused before writing), or null */ stopped?: () => string | null }

/** Reasons the journal can be unavailable or stopped; any other value is reported as journal_open_failed */
export const JOURNAL_REASONS: readonly string[] = ['rpc_network_mismatch_or_unreachable', 'lock_held', 'lock_stale', 'lock_lost', 'journal_corrupt', 'journal_missing', 'store_config_missing', 'store_id_mismatch', 'journal_behind', 'key_missing', 'key_mismatch', 'write_failed'];
export function journalReason(code: unknown): string {
  return typeof code === 'string' && JOURNAL_REASONS.includes(code) ? code : 'journal_open_failed';
}

/**
 * Opens the journal for one server process. Returns null with a reason when payments must stay off.
 * Default locations: journal in ~/.agent402/journal/, its checkpoint and key in ~/.agent402/journal-store/ (outside the journal folder).
 */
export async function openS8(o: { rpcUrl: string; network: string; tokenProgramOf: (mint: string) => string | null; dir?: string; storeDir?: string; f?: typeof fetch }): Promise<S8Runtime | { off: string }> {
  const rpc = jsonRpc(o.rpcUrl, o.f);
  if (!(await rpcServesNetwork(rpc, o.network))) return { off: 'rpc_network_mismatch_or_unreachable' };
  const base = join(homedir(), '.agent402');
  const store = o.storeDir ?? join(base, 'journal-store');
  try {
    const j = openJournal({ dir: o.dir ?? join(base, 'journal'), configPath: join(store, 'store.json'), keyPath: join(store, 'store.key') });
    let state: PaymentState;
    try { state = new PaymentState(j); } catch (e) { j.close(); throw e; }
    return { state, keyed: (p, v) => j.keyed(p, v), latestBlockhash: latestBlockhashFrom(rpc), chain: { reader: rpcChainReader(rpc), tokenProgramOf: o.tokenProgramOf }, close: () => j.close(), stopped: () => j.halted() ?? state.stopped() };
  } catch (e) {
    return { off: journalReason((e as { code?: unknown }).code) };
  }
}
