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
  /** Recent signatures touching an address (finalized), newest first */
  signaturesFor(address: string, limit: number, signal?: AbortSignal): Promise<{ signature: string; slot: number }[]>;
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

/**
 * Looks for the attempt's transaction. The seller-reported id (if any) is tried first, then recent signatures of the
 * payer's token account at or after the recorded slot. Any candidate that cannot be read leaves the attempt unknown.
 */
export async function checkAttempt(r: ChainReader, f: AttemptFacts, hint?: string, limit = 25, signal?: AbortSignal): Promise<ChainFinding> {
  const tried = new Set<string>();
  const judge = async (sig: string): Promise<ChainFinding | null | 'unreadable'> => {
    if (signal?.aborted) return 'unreadable';
    if (tried.has(sig)) return null;
    tried.add(sig);
    let v: ChainTxView | null;
    try { v = await r.transaction(sig, signal); } catch { return 'unreadable'; }
    return v ? judgeCandidate(v, f) : null;
  };
  if (hint) { const j = await judge(hint); if (j && j !== 'unreadable') return j; }
  let list: { signature: string; slot: number }[];
  if (signal?.aborted) return 'unknown';
  try { list = await r.signaturesFor(f.sourceAta, limit, signal); } catch { return 'unknown'; }
  for (const c of list) {
    if (signal?.aborted) return 'unknown';
    if (!(c.slot >= f.slot)) continue;
    const j = await judge(c.signature);
    if (j && j !== 'unreadable') return j;
  }
  return 'unknown';
}

/** RPC reader (finalized commitment) for checkAttempt */
export function rpcChainReader(rpc: (method: string, params: unknown[], signal?: AbortSignal) => Promise<unknown>): ChainReader {
  return {
    async signaturesFor(address, limit, signal) {
      const r = (await rpc('getSignaturesForAddress', [address, { limit, commitment: 'finalized' }], signal)) as { signature?: unknown; slot?: unknown }[];
      if (!Array.isArray(r)) throw new Error('rpc_shape');
      return r.filter((x) => typeof x?.signature === 'string' && Number.isSafeInteger(x.slot)).map((x) => ({ signature: x.signature as string, slot: x.slot as number }));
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
