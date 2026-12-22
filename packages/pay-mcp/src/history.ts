// Payment history (JSONL, on the user's computer). Keys, payment signature headers and raw partially signed transactions are not stored.
// Stored: time, URL, host, asset, amount, receiver, result, reason, settlement tx id (public on-chain record), seller's signed receipt if any
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { EVM_USDC, normalizePayTo } from './evm-policy.js';

export type PaymentResult = 'paid' | 'refused' | 'declined_by_user' | 'confirmation_required' | 'rejected_by_server' | 'failed' | 'unknown';

export interface HistoryEntry {
  at: string;
  url: string;
  host: string;
  network?: string;
  asset?: string;
  mint?: string;
  amount?: string;
  payTo?: string;
  result: PaymentResult;
  /** Reason for rejection or failure */
  reasons?: string[];
  httpStatus?: number;
  /** Settlement transaction id (PAYMENT-RESPONSE) */
  settlementTx?: string;
  /** Whether it signed (true if it signed a payment transaction in this request) */
  signed: boolean;
  /** false only when it is certain that the signed payment was never sent (the send call never started): such an attempt
   *  does not use up the daily or per-recipient caps. Missing = sent or unknown (counted, conservative) */
  sent?: boolean;
  /** Seller's signed receipt (public evidence; contains no keys): signer, check result, and the receipt as received */
  receipt?: { signer: string | null; verified: boolean; reasons: string[]; token: string };
  /** x402 payment-identifier sent with this payment (X402_PAYMENT_ID=on and the seller declared the extension) */
  paymentId?: string;
  /** Payment journal intent this entry belongs to (X402_PAYMENT_JOURNAL=on), so journal amounts are not counted twice */
  s8Intent?: string;
}

export interface History {
  add(e: HistoryEntry): void;
  list(limit?: number): HistoryEntry[];
  /** Today's (UTC) signed payment count, USDC total (USD), PREQ and A402 (v1) totals (base units), for limit checks */
  today(now?: Date): { count: number; usd: number; preq: bigint; a402: bigint };
  /** Today's (UTC) signed payments to one recipient: count, USDC total (USD), PREQ total (base units) */
  recipientToday(payTo: string, now?: Date): { count: number; usd: number; preq: bigint };
  /** Journal intents already counted in today's (UTC) signed payments. Missing = none known (journal amounts are all added) */
  s8IntentsToday?(now?: Date): Set<string>;
}

const EVM_USDC_ADDRESSES = new Set<string>(Object.values(EVM_USDC).map((u) => u.address));

/** Drops user:password and the values of query parameters that look like credentials before a URL is stored. */
export function redactUrl(u: string): string {
  let x: URL;
  try { x = new URL(u); } catch { return u; }
  if (x.protocol !== 'http:' && x.protocol !== 'https:') return u;
  let changed = false;
  if (x.username || x.password) { x.username = ''; x.password = ''; changed = true; }
  for (const k of [...x.searchParams.keys()]) if (/key|token|secret|sig|auth|pass|session|cred|code/i.test(k)) { x.searchParams.set(k, 'REDACTED'); changed = true; }
  // Unchanged URLs are stored exactly as given
  return changed ? x.toString() : u;
}

const FORBIDDEN_KEYS = ['secret', 'privateKey', 'keypair', 'paymentSignature', 'transaction', 'payload'];

export function jsonlHistory(path: string, mints: () => { USDC: string; PREQ: string; A402: string }): History {
  const read = (): HistoryEntry[] => {
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as HistoryEntry; } catch { return null; } }).filter((x): x is HistoryEntry => !!x);
  };
  // A signed payment counts as spent regardless of result (succeeded, rejected, unknown), to be conservative
  const signedOn = (now: Date) => {
    const day = now.toISOString().slice(0, 10);
    // Fee-only signatures (amount "0", e.g. settling a bond deal) move no tokens and do not count as payments
    return read().filter((e) => e.signed && e.sent !== false && e.at.slice(0, 10) === day && e.amount !== '0');
  };
  // USD limits are summed across chains: Solana USDC and USDC on Base (and Base Sepolia, conservatively) all count.
  // Older entries without a network are read as Solana, exactly as before
  const isUsdc = (mint: string | undefined, usdc: string) => !!mint && ((!!usdc && mint === usdc) || EVM_USDC_ADDRESSES.has(mint.toLowerCase()));
  const usdOf = (xs: HistoryEntry[], usdc: string) => xs.filter((e) => isUsdc(e.mint, usdc) && e.amount).reduce((s, e) => s + Number(e.amount) / 1e6, 0);
  const sumOf = (xs: HistoryEntry[], mint: string) => (mint ? xs.filter((e) => e.mint === mint && e.amount && /^\d+$/.test(e.amount)).reduce((s, e) => s + BigInt(e.amount!), 0n) : 0n);
  // Existing history files from earlier versions are made owner-only too (the mode on create only covers new files)
  try { if (existsSync(path)) chmodSync(path, 0o600); } catch { /* not supported on this file system: nothing to do */ }
  return {
    add(e) {
      for (const k of FORBIDDEN_KEYS) if (k in (e as object)) throw new Error(`history: refusing to store field ${k}`);
      e = { ...e, url: redactUrl(e.url) };
      // Owner-only (the history holds URLs, recipients, amounts and receipts); modes apply when the folder or file is created
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, JSON.stringify(e) + '\n', { mode: 0o600 });
    },
    list(limit = 50) { return read().slice(-limit).reverse(); },
    today(now = new Date()) {
      const xs = signedOn(now);
      const m = mints();
      // Fee-only transactions (amount 0, e.g. Bond settle) are not payments: they do not use up X402_MAX_PAYMENTS_PER_DAY
      return { count: xs.filter((e) => e.amount !== '0').length, usd: usdOf(xs, m.USDC), preq: sumOf(xs, m.PREQ), a402: sumOf(xs, m.A402) };
    },
    recipientToday(payTo, now = new Date()) {
      // 0x recipients compare case-insensitively (same address on Base); Solana addresses exactly as before
      const xs = signedOn(now).filter((e) => !!e.payTo && normalizePayTo(e.payTo) === normalizePayTo(payTo));
      const m = mints();
      return { count: xs.length, usd: usdOf(xs, m.USDC), preq: sumOf(xs, m.PREQ) };
    },
    s8IntentsToday(now = new Date()) {
      return new Set(signedOn(now).map((e) => e.s8Intent).filter((x): x is string => typeof x === 'string'));
    },
  };
}
