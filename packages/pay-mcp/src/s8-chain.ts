// S8 §2-4 / §4: independent on-chain check of a released Solana payment attempt.
// A transaction is identified by its message: candidates come from the payer's token account history (and the
// seller-reported id, as a hint only), and each candidate's message hash must equal the hash recorded before signing.
// Only a finalized transaction with that exact message, this wallet's valid signature in signatures[1], no error, and
// the approved token movement counts as paid. Not finding the transaction never proves it did not run: the attempt
// stays unknown (no automatic re-signing).
import { createHash } from 'node:crypto';
import { getAddressEncoder, type Address } from '@solana/kit';
import { parseTx, strictBase64, strictEd25519Verify } from './svm-verify.js';

export type ChainFinding = 'chain_success_matched' | 'chain_failed' | 'unknown' | 'anomaly';

/** A finalized transaction as the RPC returned it (base64 wire bytes and the token balance changes) */
export interface ChainTxView {
  txBase64: string;
  err: unknown;
  /** Token balances before and after, by account index (from meta) */
  pre: { accountIndex: number; mint: string; owner?: string; amount: string }[];
  post: { accountIndex: number; mint: string; owner?: string; amount: string }[];
}

export interface ChainReader {
  /** Recent signatures touching an address (finalized), newest first; with before, only those older than that signature */
  signaturesFor(address: string, limit: number, signal?: AbortSignal, before?: string): Promise<{ signature: string; slot: number }[]>;
  /** A finalized transaction, or null when the RPC does not have it */
  transaction(signature: string, signal?: AbortSignal): Promise<ChainTxView | null>;
}

export interface AttemptFacts {
  msgHash: string;
  /** Slot recorded with the blockhash before signing: candidates older than this are skipped */
  slot: number;
  wallet: string;
  mint: string;
  amount: string;
  payTo: string;
  /** The payer's and the receiver's token accounts for this mint */
  sourceAta: string;
  destAta: string;
}

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Change of one token account's balance in a transaction (post − pre), or null when the meta does not show both balances (never read as zero) */
function delta(v: ChainTxView, keys: string[], account: string, mint: string): bigint | null {
  const idx = keys.indexOf(account);
  if (idx < 0) return null;
  const amt = (xs: ChainTxView['pre']) => { const e = xs.find((x) => x.accountIndex === idx && x.mint === mint); return e && /^\d+$/.test(e.amount) ? BigInt(e.amount) : null; };
  const a = amt(v.pre), b = amt(v.post);
  return a === null || b === null ? null : b - a;
}

/** Solana TransactionError unit variants (JSON form is the bare name) */
const TX_ERRORS = new Set(['AccountInUse', 'AccountLoadedTwice', 'AccountNotFound', 'ProgramAccountNotFound', 'InsufficientFundsForFee', 'InvalidAccountForFee', 'AlreadyProcessed', 'BlockhashNotFound', 'CallChainTooDeep', 'MissingSignatureForFee', 'InvalidAccountIndex', 'SignatureFailure', 'InvalidProgramForExecution', 'SanitizeFailure', 'ClusterMaintenance', 'AccountBorrowOutstanding', 'WouldExceedMaxBlockCostLimit', 'UnsupportedVersion', 'InvalidWritableAccount', 'WouldExceedMaxAccountCostLimit', 'WouldExceedAccountDataBlockLimit', 'TooManyAccountLocks', 'AddressLookupTableNotFound', 'InvalidAddressLookupTableOwner', 'InvalidAddressLookupTableData', 'InvalidAddressLookupTableIndex', 'InvalidRentPayingAccount', 'WouldExceedMaxVoteCostLimit', 'WouldExceedAccountDataTotalLimit', 'MaxLoadedAccountsDataSizeExceeded', 'InvalidLoadedAccountsDataSizeLimit', 'ResanitizationNeeded', 'UnbalancedTransaction', 'ProgramCacheHitMaxLimit', 'CommitCancelled']);
const isU8 = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 255;
const isU32 = (x: unknown) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 0xffffffff;
const one = (e: unknown): [string, unknown] | null => { if (!e || typeof e !== 'object' || Array.isArray(e)) return null; const k = Object.keys(e); return k.length === 1 ? [k[0]!, (e as Record<string, unknown>)[k[0]!]] : null; };
/** A Solana InstructionError: a unit variant name, { Custom: u32 } or { BorshIoError: string } */
function isInstructionError(e: unknown): boolean {
  if (typeof e === 'string') return /^[A-Z][A-Za-z]{1,63}$/.test(e);
  const v = one(e);
  return !!v && ((v[0] === 'Custom' && isU32(v[1])) || (v[0] === 'BorshIoError' && typeof v[1] === 'string'));
}
/** A Solana TransactionError as JSON; anything else is not evidence that the transaction failed */
function isTxError(e: unknown): boolean {
  if (typeof e === 'string') return TX_ERRORS.has(e);
  const v = one(e);
  if (!v) return false;
  const [k, p] = v;
  if (k === 'InstructionError') return Array.isArray(p) && p.length === 2 && isU8(p[0]) && isInstructionError(p[1]);
  if (k === 'DuplicateInstruction') return isU8(p);
  if (k === 'InsufficientFundsForRent' || k === 'ProgramExecutionTemporarilyRestricted') { const q = one(p); return !!q && q[0] === 'account_index' && isU8(q[1]); }
  return false;
}

/** Judges one candidate. null = not this attempt's transaction */
export function judgeCandidate(v: ChainTxView, f: AttemptFacts): ChainFinding | null {
  const raw = strictBase64(v.txBase64);
  if (!raw) return null;
  const p = parseTx(raw);
  if ('code' in p) return null;
  if (sha(p.tx.message) !== f.msgHash) return null;
  // Same message: it must carry this wallet's valid signature in the second slot (the first is the fee payer's)
  const pub = Uint8Array.from(getAddressEncoder().encode(f.wallet as Address));
  const sig = p.tx.sigs[1];
  if (p.tx.sigs.length !== 2 || !sig || !strictEd25519Verify(sig, p.tx.message, pub)) return 'anomaly';
  // The execution status must be present: missing means unknown, never success or failure
  if (v.err === undefined) return 'unknown';
  if (v.err !== null) return isTxError(v.err) ? 'chain_failed' : 'unknown';
  // The approved movement and nothing else on these two accounts: payer −amount, receiver +amount
  const amount = BigInt(f.amount);
  const out = delta(v, p.tx.keys, f.sourceAta, f.mint), into = delta(v, p.tx.keys, f.destAta, f.mint);
  if (out === null || into === null) return 'unknown';
  if (out !== -amount || into !== amount) return 'anomaly';
  return 'chain_success_matched';
}

/** Page size, page limit and the seller-hint time limit of checkAttempt */
export const SIG_PAGE = 25;
export const SIG_MAX_PAGES = 8;
export const HINT_MS = 2_000;

/**
 * One page of getSignaturesForAddress is used only if it is well formed as a whole: at most `limit` entries, each with a
 * non-empty signature and a safe non-negative slot, no signature repeated (in the page, from an earlier page or the cursor),
 * and slots never increasing (within the page and against the previous page).
 */
export function validPage(list: unknown, limit: number, seen: Set<string>, before: string | undefined, lastSlot: number): list is { signature: string; slot: number }[] {
  if (!Array.isArray(list) || list.length > limit) return false;
  let prev = lastSlot;
  const here = new Set<string>();
  for (const e of list as { signature?: unknown; slot?: unknown }[]) {
    if (!e || typeof e.signature !== 'string' || e.signature === '' || !Number.isSafeInteger(e.slot) || (e.slot as number) < 0) return false;
    if (e.signature === before || seen.has(e.signature) || here.has(e.signature)) return false;
    if ((e.slot as number) > prev) return false;
    prev = e.slot as number;
    here.add(e.signature);
  }
  for (const x of here) seen.add(x);
  return true;
}

/**
 * Looks for the attempt's transaction. The seller-reported id (if any) is tried first, with its own time limit; then the
 * payer's token account history, newest first, in pages of `limit` (at most `maxPages`), keeping only signatures at or
 * after the recorded slot. Only completed lookups are remembered, so a hint that timed out is fetched again when it shows
 * up in the history. A malformed page, an RPC error or the signal ends the search as unknown; not finding it is unknown.
 */
export async function checkAttempt(r: ChainReader, f: AttemptFacts, hint?: string, limit = SIG_PAGE, signal?: AbortSignal, o: { maxPages?: number; hintMs?: number } = {}): Promise<ChainFinding> {
  const done = new Set<string>();
  const judge = async (sig: string, sg?: AbortSignal): Promise<ChainFinding | null | 'unreadable'> => {
    if (sg?.aborted) return 'unreadable';
    if (done.has(sig)) return null;
    let v: ChainTxView | null;
    try { v = await r.transaction(sig, sg); } catch { return 'unreadable'; }
    // An answer that arrives after the time limit is not used (and the lookup is not remembered as completed)
    if (sg?.aborted) return 'unreadable';
    done.add(sig);
    return v ? judgeCandidate(v, f) : null;
  };
  if (hint) {
    const ac = new AbortController();
    const stop = () => ac.abort();
    const t = setTimeout(stop, o.hintMs ?? HINT_MS);
    t.unref?.();
    if (signal?.aborted) ac.abort(); else signal?.addEventListener('abort', stop, { once: true });
    try {
      const j = await judge(hint, ac.signal);
      if (j && j !== 'unreadable') return j;
    } finally { clearTimeout(t); signal?.removeEventListener('abort', stop); }
  }
  const seen = new Set<string>();
  let before: string | undefined;
  let lastSlot = Number.MAX_SAFE_INTEGER;
  for (let page = 0; page < (o.maxPages ?? SIG_MAX_PAGES); page++) {
    if (signal?.aborted) return 'unknown';
    let list: unknown;
    try { list = await r.signaturesFor(f.sourceAta, limit, signal, before); } catch { return 'unknown'; }
    if (!validPage(list, limit, seen, before, lastSlot)) return 'unknown';
    for (const c of list) {
      if (signal?.aborted) return 'unknown';
      if (!(c.slot >= f.slot)) continue;
      const j = await judge(c.signature, signal);
      // A history lookup that fails or times out ends the search as unknown (the hint alone may fail and fall back)
      if (j === 'unreadable') return 'unknown';
      if (j) return j;
    }
    if (list.length < limit) return 'unknown';
    const oldest = list[list.length - 1]!;
    // Nothing older than the slot recorded before signing can be this payment
    if (oldest.slot < f.slot) return 'unknown';
    before = oldest.signature;
    lastSlot = oldest.slot;
  }
  return 'unknown';
}

/** RPC reader (finalized commitment) for checkAttempt */
export function rpcChainReader(rpc: (method: string, params: unknown[], signal?: AbortSignal) => Promise<unknown>): ChainReader {
  return {
    async signaturesFor(address, limit, signal, before) {
      const r = (await rpc('getSignaturesForAddress', [address, { limit, commitment: 'finalized', ...(before ? { before } : {}) }], signal)) as { signature?: unknown; slot?: unknown }[];
      // A malformed entry is not dropped: the whole page is refused
      if (!Array.isArray(r) || r.some((x) => !x || typeof x.signature !== 'string' || !Number.isSafeInteger(x.slot))) throw new Error('rpc_shape');
      return r.map((x) => ({ signature: x.signature as string, slot: x.slot as number }));
    },
    async transaction(signature, signal) {
      const r = (await rpc('getTransaction', [signature, { encoding: 'base64', commitment: 'finalized', maxSupportedTransactionVersion: 0 }], signal)) as null | { transaction?: unknown; meta?: { err?: unknown; preTokenBalances?: unknown; postTokenBalances?: unknown } };
      if (r === null) return null;
      const t = Array.isArray(r?.transaction) && r.transaction[1] === 'base64' ? r.transaction[0] : null;
      if (typeof t !== 'string' || !r.meta || !('err' in r.meta)) throw new Error('rpc_shape');
      const bal = (xs: unknown) => (Array.isArray(xs) ? xs : []).map((x: { accountIndex?: unknown; mint?: unknown; owner?: unknown; uiTokenAmount?: { amount?: unknown } }) => ({ accountIndex: Number(x.accountIndex), mint: String(x.mint), ...(typeof x.owner === 'string' ? { owner: x.owner } : {}), amount: String(x.uiTokenAmount?.amount) }));
      return { txBase64: t, err: r.meta.err, pre: bal(r.meta.preTokenBalances), post: bal(r.meta.postTokenBalances) };
    },
  };
}
