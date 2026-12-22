// S8 payment intents and attempts on top of the payment journal (s8-journal.ts).
// One process holds the journal lock, and every check-and-record below runs synchronously (no await between the
// check and the journal write), so each transition is exclusive: compare the current state with what the caller
// expects, then record. Nothing here sends a payment; the payment path calls these steps in order:
//   reserve (①) → beginSigning (②) → recordSigned (③) → release (④) → markResult / setService (⑤)
// and stops at the first step that refuses. Request ids, resource ids and extension values are stored only as
// keyed hashes.
import { randomBytes } from 'node:crypto';
import { JournalHalted, type Journal, type JournalRecord } from './s8-journal.js';
import { blockhashOk, recordBodyOk } from './s8-schema.js';

export type IntentStatus = 'open' | 'pending' | 'paid' | 'closed_unpaid' | 'anomaly';
export type AttemptStatus = 'signing' | 'signed' | 'released' | 'ended_unreleased' | 'chain_success_matched' | 'chain_failed' | 'not_executed_final' | 'unknown';
export type ServiceStatus = 'not_requested' | 'delivered' | 'undelivered' | 'unknown';

/** Fixed refusal codes (results and journal never carry seller or caller text) */
export type S8Block =
  | 'request_id_invalid'
  | 'request_conflict'          // same request id, different approval
  | 'request_unresolved'        // same request id, earlier payment not settled
  | 'request_closed'            // same request id already finished: refused, nothing paid again (final state reported)
  | 'resource_unresolved'       // same wallet, network and resource has an unsettled payment
  | 'resource_recently_paid'    // same wallet, network and resource was paid within the repeat-purchase window
  | 'wallet_paused'             // too many unsettled payments for this wallet
  | 'message_already_attributed'// this exact message is already attributed to another attempt
  | 'resign_revoked'            // automatic re-signing for this intent was given up
  | 'stale_worker'              // the attempt was cancelled or replaced while this step was running
  | 'bad_state'                 // the step does not fit the current state
  | 'policy';                   // the caller's current spend checks refused (reason codes returned separately)

export class S8Refused extends Error {
  constructor(readonly code: S8Block, readonly reasons: string[] = []) { super(`payment refused: ${code}`); }
}

/** The approval an intent is bound to; never changes for that intent */
export interface Approval {
  wallet: string;
  network: string;
  /** Asset id: Solana mint */
  asset: string;
  /** Base units, decimal digits */
  amount: string;
  payTo: string;
  /** Keyed hash of the resource identity (method, normalized URL, body hash) */
  resource: string;
  /** Keyed hash of the chosen extension values, or '' */
  ext: string;
}

export interface Attempt {
  attemptId: string;
  gen: number;
  status: AttemptStatus;
  msgHash: string;
  blockhash: string;
  lastValidBlockHeight: number;
  slot: number;
  sigHash?: string;
  at: string;
  /** When the record that the payment is leaving was written (step ④) */
  releasedAt?: string;
}

export interface Intent {
  intentId: string;
  request: string;
  approval: Approval;
  approvalKey: string;
  status: IntentStatus;
  service: ServiceStatus;
  /** Bumped whenever an attempt is ended or replaced: older workers can no longer record */
  gen: number;
  attempts: Attempt[];
  resignRevoked: boolean;
  at: string;
  /** Time the intent became paid */
  paidAt?: string;
}

export interface S8Options {
  /** Repeat-purchase window for the same wallet, network and resource after a payment (ms). Default 24 h */
  repurchaseWindowMs?: number;
  /** Unsettled intents per wallet before all automatic payment for that wallet stops. Default 3 */
  maxUnresolvedPerWallet?: number;
  now?: () => Date;
}

export const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const UNRESOLVED_INTENT: ReadonlySet<IntentStatus> = new Set(['open', 'pending', 'anomaly']);
const TERMINAL_INTENT: ReadonlySet<IntentStatus> = new Set(['paid', 'closed_unpaid']);

const id = () => randomBytes(12).toString('hex');

export interface ReserveResult { intent: Intent; requestId?: string; existing: boolean }

export class PaymentState {
  private readonly intents = new Map<string, Intent>();
  private readonly byRequest = new Map<string, string>();
  /** network|wallet|msgHash → attemptId */
  private readonly msgOwner = new Map<string, string>();
  private readonly attemptIntent = new Map<string, string>();
  private readonly window: number;
  private readonly maxUnresolved: number;
  private readonly now: () => Date;
  /** The only append right on this journal (one state machine per open journal) */
  private readonly put: (body: Record<string, unknown>) => JournalRecord;
  /** Set while a transition runs: a transition started from inside another (e.g. from a policy callback) is refused */
  private busy = false;
  /** Records applied so far (the first must be the only genesis) */
  private applied = 0;
  /** Set when a record this state was about to write was not in the expected form: nothing more is written */
  private stoppedCode: 'journal_corrupt' | null = null;
  /** Why this payment state stopped writing (a record not in the expected form), or null */
  stopped(): string | null { return this.stoppedCode; }

  constructor(private readonly j: Journal, o: S8Options = {}) {
    this.window = o.repurchaseWindowMs ?? 24 * 3600 * 1000;
    this.maxUnresolved = o.maxUnresolvedPerWallet ?? 3;
    this.now = o.now ?? (() => new Date());
    this.put = j.claim();
    for (const r of j.records) this.apply(r);
  }

  /** Runs one transition exclusively: no other transition may start until it ends (reads stay allowed). */
  private exclusive<T>(f: () => T): T {
    if (this.stoppedCode) throw new JournalHalted(this.stoppedCode);
    if (this.busy) throw new S8Refused('bad_state');
    this.busy = true;
    try { return f(); } finally { this.busy = false; }
  }

  // ---- replay: the journal is the only source of state ----
  /**
   * Whether a record body fits: its exact form (s8-schema) and the state it applies to (the same rules the writer follows).
   * Used before a record is written and for every record when the journal is replayed.
   */
  private fits(body: unknown): boolean {
    if (!recordBodyOk(body)) return false;
    const b = body as Record<string, unknown>;
    const att = () => { const iid = this.attemptIntent.get(b.attemptId as string); const it = iid ? this.intents.get(iid) : undefined; const a = it?.attempts.find((x) => x.attemptId === b.attemptId); return it && a ? { it, a } : null; };
    const ended = (it: Intent) => it.attempts.every((a) => a.status === 'ended_unreleased' || a.status === 'not_executed_final');
    // Exactly one genesis, and it comes first
    if ((b.type === 'genesis') !== (this.applied === 0)) return false;
    switch (b.type) {
      case 'genesis': return true;
      case 'intent': return !this.intents.has(b.intentId as string) && !this.byRequest.has(b.request as string) && b.approvalKey === this.approvalKey(b.approval as Approval);
      case 'attempt': {
        const it = this.intents.get(b.intentId as string);
        return !!it && it.status === 'open' && !it.resignRevoked && ended(it) && !this.attemptIntent.has(b.attemptId as string) && !this.msgOwner.has(this.msgKey(it.approval, b.msgHash as string));
      }
      case 'signed': { const x = att(); return !!x && x.a.status === 'signing' && x.a.gen === x.it.gen; }
      case 'released': { const x = att(); return !!x && x.a.status === 'signed' && x.a.gen === x.it.gen && x.it.status === 'open'; }
      case 'ended_unreleased': { const x = att(); return !!x && (x.a.status === 'signing' || x.a.status === 'signed') && x.a.gen === x.it.gen; }
      case 'closed_unpaid': { const it = this.intents.get(b.intentId as string); return !!it && it.status === 'open' && ended(it); }
      // chain_failed and chain_success_matched are final for their attempt: no later result fits
      case 'result': { const x = att(); return !!x && (x.a.status === 'released' || x.a.status === 'unknown') && !TERMINAL_INTENT.has(x.it.status); }
      case 'service': return this.intents.has(b.intentId as string);
      default: return false;
    }
  }

  private apply(r: JournalRecord): void {
    const b = r.body as Record<string, unknown>;
    if (!this.fits(b)) throw new JournalHalted('journal_corrupt');
    this.applied++;
    switch (b.type) {
      case 'genesis': return;
      case 'intent': {
        const it: Intent = { intentId: b.intentId as string, request: b.request as string, approval: { ...(b.approval as Approval) }, approvalKey: b.approvalKey as string, status: 'open', service: 'not_requested', gen: 0, attempts: [], resignRevoked: false, at: b.at as string };
        this.intents.set(it.intentId, it);
        this.byRequest.set(it.request, it.intentId);
        return;
      }
      case 'attempt': {
        const it = this.intents.get(b.intentId as string)!;
        const a: Attempt = { attemptId: b.attemptId as string, gen: it.gen, status: 'signing', msgHash: b.msgHash as string, blockhash: b.blockhash as string, lastValidBlockHeight: b.lastValidBlockHeight as number, slot: b.slot as number, at: b.at as string };
        it.attempts.push(a);
        this.msgOwner.set(this.msgKey(it.approval, a.msgHash), a.attemptId);
        this.attemptIntent.set(a.attemptId, it.intentId);
        return;
      }
      case 'signed': { const a = this.attemptOf(b.attemptId as string); a.status = 'signed'; a.sigHash = b.sigHash as string; return; }
      case 'released': { const a = this.attemptOf(b.attemptId as string); a.status = 'released'; a.releasedAt = b.at as string; this.intentOfAttempt(a.attemptId).status = 'pending'; return; }
      case 'ended_unreleased': { const a = this.attemptOf(b.attemptId as string); a.status = 'ended_unreleased'; const it = this.intentOfAttempt(a.attemptId); it.gen++; return; }
      case 'result': {
        const a = this.attemptOf(b.attemptId as string), it = this.intentOfAttempt(a.attemptId);
        a.status = b.result as AttemptStatus;
        if (b.result === 'chain_success_matched') { it.status = 'paid'; it.paidAt = b.at as string; }
        else if (b.anomaly === true) it.status = 'anomaly';
        return;
      }
      case 'closed_unpaid': { const it = this.intents.get(b.intentId as string)!; it.status = 'closed_unpaid'; it.gen++; return; }
      case 'service': { this.intents.get(b.intentId as string)!.service = b.service as ServiceStatus; return; }
      default: throw new Error('payment state: unknown journal record');
    }
  }

  private record(body: Record<string, unknown>): void {
    // A record not in the expected form is never written; this state then stops writing (the last recorded state stays)
    if (!this.fits(body)) { this.stoppedCode = 'journal_corrupt'; throw new JournalHalted('journal_corrupt'); }
    const r = this.put(body);
    this.apply(r);
  }

  private attemptOf(attemptId: string): Attempt {
    const it = this.intentOfAttempt(attemptId);
    return it.attempts.find((a) => a.attemptId === attemptId)!;
  }
  private intentOfAttempt(attemptId: string): Intent {
    const iid = this.attemptIntent.get(attemptId);
    if (!iid) throw new S8Refused('bad_state');
    return this.intents.get(iid)!;
  }
  private msgKey(a: Approval, msgHash: string) { return `${a.network}|${a.wallet}|${msgHash}`; }

  private approvalKey(a: Approval): string {
    return this.j.keyed('approval', [a.wallet, a.network, a.asset, a.amount, a.payTo, a.resource, a.ext].join('\n'));
  }

  // ---- views ----
  /** Detached copy: changing it changes nothing here */
  intent(intentId: string): Intent | undefined { const it = this.intents.get(intentId); return it ? structuredClone(it) : undefined; }
  intentForRequest(requestId: string): Intent | undefined {
    const iid = this.byRequest.get(this.j.keyed('request', requestId));
    return iid ? this.intent(iid) : undefined;
  }
  private liveForRequest(requestId: string): Intent | undefined {
    const iid = this.byRequest.get(this.j.keyed('request', requestId));
    return iid ? this.intents.get(iid) : undefined;
  }
  isUnresolved(it: Intent): boolean {
    return UNRESOLVED_INTENT.has(it.status) || it.attempts.some((a) => a.status === 'signing' || a.status === 'signed' || a.status === 'released' || a.status === 'unknown');
  }
  /**
   * This wallet's intents that use up the given UTC day's limits: every unsettled one, plus paid ones whose paying attempt
   * left (step ④) on that day
   */
  limitIntentsFor(wallet: string, day: string): Intent[] {
    const paidOn = (it: Intent) => { const a = it.attempts.find((x) => x.status === 'chain_success_matched'); return (a?.releasedAt ?? a?.at ?? it.at).slice(0, 10); };
    return [...this.intents.values()].filter((it) => it.approval.wallet === wallet && (this.isUnresolved(it) || (it.status === 'paid' && paidOn(it) === day))).map((it) => structuredClone(it));
  }
  unresolvedFor(wallet: string): Intent[] { return [...this.intents.values()].filter((it) => it.approval.wallet === wallet && this.isUnresolved(it)).map((it) => structuredClone(it)); }

  /**
   * Amount counted against spend limits: every unsettled intent (carried into every period until it settles),
   * plus paid intents of the given UTC day. closed_unpaid intents no longer count. One entry per intent.
   */
  counted(day: string, filter: (a: Approval) => boolean = () => true): { count: number; byAsset: Map<string, bigint> } {
    const byAsset = new Map<string, bigint>();
    let count = 0;
    for (const it of this.intents.values()) {
      if (!filter({ ...it.approval })) continue;
      const counts = this.isUnresolved(it) || (it.status === 'paid' && (it.paidAt ?? it.at).slice(0, 10) === day);
      if (!counts) continue;
      count++;
      byAsset.set(it.approval.asset, (byAsset.get(it.approval.asset) ?? 0n) + BigInt(it.approval.amount));
    }
    return { count, byAsset };
  }

  // ---- ① reserve ----
  /**
   * Links the call to an intent and reserves its amount, in one exclusive step.
   * policy() runs the caller's current spend checks with this reservation's own amount included; a non-empty result refuses.
   */
  reserve(input: Approval, requestId: string | undefined, policy: () => string[]): ReserveResult {
    return this.exclusive(() => this.reserveIn(input, requestId, policy));
  }

  private reserveIn(input: Approval, requestId: string | undefined, policy: () => string[]): ReserveResult {
    // Snapshot the approval before any check: later changes to the caller's object change nothing here
    const approval: Approval = { wallet: input.wallet, network: input.network, asset: input.asset, amount: input.amount, payTo: input.payTo, resource: input.resource, ext: input.ext };
    for (const v of Object.values(approval)) if (typeof v !== 'string') throw new S8Refused('bad_state');
    if (!/^\d+$/.test(approval.amount)) throw new S8Refused('bad_state');
    const ak = this.approvalKey(approval);
    if (requestId !== undefined) {
      if (!REQUEST_ID_RE.test(requestId)) throw new S8Refused('request_id_invalid');
      const existing = this.liveForRequest(requestId);
      if (existing) {
        if (existing.approvalKey !== ak) throw new S8Refused('request_conflict');
        if (TERMINAL_INTENT.has(existing.status)) return { intent: structuredClone(existing), existing: true };
        if (this.isUnresolved(existing)) {
          // An open intent with no live attempt may continue (e.g. after a refusal before signing)
          if (!(existing.status === 'open' && existing.attempts.every((a) => a.status === 'ended_unreleased'))) throw new S8Refused('request_unresolved');
          // Continuing an earlier reservation re-runs today's checks: conditions may have changed since it was made
          this.resourceChecks(existing.approval, existing.intentId);
          const again = policy();
          if (again.length) throw new S8Refused('policy', again);
          return { intent: structuredClone(existing), existing: true };
        }
      }
    }
    this.resourceChecks(approval, undefined);
    const reasons = policy();
    if (reasons.length) throw new S8Refused('policy', reasons);
    const rid = requestId ?? `req_${id()}`;
    const intentId = `int_${id()}`;
    this.record({ type: 'intent', intentId, request: this.j.keyed('request', rid), approval, approvalKey: ak, at: this.now().toISOString() });
    return { intent: structuredClone(this.intents.get(intentId)!), ...(requestId === undefined ? { requestId: rid } : {}), existing: false };
  }

  private resourceChecks(a: Approval, self: string | undefined): void {
    const nowMs = this.now().getTime();
    const others = [...this.intents.values()].filter((it) => it.intentId !== self && it.approval.wallet === a.wallet);
    if (others.filter((it) => this.isUnresolved(it)).length >= this.maxUnresolved) throw new S8Refused('wallet_paused');
    for (const it of others) {
      if (it.approval.network !== a.network || it.approval.resource !== a.resource) continue;
      if (this.isUnresolved(it)) throw new S8Refused('resource_unresolved');
      if (it.status === 'paid' && nowMs - Date.parse(it.paidAt ?? it.at) < this.window) throw new S8Refused('resource_recently_paid');
    }
  }

  // ---- ② signing ----
  beginSigning(intentId: string, m: { msgHash: string; blockhash: string; lastValidBlockHeight: number; slot: number }, policy: () => string[]): { attemptId: string; gen: number } {
    return this.exclusive(() => this.beginSigningIn(intentId, m, policy));
  }

  private beginSigningIn(intentId: string, input: { msgHash: string; blockhash: string; lastValidBlockHeight: number; slot: number }, policy: () => string[]): { attemptId: string; gen: number } {
    // Snapshot the signing data before any check; only the snapshot is checked and recorded
    const m = { msgHash: input.msgHash, blockhash: input.blockhash, lastValidBlockHeight: input.lastValidBlockHeight, slot: input.slot };
    if (typeof m.msgHash !== 'string' || !blockhashOk(m.blockhash)) throw new S8Refused('bad_state');
    if (!Number.isSafeInteger(m.lastValidBlockHeight) || m.lastValidBlockHeight < 0 || !Number.isSafeInteger(m.slot) || m.slot < 0) throw new S8Refused('bad_state');
    const it = this.intents.get(intentId);
    if (!it || it.status !== 'open') throw new S8Refused('bad_state');
    if (it.resignRevoked) throw new S8Refused('resign_revoked');
    // Every earlier attempt must have ended before it left the wrapper (re-signing after release needs proof this design does not have)
    if (!it.attempts.every((a) => a.status === 'ended_unreleased' || a.status === 'not_executed_final')) throw new S8Refused('bad_state');
    if (!/^[0-9a-f]{64}$/.test(m.msgHash) || !Number.isSafeInteger(m.lastValidBlockHeight) || !Number.isSafeInteger(m.slot)) throw new S8Refused('bad_state');
    if (this.msgOwner.has(this.msgKey(it.approval, m.msgHash))) throw new S8Refused('message_already_attributed');
    this.resourceChecks(it.approval, it.intentId);
    const reasons = policy();
    if (reasons.length) throw new S8Refused('policy', reasons);
    const attemptId = `att_${id()}`;
    this.record({ type: 'attempt', intentId, attemptId, msgHash: m.msgHash, blockhash: m.blockhash, lastValidBlockHeight: m.lastValidBlockHeight, slot: m.slot, at: this.now().toISOString() });
    return { attemptId, gen: it.gen };
  }

  private live(attemptId: string, gen: number, expect: AttemptStatus): { it: Intent; a: Attempt } {
    const it = this.intentOfAttempt(attemptId);
    const a = this.attemptOf(attemptId);
    if (it.gen !== gen || a.gen !== gen) throw new S8Refused('stale_worker');
    if (a.status !== expect) throw new S8Refused('bad_state');
    return { it, a };
  }

  // ---- ③ signed ----
  recordSigned(attemptId: string, gen: number, sigHash: string): void {
    return this.exclusive(() => this.recordSignedIn(attemptId, gen, sigHash));
  }

  private recordSignedIn(attemptId: string, gen: number, sigHash: string): void {
    this.live(attemptId, gen, 'signing');
    if (!/^[0-9a-f]{64}$/.test(sigHash)) throw new S8Refused('bad_state');
    this.record({ type: 'signed', attemptId, sigHash, at: this.now().toISOString() });
  }

  // ---- ④ released ----
  /** Records that the signed payment is about to leave the wrapper, then moves the checkpoint. Only send after this returns. */
  release(attemptId: string, gen: number, policy: () => string[]): void {
    return this.exclusive(() => this.releaseIn(attemptId, gen, policy));
  }

  private releaseIn(attemptId: string, gen: number, policy: () => string[]): void {
    const { it } = this.live(attemptId, gen, 'signed');
    if (it.status !== 'open' || it.resignRevoked) throw new S8Refused('bad_state');
    this.resourceChecks(it.approval, it.intentId);
    const reasons = policy();
    if (reasons.length) throw new S8Refused('policy', reasons);
    this.record({ type: 'released', attemptId, at: this.now().toISOString() });
    this.j.checkpoint();
  }

  /** The attempt ends before it ever left the wrapper (refused at ②–④, or its write failed). */
  endBeforeRelease(attemptId: string, gen: number): void {
    return this.exclusive(() => this.endBeforeReleaseIn(attemptId, gen));
  }

  private endBeforeReleaseIn(attemptId: string, gen: number): void {
    const a = this.attemptOf(attemptId);
    const it = this.intentOfAttempt(attemptId);
    if (it.gen !== gen || a.gen !== gen) throw new S8Refused('stale_worker');
    if (a.status !== 'signing' && a.status !== 'signed') throw new S8Refused('bad_state');
    this.record({ type: 'ended_unreleased', attemptId, at: this.now().toISOString() });
  }

  /** Closes an intent without payment: only when no attempt can have left the wrapper or be executed later. */
  closeUnpaid(intentId: string): void {
    return this.exclusive(() => this.closeUnpaidIn(intentId));
  }

  private closeUnpaidIn(intentId: string): void {
    const it = this.intents.get(intentId);
    if (!it || it.status !== 'open') throw new S8Refused('bad_state');
    if (!it.attempts.every((a) => a.status === 'ended_unreleased' || a.status === 'not_executed_final')) throw new S8Refused('bad_state');
    this.record({ type: 'closed_unpaid', intentId, at: this.now().toISOString() });
  }

  // ---- ⑤ results ----
  /**
   * Records an independent on-chain finding for a released attempt. chain_failed and unknown keep the intent
   * pending (no new payment right); anomaly marks the intent; chain_success_matched makes it paid (final).
   * chain_failed and chain_success_matched are final for the attempt: no later finding is recorded for it.
   */
  markResult(attemptId: string, result: 'chain_success_matched' | 'chain_failed' | 'unknown', opts: { anomaly?: boolean } = {}): void {
    return this.exclusive(() => this.markResultIn(attemptId, result, opts));
  }

  private markResultIn(attemptId: string, result: 'chain_success_matched' | 'chain_failed' | 'unknown', opts: { anomaly?: boolean }): void {
    const it = this.intentOfAttempt(attemptId), a = this.attemptOf(attemptId);
    // chain_failed and chain_success_matched are final for their attempt: nothing more is recorded for it
    if (!['released', 'unknown'].includes(a.status)) throw new S8Refused('bad_state');
    if (it.status === 'paid' || it.status === 'closed_unpaid') throw new S8Refused('bad_state');
    this.record({ type: 'result', attemptId, result, ...(opts.anomaly ? { anomaly: true } : {}), at: this.now().toISOString() });
  }

  setService(intentId: string, service: ServiceStatus): void {
    return this.exclusive(() => this.setServiceIn(intentId, service));
  }

  private setServiceIn(intentId: string, service: ServiceStatus): void {
    const it = this.intents.get(intentId);
    if (!it) throw new S8Refused('bad_state');
    this.record({ type: 'service', intentId, service, at: this.now().toISOString() });
  }
}
