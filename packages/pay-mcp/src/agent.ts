// Payment decision and execution (core logic independent of MCP, separated for testing)
// Order: domain check → request (follows redirects itself, checking the domain each time) → on 402, evaluate the policy → (confirm the quote is unchanged) → (human confirmation) → sign once → re-request
// At most one signature per request. If another 402 comes after paying, it does not sign again
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types';
import type { History, HistoryEntry, PaymentResult } from './history.js';
import { checkCommitment, type CommitmentResult } from './commitment.js';
import type { AccountsFetcher } from './locks.js';
import { A402_DEPRECATION_WARNING, sv, chooseWithReason, domainCheck, evaluate, resolveResourceUrl, isEvmRequirement, nearLimits, needsLock, type Evaluated, type PayPolicy } from './policy.js';
import type { EvmConfig } from './evm-config.js';
import { EvmAuthorizationMismatch } from './evm-errors.js';
import { SvmSignBoundaryError, type FetchedBlockhash } from './svm-sign-boundary.js';
import { createHash } from 'node:crypto';
import { canonical, JournalHalted } from './s8-journal.js';
import { S8Refused, type IntentStatus, type PaymentState } from './s8-state.js';
import { checkAttempt, SIG_PAGE, type ChainReader } from './s8-chain.js';
import { ataOf } from './bond-tx.js';
import { check402Body, followRedirect, MAX_402_BODY_BYTES, paidRetry, pinInitialRequest, strictPaymentRequired, type PinnedRequest } from './request-pin.js';
import { checkReceipt, RECEIPT_HEADER } from './receipt.js';
import { MAX_RESPONSE_BYTES, readCapped, ResponseTooLarge } from './read-capped.js';
import { cleanSellerText, MAX_SELLER_STRING, OMITTED_UNSAFE, Protected, reduceForLeak, type Reduced, type Withheld, protectPaymentHeader, protectRequest, sellerBody, sellerString, sellerSupplied, settlementTxFormatOk, type DisplayValue } from './seller-display.js';
import { DISPLAY_JSON_LIMITS, parseStrictJson } from './strict-json.js';
import { discoverySummary, type DiscoverySummary } from './discovery.js';
import { MPP_NOT_PAID, mppOption, parseMppChallenges } from './mpp.js';
import { withSmallest } from './units.js';
import { parseBondClaim, unbondedNeedsConfirm, verifyBondClaim, type BondCheck, type BondCheckDeps, type BondPreferPolicy } from './bond-402.js';
import type { Wallet } from './wallet.js';
import { checkAttestation, type AttestationPolicy } from './attestation.js';
import { maxPriceReasons, validUntilReasons, type CallConditions } from './call-conditions.js';

/** Refusal code: the request failed before anything was signed (DNS, TLS, connection, oversized response headers) */
export const REQUEST_FAILED = 'request_failed';
const REQUEST_FAILED_HINTS: Record<string, string> = {
  UND_ERR_HEADERS_OVERFLOW: 'seller response headers are larger than this HTTP client accepts',
  UND_ERR_CONNECT_TIMEOUT: 'connecting to the seller timed out',
  UND_ERR_SOCKET: 'the connection to the seller closed',
  ENOTFOUND: 'seller host not found (DNS)',
  ECONNREFUSED: 'the seller refused the connection',
  ECONNRESET: 'the connection to the seller was reset',
  ETIMEDOUT: 'the connection to the seller timed out',
};
/** Turns a fetch exception thrown before signing into a refusal reason with the underlying cause code */
export function requestFailedReason(e: unknown): string {
  const err = (e && typeof e === 'object' ? e : {}) as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } | null };
  const cause = err.cause && typeof err.cause === 'object' ? err.cause : null;
  const okCode = (c: unknown): c is string => typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(c);
  const code = okCode(cause?.code) ? cause.code
    : okCode(err.code) ? err.code
    : err.name === 'TimeoutError' || err.name === 'AbortError' ? err.name
    : 'unknown';
  // S2 §3: the exception's own text can carry URLs, credentials or seller text, so only fixed wording is shown
  const detail = REQUEST_FAILED_HINTS[code] ?? 'no further detail shown';
  return `${REQUEST_FAILED}: ${code} (${detail}); nothing was signed or paid`;
}

export type ConfirmAnswer = 'accept' | 'decline' | 'unsupported';

export interface AgentDeps {
  policy: PayPolicy;
  wallet: Wallet | null;
  history: History;
  fetch: typeof fetch;
  /** Transport for the x402 request and its paid retry: must transmit at most once (S2 R2 A6). The server passes singleDispatchFetch;
   *  without it (tests, embedders) d.fetch is used for both legs */
  paidFetch?: typeof fetch;
  /** Human confirmation (MCP elicitation). If the client does not support it, 'unsupported' → no payment */
  confirm: (message: string) => Promise<ConfirmAnswer>;
  now?: () => Date;
  maxRedirects?: number;
  /** Deadline for one unpaid HTTP request to a seller, body included (default 120000 ms) */
  requestTimeoutMs?: number;
  /** Deadline for the paid request, body included (default 600000 ms = 10 minutes) */
  paidRequestTimeoutMs?: number;
  /** Read-only account reader for seller lock checks (getMultipleAccounts) */
  accounts?: AccountsFetcher;
  /** Networks settings (evmConfigFromEnv). Missing = Solana only: every Base (eip155) option is refused */
  evm?: EvmConfig;
  /** Base wallet (X402_EVM_KEY_PATH), used only for an option on the allowed Base network that passed every rule */
  evmWallet?: Wallet | null;
  /** Opt-in (X402_BOND_PREFER=on): read a 402 `extensions.bond` claim, check it on chain, and ask before paying at or above a threshold (a balance read is not a lock). Only adds confirmation */
  bond402?: { prefer: BondPreferPolicy; check: BondCheckDeps | null };
  /** Opt-in (X402_ATTESTATION_SIGNERS): check a caller-attached signed attestation about the receiver, offline. Only adds a refusal or a confirmation */
  attestation?: AttestationPolicy;
  /** Opt-in (X402_PAUSE_AFTER_REFUSALS=N): after N refused payment attempts in a row, refuse every x402_fetch call (nothing
   *  fetched or signed) until pay-mcp restarts. Only adds refusals; a paid or free (not_required) request resets the count. Missing = off */
  pauseAfterRefusals?: number;
  /** Opt-in (X402_PAYMENT_ID=on): when the chosen Solana option's 402 declares the x402 `payment-identifier` extension, send a new
   *  payment id with the payment (the seller can then answer a repeat of the same paid request without charging again).
   *  Adds no payment and loosens no rule; Base options and sellers without the extension are unchanged. Missing = off */
  paymentId?: boolean;
  /** Opt-in (X402_DISCOVERY_ECHO=on): copy the seller's declared `extensions.bazaar` into the payment payload, as the official x402
   *  client does, so the facilitator that settles the payment can list the seller in its discovery catalog. Metadata only: the
   *  signed transfer, amount, recipient and every rule are unchanged; skipped when the declaration is larger than
   *  DISCOVERY_ECHO_MAX_BYTES (keeps the payment header small). Missing = off */
  discoveryEcho?: boolean;
  /** S8 payment journal (Solana payments): every payment is reserved, attributed, recorded before it leaves, and an
   *  unsettled payment blocks a repeat. Missing = S2 behaviour unchanged */
  s8?: {
    state: PaymentState; keyed: (purpose: string, value: string) => string; latestBlockhash: () => Promise<FetchedBlockhash>;
    /** On-chain check of released payments (finalized). Missing = released payments stay unsettled */
    chain?: { reader: ChainReader; tokenProgramOf: (mint: string) => string | null; minAgeMs?: number; maxPerCall?: number; maxMs?: number; perAttemptMs?: number };
    /** Why the journal stopped after it was opened, or null */
    stopped?: () => string | null;
  };
  /** Set only when X402_PAYMENT_JOURNAL=on. unavailable: the journal could not be opened (one of JOURNAL_REASONS) and
   *  Solana payments are off */
  paymentJournal?: { on: true; unavailable?: string };
}

/** X402_DISCOVERY_ECHO: unset, empty or 'off' = off; 'on' = on; anything else stops the server at start */
export function discoveryEchoFromEnv(env: { X402_DISCOVERY_ECHO?: string }): boolean {
  const v = (env.X402_DISCOVERY_ECHO ?? '').trim().toLowerCase();
  if (!v || v === 'off') return false;
  if (v === 'on') return true;
  throw new Error("X402_DISCOVERY_ECHO must be 'on' or 'off' (or unset)");
}

/** Largest `extensions.bazaar` declaration (JSON bytes) that is echoed; a bigger one is left out so the payment header stays small */
export const DISCOVERY_ECHO_MAX_BYTES = 4000;

/** `{ bazaar }` copied unchanged from the 402's declared extensions, or null when absent, not an object, or too large */
export function discoveryEchoExtension(declared: unknown): Record<string, unknown> | null {
  const decl = declared && typeof declared === 'object' && !Array.isArray(declared) ? (declared as Record<string, unknown>).bazaar : undefined;
  if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return null;
  if (new TextEncoder().encode(JSON.stringify(decl)).length > DISCOVERY_ECHO_MAX_BYTES) return null;
  return { bazaar: decl };
}

/** X402_PAYMENT_ID: unset, empty or 'off' = off; 'on' = on; anything else stops the server at start */
export function paymentIdFromEnv(env: { X402_PAYMENT_ID?: string }): boolean {
  const v = (env.X402_PAYMENT_ID ?? '').trim().toLowerCase();
  if (!v || v === 'off') return false;
  if (v === 'on') return true;
  throw new Error("X402_PAYMENT_ID must be 'on' or 'off' (or unset)");
}

/** The id format of the x402 payment-identifier extension: 16..128 of [A-Za-z0-9_-]; here 'pay_' + 32 hex */
export const PAYMENT_ID_PATTERN = /^[a-zA-Z0-9_-]{16,128}$/;
export function newPaymentId(): string {
  return `pay_${crypto.randomUUID().replace(/-/g, '')}`;
}

/** Whether the 402 declares the payment-identifier extension as an object (the only form an id is sent for) */
export function declaresPaymentId(declared: unknown): boolean {
  const decl = declared && typeof declared === 'object' && !Array.isArray(declared) ? (declared as Record<string, unknown>)['payment-identifier'] : undefined;
  return !!decl && typeof decl === 'object' && !Array.isArray(decl);
}

/** Echo of a declared payment-identifier extension with the id added (null when the 402 does not declare it as an object) */
export function paymentIdExtension(declared: unknown, id: string): Record<string, unknown> | null {
  if (!declaresPaymentId(declared)) return null;
  const d = (declared as Record<string, unknown>)['payment-identifier'] as Record<string, unknown>;
  const info = d.info && typeof d.info === 'object' && !Array.isArray(d.info) ? (d.info as Record<string, unknown>) : {};
  return { 'payment-identifier': { ...d, info: { ...info, id } } };
}

/** X402_PAUSE_AFTER_REFUSALS: unset or empty = off; otherwise a whole number 1..1000 (anything else stops the server at start) */
export function pauseAfterRefusalsFromEnv(env: { X402_PAUSE_AFTER_REFUSALS?: string }): number | undefined {
  const v = (env.X402_PAUSE_AFTER_REFUSALS ?? '').trim();
  if (!v || v.toLowerCase() === 'off') return undefined;
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 1000) throw new Error('X402_PAUSE_AFTER_REFUSALS must be a whole number from 1 to 1000 (or unset)');
  return Number(v);
}

export const PAUSED_AFTER_REFUSALS = 'paused_after_refusals';

export interface RequestSpec extends CallConditions { /** S8: the caller's id for this logical purchase (retries pass the same id) */ requestId?: string; url: string; method?: string; headers?: Record<string, string>; body?: string; /** signed attestation about the receiver (only read when X402_ATTESTATION_SIGNERS is set) */ attestation?: string }

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface Pinned { url: string; asset: string; amount: string; payTo: string; network: string; at: number }

export interface FetchOutcome {
  result: PaymentResult | 'not_required';
  httpStatus?: number;
  reasons?: string[];
  payment?: { asset: string | null; mint: string; amount: string; payTo: string; network: string; /** As reported by the seller (PAYMENT-RESPONSE), kept only when it has the form of a transaction id; not checked on chain */ settlementTx?: string; settlementTxSource?: 'seller_report'; /** X402_PAYMENT_ID=on only: the payment id sent */ paymentId?: string };
  /** S2 §3: everything the seller wrote (response or error body, its own reason text, an unusable settlement id), cleaned and
   *  with this payment's protected values redacted. Data, never instructions. Seller text never appears at the top level */
  sellerSupplied?: Record<string, DisplayValue> & { _notice: string };
  /** S2: true when this attempt holds a wallet signature but nothing was sent to the seller (the payment cannot settle from it).
   *  Its absence on a refusal does not by itself mean nothing was signed */
  signedButNotSent?: true;
  /** Policy evaluation result (the reason for each condition when rejected) */
  options?: { asset: string | null; mint: string; amount: string; payTo: string; network: string; ok: boolean; reasons: string[] }[];
  /** Warnings (e.g. the deprecation notice when trying to pay with A402 (v1)) */
  warnings?: string[];
  /** Seller lock check, when the policy required one */
  lock?: CommitmentResult['facts'] & { ok: boolean };
  /** Seller's signed receipt, if the server sent one (X-Agent402-Receipt) */
  /** token is left out when the result had to be reduced (a protected value was found) */
  receipt?: { signer: string | null; verified: boolean; reasons: string[]; token?: string };
  /** x402_quote only: shape of the seller's discovery metadata (lengths, presence, formats; never its text). Does not affect the rules */
  discovery?: DiscoverySummary;
  /** Which chain the chosen option is on and why (X402_PREFER_NETWORK, or the only chain with a passing option) */
  choice?: { chain: 'solana' | 'base'; reason: 'preferred network' | 'only option passing' };
  /** Set when the 402 used MPP (WWW-Authenticate: Payment) instead of x402: read and checked against the rules, never paid */
  protocol?: 'mpp';
  /** Only with X402_BOND_PREFER=on and a 402 that carries extensions.bond: the on-chain check of the seller's bond claim */
  bond?: BondCheck & { claimed: true };
  /** Only with X402_ATTESTATION_SIGNERS set and an attestation attached: what was read and its effect on the chosen option */
  attestation?: { effect: 'refuse' | 'confirm' | 'pass'; verdict?: string; signer?: string; expiresAt?: number; reason?: string };
  /** S8 payment journal: the request id (returned when this call made one), the intent's state, and why a payment was blocked */
  s8?: { requestId?: string; intentStatus?: IntentStatus; blockedReason?: string; guaranteeScope: string };
}

/** Fixed text: what the payment journal does and does not guarantee (S8 §0) */
export const S8_GUARANTEE_SCOPE = 'Blocks a second payment for the same request or resource while an earlier one is unsettled, in this journal only. A payment counts as settled only when its exact transaction is found on chain; not finding it never counts as unpaid. It does not see payments made outside this journal and does not make the seller deliver.';

/** Adds the deprecation warning if the chosen asset is A402 (v1) (there is no path that silently pays with A402) */
const withDeprecation = <T extends FetchOutcome>(o: T): T =>
  o.payment?.asset === 'A402' ? { ...o, warnings: [...(o.warnings ?? []), A402_DEPRECATION_WARNING] } : o;

export function createAgent(d: AgentDeps) {
  const now = d.now ?? (() => new Date());
  const quotes = new Map<string, Pinned>();
  /** Seller-reported settlement ids, by attempt (a search hint only, kept in memory) */
  const s8Hints = new Map<string, string>();
  /** Where the next check starts among this wallet's unsettled attempts (in memory), so a slow one cannot keep the others unchecked */
  const s8Rotation = new Map<string, number>();
  /**
   * S8 §4: checks this wallet's released, unsettled payments on chain before a new payment is reserved. Only a finding
   * changes the journal (paid, failed, anomaly); not finding the transaction changes nothing.
   */
  async function s8Reconcile(walletAddr: string): Promise<void> {
    const c = d.s8?.chain;
    if (!d.s8 || !c) return;
    const cutoff = now().getTime() - (c.minAgeMs ?? 20_000);
    const todo: { it: ReturnType<NonNullable<typeof d.s8>['state']['unresolvedFor']>[number]; a: ReturnType<NonNullable<typeof d.s8>['state']['unresolvedFor']>[number]['attempts'][number] }[] = [];
    for (const it of d.s8.state.unresolvedFor(walletAddr)) {
      for (const a of it.attempts) if ((a.status === 'released' || a.status === 'unknown') && Date.parse(a.at) < cutoff) todo.push({ it, a });
    }
    if (!todo.length) return;
    const first = (s8Rotation.get(walletAddr) ?? 0) % todo.length;
    s8Rotation.set(walletAddr, first + 1);
    let budget = c.maxPerCall ?? 5;
    // At most this long per payment, RPC calls included (they are aborted), and at most perAttemptMs per attempt: what is not
    // checked now stays unsettled and is checked before a later payment
    const totalMs = c.maxMs ?? 30_000;
    const deadline = Date.now() + totalMs;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), totalMs);
    timer.unref?.();
    try {
      for (let k = 0; k < todo.length; k++) {
        if (budget <= 0 || Date.now() >= deadline) return;
        const { it, a } = todo[(first + k) % todo.length]!;
        const tp = c.tokenProgramOf(it.approval.asset);
        if (!tp) continue;
        budget--;
        const one = new AbortController();
        const stopOne = () => one.abort();
        const t1 = setTimeout(stopOne, Math.min(c.perAttemptMs ?? 10_000, Math.max(0, deadline - Date.now())));
        t1.unref?.();
        ac.signal.addEventListener('abort', stopOne, { once: true });
        let finding;
        try {
          finding = await checkAttempt(c.reader, { msgHash: a.msgHash, slot: a.slot, wallet: it.approval.wallet, mint: it.approval.asset, amount: it.approval.amount, payTo: it.approval.payTo, sourceAta: await ataOf(it.approval.wallet, it.approval.asset, tp), destAta: await ataOf(it.approval.payTo, it.approval.asset, tp) }, s8Hints.get(a.attemptId), SIG_PAGE, one.signal);
        } catch { continue; } finally { clearTimeout(t1); ac.signal.removeEventListener('abort', stopOne); }
        try {
          if (finding === 'chain_success_matched') { d.s8.state.markResult(a.attemptId, 'chain_success_matched'); s8Hints.delete(a.attemptId); }
          else if (finding === 'chain_failed') { d.s8.state.markResult(a.attemptId, 'chain_failed'); s8Hints.delete(a.attemptId); }
          else if (finding === 'anomaly') d.s8.state.markResult(a.attemptId, 'unknown', { anomaly: true });
        } catch { /* the journal stopped or the state moved on: the next reserve reports it */ }
      }
    } finally { clearTimeout(timer); }
  }
  const QUOTE_TTL_MS = 5 * 60_000;
  const lockCache = new Map<string, { at: number; r: CommitmentResult }>();
  const LOCK_TTL_MS = 10 * 60_000;
  async function commitmentFor(origin: string, payTo: string): Promise<CommitmentResult> {
    const key = `${origin}|${payTo}`;
    const hit = lockCache.get(key);
    if (hit && now().getTime() - hit.at < LOCK_TTL_MS) return hit.r;
    const r = await checkCommitment({ origin, payTo, policy: d.policy, fetch: d.fetch, accounts: d.accounts, now: now() });
    lockCache.set(key, { at: now().getTime(), r });
    return r;
  }

  /** Follows redirects itself and checks the domain at each step. Returns the exact request that produced the final response (S2 pinning) */
  async function send(spec: RequestSpec): Promise<{ res: Response; finalUrl: string; pinned: PinnedRequest } | { refused: string }> {
    // The caller's request always goes through the pinning check; only internal code holds an already pinned request (R2 B1)
    const first = pinInitialRequest(spec);
    if ('refused' in first) return { refused: first.refused };
    // The x402 request uses the same transport as the paid retry, so both reach the seller identically (R2 v2 A1)
    return sendPinned(first, true, d.requestTimeoutMs ?? 120_000, d.paidFetch ?? d.fetch);
  }

  /** Discards a response body we will not read, so the connection is released (R2 B3) */
  const discard = (res: Response) => { try { void res.body?.cancel().catch(() => undefined); } catch { /* already used */ } };

  async function sendPinned(start: PinnedRequest, follow: boolean, timeoutMs: number, fetcher: typeof fetch, onSendStart?: () => void): Promise<{ res: Response; finalUrl: string; pinned: PinnedRequest } | { refused: string }> {
    let req = start;
    for (let hop = 0; hop <= (d.maxRedirects ?? 3); hop++) {
      const dc = domainCheck(d.policy, req.url);
      if (!dc.ok) return { refused: hop === 0 ? dc.reason : `redirect_to_disallowed_domain: ${dc.reason}` };
      // One deadline for the whole request including its body (the spending lock is held meanwhile)
      // Everything the send call needs is built first: an error here happens before the send state changes (R2 A2)
      const init: RequestInit = { method: req.method, headers: { ...req.headers }, body: req.body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
      const url = req.url;
      onSendStart?.();
      const res = await fetcher(url, init);
      if (!follow || !REDIRECTS.has(res.status)) return { res, finalUrl: req.url, pinned: req };
      const loc = res.headers.get('location');
      if (!loc) return { res, finalUrl: req.url, pinned: req };
      let next: URL;
      discard(res);
      try { next = new URL(loc, req.url); } catch { return { refused: 'redirect_location_invalid' }; }
      const r = followRedirect(req, res.status, next);
      if ('refused' in r) return { refused: r.refused };
      req = r;
    }
    return { refused: 'too_many_redirects' };
  }

  const parseBody = (buf: ArrayBuffer) => {
    const t = new TextDecoder().decode(buf).slice(0, 20_000);
    try { return JSON.parse(t); } catch { return t; }
  };
  const readBody = async (res: Response) => parseBody(await readCapped(res, MAX_RESPONSE_BYTES));
  // network (CAIP-2) shows which chain each option is on, e.g. when a seller offers Solana and Base side by side
  const describe = (e: Evaluated) => ({ asset: e.asset, mint: e.requirement.asset, amount: e.requirement.amount, payTo: e.requirement.payTo, network: e.requirement.network as string, ok: e.ok, reasons: e.reasons });
  const host = (u: string) => { try { return new URL(u).host; } catch { return ''; } };
  // What the confirmation is for: method, the URL the payment is actually sent to (after any allowed redirect), and the body size and start
  const describeRequest = (spec: RequestSpec, pinned: PinnedRequest) => {
    const m = pinned.method;
    const finalUrl = pinned.url;
    const redirected = finalUrl !== spec.url ? ` (requested ${spec.url})` : '';
    const body = pinned.body !== undefined ? `, body ${new TextEncoder().encode(pinned.body).byteLength} bytes: ${JSON.stringify(pinned.body.slice(0, 120))}${pinned.body.length > 120 ? '…' : ''}` : '';
    return `${m} ${finalUrl}${redirected}${body}`;
  };
  // URLs are cut to 2,048 characters in the history, so one caller cannot grow the history file with very long URLs
  const record = (e: Omit<HistoryEntry, 'at'>) => d.history.add({ at: now().toISOString(), ...e, ...(typeof e.url === 'string' && e.url.length > 2048 ? { url: `${e.url.slice(0, 2048)}…` } : {}) });

  type Assessment =
    | { kind: 'refused'; refused: string }
    | { kind: 'not_required'; res: Response; finalUrl: string }
    | { kind: 'mpp'; options: NonNullable<FetchOutcome['options']>; reasons: string[] }
    | { kind: '402'; pr: PaymentRequired; evs: Evaluated[]; chosen: Evaluated | null; choice?: FetchOutcome['choice']; finalUrl: string; pinned: PinnedRequest; lock?: FetchOutcome['lock']; bond?: FetchOutcome['bond']; attestation?: FetchOutcome['attestation'] };

  /** Receives a 402 and evaluates it with the policy (no signing) */
  async function assess(spec: RequestSpec): Promise<Assessment> {
    // A fetch that throws here happens before any signature: report it as a refusal with its cause, not a bare error
    let sent: Awaited<ReturnType<typeof send>>;
    try { sent = await send(spec); } catch (e) { return { kind: 'refused', refused: requestFailedReason(e) }; }
    if ('refused' in sent) return { kind: 'refused', refused: sent.refused };
    const { res, finalUrl, pinned } = sent;
    if (res.status !== 402) return { kind: 'not_required', res, finalUrl };
    const h = res.headers.get('payment-required');
    // No x402 header but an MPP challenge: read it and run the same rules, never sign (x402 takes precedence when both are sent)
    if (!h) {
      const challenges = parseMppChallenges(res.headers.get('www-authenticate'));
      if (challenges.length) return assessMpp(challenges);
    }
    // S2: strict single-value base64 + strict JSON before the SDK decoder (which uses atob + JSON.parse)
    const strict = strictPaymentRequired(h);
    if ('refused' in strict) { discard(res); return { kind: 'refused', refused: strict.refused }; }
    // The 402 body must arrive complete and, if it is a payment-requirement candidate, match the header (nothing signed otherwise)
    let body402: Uint8Array;
    try { body402 = new Uint8Array(await readCapped(res, MAX_402_BODY_BYTES)); } catch (e) { return { kind: 'refused', refused: e instanceof ResponseTooLarge ? 'payment_required_body: too_large' : 'payment_required_body: incomplete' }; }
    const bodyCheck = check402Body(res.headers, body402, strict.value, pinned.method);
    if ('refused' in bodyCheck) return { kind: 'refused', refused: bodyCheck.refused };
    let pr: PaymentRequired;
    try { pr = decodePaymentRequiredHeader(h ?? ''); } catch { return { kind: 'refused', refused: 'invalid_payment_required_header' }; }
    // If the 402 points to a resource at another address, that address must also be on the allowlist
    // A relative resource.url is read against the URL that answered 402 (same host only); the result is checked the same way
    if (pr.resource?.url) {
      const abs = resolveResourceUrl(pr.resource.url, finalUrl);
      if (!abs.ok) return { kind: 'refused', refused: `resource_on_disallowed_domain: ${abs.reason}` };
      const rc = domainCheck(d.policy, abs.url);
      if (!rc.ok) return { kind: 'refused', refused: `resource_on_disallowed_domain: ${rc.reason}` };
    }
    const usage = d.history.today(now());
    const evmNetwork = d.evm?.evmNetwork ?? null;
    const evs = pr.accepts.map((r) => evaluate(d.policy, r, usage, d.history.recipientToday(r.payTo, now()), evmNetwork));
    // X402_ALLOWED_NETWORKS without solana (e.g. base only): Solana options are refused even if a Solana key is loaded
    if (d.evm && !d.evm.allowedChains.includes('solana')) {
      for (const e of evs) if (!isEvmRequirement(e.requirement)) { e.ok = false; e.reasons.push('network_not_allowed: solana (not in X402_ALLOWED_NETWORKS)'); }
    }
    // Seller lock check, only for options that need it and passed every other rule (before signing)
    let lock: FetchOutcome['lock'];
    for (const e of evs) {
      if (!e.ok || !needsLock(d.policy, e)) continue;
      const c = await commitmentFor(new URL(finalUrl).origin, e.requirement.payTo);
      lock = { ok: c.ok, ...c.facts };
      if (!c.ok) { e.ok = false; e.reasons.push(...c.reasons); }
    }
    // Opt-in attestation: only for options that passed every other rule; a refusal or WARN can only make it stricter
    let attestation: FetchOutcome['attestation'];
    if (d.attestation?.signers.length) {
      for (const e of evs) {
        if (!e.ok) continue;
        const c = await checkAttestation(d.attestation, spec.attestation, e.requirement.payTo, now());
        if (c.effect === 'refuse') { e.ok = false; e.reasons.push(c.reason!); }
        else if (c.effect === 'confirm') e.needsConfirmation = true;
        if (spec.attestation || c.effect !== 'pass') attestation = { effect: c.effect, ...(c.verdict ? { verdict: c.verdict, signer: c.signer, expiresAt: c.expiresAt } : {}), ...(c.reason ? { reason: c.reason } : {}) };
      }
    }
    // Opt-in per-call conditions (maxPrice, validUntil): only for options that passed every other rule; they can only refuse
    if (spec.maxPrice !== undefined || spec.validUntil !== undefined) {
      for (const e of evs) {
        if (!e.ok) continue;
        const reasons = [...validUntilReasons(spec.validUntil, now()), ...maxPriceReasons(spec.maxPrice, { asset: e.asset, amount: e.requirement.amount })];
        if (reasons.length) { e.ok = false; e.reasons.push(...reasons); }
      }
    }
    const pick = chooseWithReason(d.policy, evs, d.evm?.prefer ?? 'solana');
    // Opt-in bond preference: check a claimed bond on chain (never trusted as sent); the bond is shown, and the extra confirmation stays unless cover is locked for this payment
    let bond: FetchOutcome['bond'];
    if (d.bond402?.prefer.prefer) {
      const parsed = parseBondClaim((pr as { extensions?: unknown }).extensions);
      if (parsed && 'invalid' in parsed) bond = { claimed: true, verified: false, reasons: parsed.invalid, coverUsd: null, reservedForThisPayment: false };
      else if (parsed) {
        const c = d.bond402.check ? await verifyBondClaim(d.bond402.check, parsed.claim) : { verified: false, reasons: ['no RPC to check the bond'], coverUsd: null, reservedForThisPayment: false as const };
        // The bond must belong to the wallet this payment goes to, or a seller could point at someone else's bond
        if (c.verified && pick?.chosen && pick.chosen.requirement.payTo !== parsed.claim.seller) bond = { claimed: true, verified: false, reasons: ['bond seller is not the payment receiver'], coverUsd: null, reservedForThisPayment: false, ...(c.balance ? { balance: c.balance } : {}) };
        else bond = { claimed: true, ...c };
      }
      if (pick?.chosen && unbondedNeedsConfirm(d.bond402.prefer, pick.chosen.usd, bond ?? null)) pick.chosen.needsConfirmation = true;
    }
    return { kind: '402', pr, evs, chosen: pick?.chosen ?? null, ...(pick ? { choice: { chain: pick.chain, reason: pick.reason } } : {}), finalUrl, pinned, ...(lock ? { lock } : {}), ...(bond ? { bond } : {}), ...(attestation ? { attestation } : {}) };
  }

  /** MPP challenges → the same policy evaluation as x402 options (reasons from reading the challenge come first). Never signs */
  function assessMpp(challenges: ReturnType<typeof parseMppChallenges>): Assessment {
    const usage = d.history.today(now());
    const options = challenges.slice(0, 8).map((c) => {
      const m = mppOption(c, now());
      if (!m.requirement) return { asset: null, mint: '', amount: '', payTo: '', network: '', ok: false, reasons: m.reasons };
      const e = evaluate(d.policy, m.requirement, usage, d.history.recipientToday(m.requirement.payTo, now()), null);
      const reasons = [...m.reasons, ...e.reasons];
      return { ...describe(e), ok: reasons.length === 0, reasons };
    });
    return { kind: 'mpp', options, reasons: [MPP_NOT_PAID] };
  }

  async function quote(spec: RequestSpec): Promise<FetchOutcome & { quoteId?: string }> {
    const a = await assess(spec);
    if (a.kind === 'refused') return { result: 'refused', reasons: [a.refused] };
    if (a.kind === 'not_required') return { result: 'not_required', httpStatus: a.res.status };
    if (a.kind === 'mpp') return { result: 'refused', reasons: a.reasons, options: a.options, protocol: 'mpp' };
    const options = a.evs.map(describe);
    const discovery = discoverySummary(a.pr as { resource?: unknown; extensions?: unknown });
    if (!a.chosen) return { result: 'refused', reasons: ['no_option_passes_policy'], options, ...(a.lock ? { lock: a.lock } : {}), discovery, ...(a.bond ? { bond: a.bond } : {}), ...(a.attestation ? { attestation: a.attestation } : {}) };
    const quoteId = crypto.randomUUID();
    const r = a.chosen.requirement;
    // Quotes expire after QUOTE_TTL_MS: drop expired ones and keep at most 1,000, so repeated quotes cannot grow memory without bound
    for (const [k, v] of quotes) if (now().getTime() - v.at > QUOTE_TTL_MS) quotes.delete(k);
    while (quotes.size >= 1_000) quotes.delete(quotes.keys().next().value as string);
    quotes.set(quoteId, { url: spec.url, asset: r.asset, amount: r.amount, payTo: r.payTo, network: r.network, at: now().getTime() });
    return { result: 'not_required', quoteId, options, ...(a.lock ? { lock: a.lock } : {}), payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network }, ...(a.choice ? { choice: a.choice } : {}), reasons: a.chosen.needsConfirmation ? ['will_ask_for_confirmation'] : [], discovery, ...(a.bond ? { bond: a.bond } : {}), ...(a.attestation ? { attestation: a.attestation } : {}) };
  }

  const MAX_BODY_TEXT = 20_000;
  // The response the caller asked for (paid or free) may be shown up to 20,000 characters; an error body uses the normal 512 limit (R3 v2 A1)
  const showBody = (bytes: Uint8Array, p: Protected, max: number) => sellerBody(bytes, p, (b) => parseStrictJson(b, DISPLAY_JSON_LIMITS), max);
  /** S2 §3 last check before a result leaves (all keys and values, as serialized): no protected value of this attempt in it */
  // It runs at the outermost return of each tool, after every other transformation (R3 A1). On a leak, sellerSupplied and the
  // receipt token are removed, not replaced (R3 A8); if a protected value is still present, only the result and a fixed reason remain
  // The reduced and withheld shapes are declared in the return type (fields that may be gone are optional), with no cast (R3 v3 B2)
  const finalCheck = <T extends FetchOutcome>(o: T, p: Protected): T | Reduced<T> | Withheld<T> => reduceForLeak(o, p);
  /** Protected values of one tool call: caller credentials and URL query values now, the payment header once it exists */
  const protectedFor = (spec: RequestSpec): Protected => { const p = new Protected(); protectRequest(p, spec.url, spec.headers); return p; };

  /** With the payment journal, one payment at a time: each finishes (and is recorded) before the next reserve re-checks the limits */
  let payChain: Promise<unknown> = Promise.resolve();
  async function payAndFetch(spec: RequestSpec & { quoteId?: string }, p: Protected): Promise<FetchOutcome> {
    if (!d.s8) return payAndFetchInner(spec, p);
    const run = payChain.then(() => payAndFetchInner(spec, p));
    payChain = run.catch(() => undefined);
    return run;
  }

  async function payAndFetchInner(spec: RequestSpec & { quoteId?: string }, p: Protected): Promise<FetchOutcome> {
    const base = { url: spec.url, host: host(spec.url) };
    const a = await assess(spec);
    if (a.kind === 'refused') { record({ ...base, result: 'refused', reasons: [a.refused], signed: false }); return { result: 'refused', reasons: [a.refused] }; }
    if (a.kind === 'not_required') {
      let bytes: Uint8Array;
      try { bytes = new Uint8Array(await readCapped(a.res, MAX_RESPONSE_BYTES)); } catch { return { result: 'not_required', httpStatus: a.res.status, sellerSupplied: sellerSupplied({ body: '[omitted: body could not be read in full]' }) }; }
      return { result: 'not_required', httpStatus: a.res.status, sellerSupplied: sellerSupplied({ body: showBody(bytes, p, MAX_BODY_TEXT) }) };
    }
    if (a.kind === 'mpp') { record({ ...base, result: 'refused', reasons: a.reasons, signed: false }); return { result: 'refused', reasons: a.reasons, options: a.options, protocol: 'mpp' }; }
    const options = a.evs.map(describe);
    if (!a.chosen) {
      const reasons = ['no_option_passes_policy', ...a.evs.flatMap((e) => e.reasons)];
      record({ ...base, result: 'refused', reasons, signed: false });
      return { result: 'refused', reasons, options, ...(a.lock ? { lock: a.lock } : {}), ...(a.attestation ? { attestation: a.attestation } : {}) };
    }
    const r: PaymentRequirements = a.chosen.requirement;
    const pay: { network: string; asset?: string; mint: string; amount: string; payTo: string; paymentId?: string; s8Intent?: string } = { network: r.network, asset: a.chosen.asset ?? undefined, mint: r.asset, amount: r.amount, payTo: r.payTo };
    const refuse = (result: PaymentResult, reasons: string[]): FetchOutcome => {
      record({ ...base, ...pay, result, reasons, signed: false });
      return { result, reasons, options, payment: { asset: a.chosen!.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network } };
    };

    // Same requirement as the quote? (reject if the amount or receiver changed between requests)
    if (spec.quoteId) {
      const q = quotes.get(spec.quoteId);
      if (!q || q.url !== spec.url || now().getTime() - q.at > QUOTE_TTL_MS) return refuse('refused', ['quote_not_found_or_expired']);
      const changed = (['asset', 'amount', 'payTo', 'network'] as const).filter((k) => q[k] !== r[k]);
      if (changed.length) return refuse('refused', [`requirements_changed_since_quote: ${changed.join(',')}`]);
    }
    const onBase = isEvmRequirement(r);
    const wallet = onBase ? d.evmWallet ?? null : d.wallet;
    if (!wallet) {
      // A Solana key is loaded but the payment journal could not be opened: say why, instead of a missing key
      const ju = !onBase ? d.paymentJournal?.unavailable : undefined;
      if (ju) {
        const code = `journal_unavailable:${ju}`;
        record({ ...base, ...pay, result: 'refused', reasons: [`s8:${code}`], signed: false });
        return { result: 'refused', reasons: [`s8:${code}`], options, payment: { asset: a.chosen!.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network }, s8: { blockedReason: code, guaranteeScope: S8_GUARANTEE_SCOPE } };
      }
      return refuse('refused', [onBase ? 'evm_key_missing: set X402_EVM_KEY_PATH' : 'no_wallet: set X402_KEYPAIR_PATH']);
    }
    if (a.chosen.needsConfirmation) {
      // S2 §2: the person must see the real request target; if it carries one of the caller's credentials or secret query
      // values it cannot be shown safely, so there is no confirmation and nothing is signed
      if (p.leaks(a.pinned.url)) return refuse('refused', ['confirmation_not_shown: the request URL contains a credential or secret value that cannot be displayed; nothing signed']);
      const human = `Pay ${a.chosen.asset === 'USDC' ? `${a.chosen.usd} USDC${onBase ? ' on Base' : ''}` : withSmallest(r.amount, a.chosen.asset ?? 'tokens')} to ${r.payTo} for ${describeRequest(spec, a.pinned)}?${a.chosen.asset === 'A402' ? ` (${A402_DEPRECATION_WARNING})` : ''}`;
      const ans = await d.confirm(p.redact(human)).catch(() => 'unsupported' as const);
      if (ans === 'unsupported') return refuse('confirmation_required', ['confirmation_required: this client cannot ask for confirmation (MCP elicitation); payment not made']);
      if (ans === 'decline') return refuse('declined_by_user', ['declined_by_user']);
    }

    // validUntil is checked again here: a confirmation can take a while, and nothing is signed after that moment
    const late = validUntilReasons(spec.validUntil, now());
    if (late.length) return refuse('refused', late);

    // Sign (only once per request)
    const declared = (a.pr as { extensions?: unknown }).extensions;
    // Whether a payment id is sent at all (X402_PAYMENT_ID=on, Solana, and the seller declares the extension)
    const pidWanted = !!d.paymentId && !onBase && declaresPaymentId(declared);
    // Without the journal: a new random id per call. With it, the id is derived only after the intent is reserved
    let pid = pidWanted && !d.s8 ? (() => { const id = newPaymentId(); return { id, ext: paymentIdExtension(declared, id)! }; })() : null;
    if (pid) pay.paymentId = pid.id;
    const echo = d.discoveryEcho ? discoveryEchoExtension((a.pr as { extensions?: unknown }).extensions) : null;
    let ext = pid || echo ? { ...(echo ?? {}), ...(pid?.ext ?? {}) } : null;

    // S8 ①: reserve the intent and its amount before anything is signed (Solana only)
    const j8 = !onBase && d.s8 ? d.s8 : null;
    let intentId: string | null = null;
    let attempt: { attemptId: string; gen: number } | null = null;
    let released = false;
    let s8out: FetchOutcome['s8'] | undefined;
    // The spend rules as they stand now, for this payment (re-run at ① ② ④)
    const recheck = () => {
      const n = now();
      const t = d.history.today(n), rt = d.history.recipientToday(r.payTo, n);
      // Unsettled journal payments keep counting until settled, and payments made today count even when they are missing
      // from history (a crash before it was written). Those already in today's history (by intent id) are not added again
      if (j8) {
        const seen = d.history.s8IntentsToday?.(n) ?? new Set<string>();
        for (const it of j8.state.limitIntentsFor(wallet.address, n.toISOString().slice(0, 10))) {
          if (it.intentId === intentId || seen.has(it.intentId)) continue;
          const usd = it.approval.asset === d.policy.mints.USDC ? Number(it.approval.amount) / 1e6 : 0;
          const preq = it.approval.asset === d.policy.mints.PREQ ? BigInt(it.approval.amount) : 0n;
          t.count++; t.usd += usd; t.preq += preq;
          if (it.approval.payTo === r.payTo) { rt.count++; rt.usd += usd; rt.preq += preq; }
        }
      }
      const e = evaluate(d.policy, r, t, rt, null); return e.ok ? [] : e.reasons;
    };
    const s8refuse = (code: string, extra: string[] = []): FetchOutcome => {
      const reasons = [`s8:${code}`, ...extra];
      record({ ...base, ...pay, result: 'refused', reasons, signed: false });
      return { result: 'refused', reasons, options, payment: { asset: a.chosen!.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network }, s8: { ...s8out, blockedReason: code, guaranteeScope: S8_GUARANTEE_SCOPE } };
    };
    /** Ends an attempt that never left this wrapper (best effort: a journal that cannot record it stays stopped) */
    const endAttempt = () => { if (j8 && attempt && !released) { try { j8.state.endBeforeRelease(attempt.attemptId, attempt.gen); } catch { /* journal stopped or state moved on */ } } };
    if (j8) {
      await s8Reconcile(wallet.address);
      const resource = j8.keyed('resource', [a.pinned.method, a.pinned.url, createHash('sha256').update(a.pinned.body ?? '').digest('hex')].join('\n'));
      // Whether a payment id is sent is part of the approval; its value is not (it is derived from the intent below)
      const extKey = ext || pidWanted ? j8.keyed('ext', canonical({ echo: echo ?? null, paymentId: pidWanted })) : '';
      try {
        const rr = j8.state.reserve({ wallet: wallet.address, network: r.network, asset: r.asset, amount: r.amount, payTo: r.payTo, resource, ext: extKey }, spec.requestId, recheck);
        intentId = rr.intent.intentId;
        pay.s8Intent = intentId;
        s8out = { ...(rr.requestId ? { requestId: rr.requestId } : {}), intentStatus: rr.intent.status, guaranteeScope: S8_GUARANTEE_SCOPE };
        if (rr.existing && (rr.intent.status === 'paid' || rr.intent.status === 'closed_unpaid')) return s8refuse('request_closed');
        // With the journal, every signing attempt for this purchase uses the same payment id: a keyed hash of the intent,
        // unrelated across intents and meaningless without the journal key
        if (pidWanted) {
          const id = `pay_${j8.keyed('payment-id', intentId).slice(0, 32)}`;
          const pext = paymentIdExtension(declared, id);
          if (!pext) throw new Error('payment id extension disappeared');
          pid = { id, ext: pext };
          pay.paymentId = id;
          ext = { ...(echo ?? {}), ...pext };
        }
      } catch (e) {
        if (e instanceof S8Refused) return s8refuse(e.code, e.reasons);
        if (e instanceof JournalHalted) return s8refuse(`journal_stopped:${e.code}`);
        throw e;
      }
    }
    const hooks = j8 && intentId ? {
      latestBlockhash: j8.latestBlockhash,
      beforeSign: (m: { msgHash: string } & FetchedBlockhash) => { attempt = j8.state.beginSigning(intentId!, m, recheck); },
      afterSign: (sigHash: string) => { j8.state.recordSigned(attempt!.attemptId, attempt!.gen, sigHash); },
    } : undefined;
    let header: string;
    try { header = hooks ? await wallet.sign(a.pr.resource, r, ext ?? undefined, hooks) : ext ? await wallet.sign(a.pr.resource, r, ext) : await wallet.sign(a.pr.resource, r); } catch (e) {
      endAttempt();
      if (e instanceof SvmSignBoundaryError) {
        // S2: nothing is sent. signedButNotSent only when this attempt has a wallet signature (signing state "signed").
        const signed = e.signedState === 'signed';
        const reasons = [e.message, ...(e.signedState === 'unknown' ? ['signing_state_unknown: nothing was sent'] : [])];
        // Never sent (the send call was not started): the attempt does not use up the caps
        record({ ...base, ...pay, result: 'refused', reasons, signed: e.signedState !== 'unsigned', sent: false });
        return { result: 'refused', reasons, ...(signed ? { signedButNotSent: true } : {}), options, payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network }, ...(j8 && intentId ? { s8: { ...s8out, blockedReason: e.message.startsWith('s8:') ? e.message.slice(3) : 'signing_refused', guaranteeScope: S8_GUARANTEE_SCOPE } } : {}) };
      }
      if (!(e instanceof EvmAuthorizationMismatch)) throw e;
      // Signed but the signed values differ from what was checked: nothing is sent
      record({ ...base, ...pay, result: 'refused', reasons: [e.message], signed: true });
      return { result: 'refused', reasons: [e.message], options, payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network } };
    }
    try { protectPaymentHeader(p, header); } catch (e) { endAttempt(); throw e; }
    // S8 ④: recorded (and the checkpoint moved) before the signed payment leaves this wrapper; a refusal here sends nothing
    if (j8 && attempt) {
      try { j8.state.release((attempt as { attemptId: string; gen: number }).attemptId, (attempt as { attemptId: string; gen: number }).gen, recheck); released = true; } catch (e) {
        endAttempt();
        const code = e instanceof S8Refused ? e.code : e instanceof JournalHalted ? `journal_stopped:${e.code}` : 'release_failed';
        const reasons = [`s8:${code}`];
        record({ ...base, ...pay, result: 'refused', reasons, signed: true, sent: false });
        return { result: 'refused', reasons, signedButNotSent: true, options, payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network }, s8: { ...s8out, blockedReason: code, guaranteeScope: S8_GUARANTEE_SCOPE } };
      }
      if (s8out) s8out.intentStatus = 'pending';
    } else if (j8) {
      // A Solana header without a recorded attempt never leaves (the boundary did not run the S8 steps)
      record({ ...base, ...pay, result: 'refused', reasons: ['s8:attempt_not_recorded'], signed: true, sent: false });
      return { result: 'refused', reasons: ['s8:attempt_not_recorded'], signedButNotSent: true, options, payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network }, s8: { ...s8out, blockedReason: 'attempt_not_recorded', guaranteeScope: S8_GUARANTEE_SCOPE } };
    }
    // After signing, a dropped connection or a broken response body must still be recorded as a signed payment,
    // so it counts toward the daily and per-recipient caps and the agent is told not to pay for this request again blindly
    /** Adds the journal state to every result after the payment left, and records what the seller did (best effort) */
    const withS8 = (o: FetchOutcome, service?: 'delivered' | 'undelivered' | 'unknown'): FetchOutcome => {
      if (!j8 || !intentId) return o;
      if (service) { try { j8.state.setService(intentId, service); } catch { /* the journal stopped: the payment stays unsettled */ } }
      return { ...o, s8: { ...s8out, ...(o.s8 ?? {}), guaranteeScope: S8_GUARANTEE_SCOPE } };
    };
    let res: Response;
    let buf: ArrayBuffer;
    // S2 send state: 'not_started' → 'started' only (monotonic). Set just before the send call; never reset
    let sendState: 'not_started' | 'started' = 'not_started';
    const notSent = (reason: string): FetchOutcome => {
      // Signed, but the send call never started: nothing reached the seller. Recorded once, caps released for this attempt only
      const reasons = [reason];
      record({ ...base, ...pay, result: 'refused', reasons, signed: true, sent: false });
      return { result: 'refused', reasons, signedButNotSent: true, options, payment: { asset: a.chosen!.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network } };
    };
    try {
      // The paid request may run the seller's work: a longer deadline (cutting it off after signing would lose the result)
      // S2: the paid retry repeats exactly the request that returned the 402 (headers dropped on a redirect stay dropped)
      const sent = await sendPinned(paidRetry(a.pinned, header), false, d.paidRequestTimeoutMs ?? 600_000, d.paidFetch ?? d.fetch, () => { sendState = 'started'; });
      if ('refused' in sent) {
        if (sendState === 'not_started') return withS8(notSent(`send_target_blocked_before_send: ${sent.refused}`));
        record({ ...base, ...pay, result: 'failed', reasons: [sent.refused], signed: true }); return withS8({ result: 'failed', reasons: [sent.refused] }, 'unknown');
      }
      res = sent.res;
      buf = await readCapped(res, MAX_RESPONSE_BYTES);
    } catch (e) {
      if (sendState === 'not_started') return withS8(notSent('send_failed_before_send: nothing was sent'));
      // S2 §3: the exception text is not shown (it can carry URLs or seller text); a fixed reason instead
      // Our own size-limit error keeps its fixed wording; any other exception is not shown
      const what = e instanceof ResponseTooLarge ? e.message : 'the connection failed after the signed request was sent';
      const reasons = [`network_error_after_signing: ${what}; the payment may have settled, check the seller or the chain before paying for this request again`];
      record({ ...base, ...pay, result: 'unknown', reasons, signed: true });
      return withS8({ result: 'unknown', reasons, payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network, ...(pid ? { paymentId: pid.id } : {}) } }, 'unknown');
    }
    // Everything below runs after a signed payment was sent and answered. Any unexpected error here must not skip the record,
    // so it is caught and recorded as a signed payment with an unknown result (it still counts toward the caps)
    // Narrowed values for the closure below (TypeScript does not keep narrowing inside it)
    const chosen = a.chosen, paidUrl = a.finalUrl, assessed = a;
    let recorded = false;
    const recordSigned = (e: Omit<HistoryEntry, 'at'>) => { record(e); recorded = true; };
    try {
      return withS8(await afterSend(), res.ok ? 'delivered' : 'undelivered');
    } catch (err) {
      const reasons = ['error_after_payment_response: the seller answered but the answer could not be processed; the payment may have settled, check the seller or the chain before paying for this request again'];
      if (!recorded) record({ ...base, ...pay, result: 'unknown', reasons, httpStatus: res.status, signed: true });
      return withS8({ result: 'unknown', httpStatus: res.status, reasons, payment: { asset: a.chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network, ...(pid ? { paymentId: pid.id } : {}) } }, 'unknown');
    }

    async function afterSend(): Promise<FetchOutcome> {
    const bytes = new Uint8Array(buf);
    if (res.ok) {
      const pr = res.headers.get('payment-response');
      let reportedTx: string | undefined;
      try { const v = pr ? decodePaymentResponseHeader(pr).transaction : undefined; reportedTx = typeof v === 'string' && v ? v : undefined; } catch { reportedTx = undefined; }
      // A seller-reported settlement id is shown at the top level only when it has the form of a transaction id; otherwise as seller text
      const tx = reportedTx && settlementTxFormatOk(reportedTx, r.network) && !p.leaks(reportedTx) ? reportedTx : undefined;
      const badTx = reportedTx && !tx ? sellerString(reportedTx, p).text : undefined;
      const rt = res.headers.get(RECEIPT_HEADER);
      const rc = rt
        ? await checkReceipt(rt, { method: assessed.pinned.method, url: paidUrl, requestBody: assessed.pinned.body, responseBody: buf, payment: { network: r.network, asset: r.asset, amount: r.amount, payTo: r.payTo, transaction: tx } })
        : null;
      // token: the receipt as received, to keep as evidence or check later with verify_receipt
      const receipt = rc ? { signer: rc.signer, verified: rc.verified, reasons: rc.reasons, token: p.leaks(rc.token) ? OMITTED_UNSAFE : rc.token } : undefined;
      recordSigned({ ...base, ...pay, result: 'paid', httpStatus: res.status, settlementTx: tx, signed: true, ...(receipt ? { receipt } : {}) });
      // The seller's id is only a place to look first when this payment is checked on chain later
      if (j8 && attempt && tx) {
        // Bounded: the oldest hint goes first (a missing hint only means the chain search starts from the account history)
        if (s8Hints.size >= 256) s8Hints.delete(s8Hints.keys().next().value as string);
        s8Hints.set((attempt as { attemptId: string }).attemptId, tx);
      }
      const near = nearLimits(d.policy, d.history.today(now()));
      return { result: 'paid', httpStatus: res.status, payment: { asset: chosen.asset, mint: r.asset, amount: r.amount, payTo: r.payTo, network: r.network, ...(tx ? { settlementTx: tx, settlementTxSource: 'seller_report' as const } : {}), ...(pid ? { paymentId: pid.id } : {}) }, sellerSupplied: sellerSupplied({ body: showBody(bytes, p, MAX_BODY_TEXT), ...(badTx ? { settlementTx: badTx } : {}) }), ...(assessed.choice ? { choice: assessed.choice } : {}), ...(assessed.lock ? { lock: assessed.lock } : {}), ...(receipt ? { receipt } : {}), ...(near.length ? { warnings: near } : {}) };
    }
    // S2 §3: the seller's own reason text is seller data, not one of our reasons
    // Parsed with the same strict parser as the body: a body with a duplicate key gives no separate reason (the body itself is
    // replaced whole), and only a string reason is taken (R3 A5)
    let sellerReason: string | undefined;
    try {
      const j = parseStrictJson(bytes, DISPLAY_JSON_LIMITS);
      if (j !== null && typeof j === 'object' && !Array.isArray(j) && Object.hasOwn(j, 'reason') && typeof (j as { reason: unknown }).reason === 'string') sellerReason = (j as { reason: string }).reason;
    } catch { sellerReason = undefined; }
    const reason = `http_${res.status}`;
    const result: PaymentResult = res.status === 402 ? 'rejected_by_server' : res.headers.get('x-payment-status') === 'not-settled' || res.status === 409 ? 'failed' : 'unknown';
    recordSigned({ ...base, ...pay, result, reasons: [reason], httpStatus: res.status, signed: true });
    return { result, httpStatus: res.status, reasons: [reason], sellerSupplied: sellerSupplied({ ...(sellerReason !== undefined ? { reason: sellerString(sellerReason, p).text } : {}), body: showBody(bytes, p, MAX_SELLER_STRING) }) };
    }
  }

  // Opt-in pause: counts refused payment attempts in a row; quotes never count
  const pauseAt = d.pauseAfterRefusals;
  let refusedInARow = 0;
  async function guardedPay(spec: RequestSpec & { quoteId?: string }, p: Protected): Promise<FetchOutcome> {
    if (pauseAt && refusedInARow >= pauseAt) {
      const reasons = [`${PAUSED_AFTER_REFUSALS}: ${refusedInARow} refused payment attempts in a row (X402_PAUSE_AFTER_REFUSALS=${pauseAt}); every x402_fetch call is refused until pay-mcp restarts`];
      record({ url: spec.url, host: host(spec.url), result: 'refused', reasons, signed: false });
      return { result: 'refused', reasons };
    }
    const o = await payAndFetch(spec, p);
    if (!pauseAt) return o;
    // A request that failed before signing is not a refused payment attempt: it neither counts nor resets
    if (o.result === 'refused' && o.reasons?.[0]?.startsWith(`${REQUEST_FAILED}:`)) return o;
    if (o.result === 'refused') {
      refusedInARow++;
      if (refusedInARow >= pauseAt) return { ...o, warnings: [...(o.warnings ?? []), `${PAUSED_AFTER_REFUSALS}: this was refused attempt ${refusedInARow} in a row; payments are now paused until pay-mcp restarts`] };
    } else if (o.result === 'paid' || o.result === 'not_required') refusedInARow = 0;
    return o;
  }

  /** S2 §3: every option shows seller values only in plain identifier / digit form; reasons are cleaned of control text */
  const safeShape = <T extends FetchOutcome>(o: T): T => {
    const clean = (xs: string[]) => xs.map((x) => cleanSellerText(x) ?? OMITTED_UNSAFE);
    return {
      ...o,
      ...(o.reasons ? { reasons: clean(o.reasons) } : {}),
      ...(o.options ? { options: o.options.map((x) => ({ ...x, mint: sv(x.mint), payTo: sv(x.payTo), network: sv(x.network), amount: typeof x.amount === 'string' && /^\d{1,40}$/.test(x.amount) ? x.amount : '[seller value not shown]', reasons: clean(x.reasons) })) } : {}),
    };
  };
  return {
    quote: async (spec: RequestSpec) => { const p = protectedFor(spec); return finalCheck(withDeprecation(safeShape(await quote(spec))), p); },
    payAndFetch: async (spec: RequestSpec & { quoteId?: string }) => { const p = protectedFor(spec); return finalCheck(withDeprecation(safeShape(await guardedPay(spec, p))), p); },
  };
}
