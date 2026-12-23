// Bond v2 loss exposure per deal (display only). Pure: the caller reads the chain and passes a checked snapshot.
// Amounts are in the deal's mint (base units). Nothing here signs, sends, approves or rejects anything.
//
// Conservative by construction: whatever cannot be confirmed counts as "not recognized" (0) or "unavailable";
// nothing assumes a favourable agreement, a fair arbiter, a favourable mark time or that the buyer can sign.
// Decision rules come only from ./v2-rules.ts, which a differential test keeps equal to the Rust core.

import { I64_MAX, MAX_DELIVER, REVIEW_MAX, RuleDeal, finalizeV2, claimBuyerAmountV2, lockedOf, type RuleOutcome, type RuleTerms } from './v2-rules.js';

/** Buyer actions with a program deadline need this much time left (seconds); exactly this much is enough. */
export const EXECUTION_MARGIN = 120n;
/** A result is reused for at most this long (seconds), and never past the next change point. */
export const RESULT_TTL = 60n;

export type Check = 'pass' | 'fail' | 'unknown';
export type Unavailable = { unavailable: string };
export type Amount = string | Unavailable;

export interface TokenAccountCheck {
  /** exists, owned by the token program, initialized, mint matches */
  valid: Check;
  /** owner (or authority for the vault) is the expected key */
  owner: Check;
  /** currently frozen: 'pass' means not frozen */
  notFrozen: Check;
  /** account extensions do not block the transfer (Token-2022) */
  extensionsAllowTransfer: Check;
}

export interface MintCheck {
  /** no freeze authority: 'fail' if one exists (future risk, never a pass) */
  noFreezeAuthority: Check;
  /** only extensions 18 and 19, as the program's check_mint */
  extensionsAllowed: Check;
}

export interface ExposureSnapshot {
  mode: 'live';
  terms: RuleTerms;
  openedAt: bigint;
  state: 'Open' | 'Marked' | 'Settled';
  markedAt: bigint | null;
  outcome: RuleOutcome | null;
  owedSeller: bigint;
  owedBuyer: bigint;
  sellerClaimed: boolean;
  buyerClaimed: boolean;
  vaultAmount: bigint;
  /** Clock sysvar unix_timestamp from the same account batch; null if it could not be read */
  now: bigint | null;
  /** network, program, ProgramData and account binding checks all passed (caller: S1 spec §2-1) */
  deploymentVerified: boolean;
  /** same Deal values re-read at finalized commitment */
  finalized: boolean;
  vault: TokenAccountCheck;
  buyerPayout: TokenAccountCheck;
  sellerPayout: TokenAccountCheck;
  mint: MintCheck;
  /** buyer token account balance for the accept balance payment; null if unknown */
  buyerTokenBalance: bigint | null;
  /** buyer token account used by accept (the buyer's associated account) */
  buyerToken: TokenAccountCheck;
  /** the rule-binding constant is present and matches (see the differential test) */
  rulesBound: boolean;
}

export interface ReferenceInput {
  mode: 'reference';
  terms: RuleTerms;
  /** the time the deal would open at (unsigned message), and the time of the calculation */
  now: bigint;
}

export type Controller = 'counterparty' | 'arbiter' | 'buyer' | 'both' | 'anyone' | 'time';

export interface PathResult {
  outcome: RuleOutcome;
  controller: Controller;
  /** 'now' if it can happen at the reported time, 'future' if only later, 'conditional' if it needs the buyer's signature */
  window: 'now' | 'future' | 'conditional';
  /** buyer's share of the locked amount: exact, or the worst point of a range the counterparty or arbiter chooses */
  decidedToBuyer: string;
  decidedRange: [string, string] | null;
  allocatedToBuyer: string;
  recovery: { D: { allocated: string; recognized: Amount }; R: { allocated: string; recognized: Amount }; B: { allocated: string; recognized: Amount } };
  X: { conservative: string; ifSellerFundedBond: string };
  V: Amount;
  /** values derived from X include the seller bond as if the buyer had paid it (bond source not traced) */
  assumesBond: true;
}

export interface PolicyValue {
  policy: 'none' | 'accept' | 'setPayout';
  /** worst case of the policy, counting its failure (no signature, failed transaction): never below the forced worst */
  worst: Amount;
  /** value if the response succeeds: a conditional example, never used to lower a worst case */
  ifSucceeds?: Amount;
  conditional: boolean;
  note?: string;
}

export interface IncidentResult {
  incident: Incident;
  forcedWorst: Amount;
  worstAfterResponse: Amount;
  /** the policy that gives worstAfterResponse; 'none' when no response beats doing nothing */
  worstAfterResponsePolicy: PolicyValue['policy'];
  policies: PolicyValue[];
  voluntaryMax: Amount;
  pathsConsidered: RuleOutcome[];
  outOfScope: boolean;
  /** derived from X, which includes the seller bond as if the buyer had paid it */
  assumesBond: true;
}

export type Incident =
  | 'seller_no_delivery'
  | 'seller_marks_worthless'
  | 'seller_unresponsive'
  | 'buyer_cannot_sign'
  | 'arbiter_unresponsive'
  | 'arbiter_biased'
  | 'payout_frozen_or_closed'
  | 'network_or_program_outage';

export interface ExposureResult {
  mode: 'live' | 'reference';
  status: 'provisional' | 'settlementFinal';
  now: string | null;
  expiresAt: string | null;
  receivable: { status: Check; reasons: string[] };
  paths: PathResult[];
  perIncident: IncidentResult[];
  settled: null | {
    outcome: RuleOutcome | null;
    pastReceipt: Unavailable;
    unclaimedBuyerAllocation: Amount;
    claimableNow: string;
    recognizedFutureRecovery: Amount;
    extraDepositReference: string;
  };
  bondEffectiveness: Unavailable;
  notes: string[];
}

const S = (x: bigint) => x.toString();
const un = (why: string): Unavailable => ({ unavailable: why });
const isUn = (a: Amount): a is Unavailable => typeof a !== 'string';
const minB = (a: bigint, b: bigint) => (a < b ? a : b);
const maxB = (a: bigint, b: bigint) => (a > b ? a : b);

/** Whether the buyer can receive from the vault now (spec §2-4). Every condition must pass; unknown counts as not passed. */
export function receivability(s: ExposureSnapshot): { status: Check; reasons: string[] } {
  const reasons: string[] = [];
  let status: Check = 'pass';
  const take = (c: Check, what: string) => {
    if (c === 'pass') return;
    reasons.push(`${what}: ${c === 'fail' ? 'failed' : 'unconfirmed'}`);
    if (c === 'fail') status = 'fail';
    else if (status === 'pass') status = 'unknown';
  };
  take(s.vault.valid, 'vault account');
  take(s.vault.owner, 'vault authority = deal');
  take(s.vault.notFrozen, 'vault not frozen');
  take(s.vault.extensionsAllowTransfer, 'vault extensions allow transfer');
  take(s.buyerPayout.valid, 'buyer payout account');
  take(s.buyerPayout.owner, 'buyer payout owner = buyer');
  take(s.buyerPayout.notFrozen, 'buyer payout not frozen');
  take(s.buyerPayout.extensionsAllowTransfer, 'buyer payout extensions allow transfer');
  take(s.mint.extensionsAllowed, 'mint extensions');
  // A freeze authority is a future risk: never a pass, whatever the asset.
  if (s.mint.noFreezeAuthority !== 'pass') {
    reasons.push(s.mint.noFreezeAuthority === 'fail' ? 'mint has a freeze authority: future risk, not a pass' : 'mint freeze authority: unconfirmed');
    if (status === 'pass') status = 'unknown';
  }
  return { status, reasons };
}

interface RawPath {
  outcome: RuleOutcome;
  controller: Controller;
  window: PathResult['window'];
  /** worst (lowest) buyer share of locked, and the range if chosen by someone else */
  toBuyer: bigint;
  range: [bigint, bigint] | null;
  /** buyer pays the balance (accept) */
  paysBalance: boolean;
  /** class: (ga) counterparty/arbiter, (na) buyer, (da) loss of control by time/signature, (ra) agreement */
  cls: 'ga' | 'na' | 'da' | 'ra';
}

/** Terminal paths reachable from the deal's state at `now` (depth 2: an unmarked deal includes the marked subtree). */
export function enumeratePaths(d: RuleDeal, now: bigint): RawPath[] {
  const t = d.terms;
  const l = lockedOf(t);
  const out: RawPath[] = [];
  // Shares come from the rule functions themselves (covered by the differential test), on throwaway copies.
  const base = () => new RuleDeal({ ...t }, d.openedAt);
  const share = (o: RuleOutcome): bigint => {
    const c = base();
    let r;
    switch (o) {
      case 'Accepted': r = c.accept(d.openedAt); break;
      case 'SellerDefault': r = c.settle(I64_MAX); break;
      case 'Cancelled': r = c.cancel(); break;
      case 'Released': c.terms.hasArbiter = false; r = c.sellerRelease(d.openedAt); break;
      case 'Unconfirmed': c.mark(d.openedAt); r = c.settle(I64_MAX); break;
      default: return 0n; // Arbitrated / Agreed: worst point of [0, locked]
    }
    if (!r.ok || !r.value) throw new Error(`rule path ${o} not reachable for these terms`);
    return r.value.toBuyer;
  };
  const decided = share;
  const add = (outcome: RuleOutcome, controller: Controller, window: PathResult['window'], cls: RawPath['cls']) => {
    const ranged = outcome === 'Arbitrated' || outcome === 'Agreed';
    out.push({ outcome, controller, window, toBuyer: decided(outcome), range: ranged ? [0n, l] : null, paysBalance: outcome === 'Accepted', cls });
  };
  // Can an extension both sign (the longest the rules allow) reopen the accept deadline at `now`?
  const reopenable = (): boolean => {
    const c = d.clone();
    const r = c.extend(d.openedAt + MAX_DELIVER, REVIEW_MAX);
    if (!r.ok) return false;
    const deadline = c.state === 'Open' ? c.m() : c.a();
    return deadline !== null && now <= deadline;
  };
  const marked = (fromOpen: boolean) => {
    // After a mark (now or a future one at an unknown time) the buyer's accept window is at least review_window.
    const a = fromOpen ? null : d.a();
    const r = fromOpen ? null : d.r();
    if (fromOpen || (a !== null && now <= a)) add('Accepted', 'buyer', 'conditional', 'na');
    else if (reopenable()) add('Accepted', 'both', 'conditional', 'ra'); // only after both sign an extension
    if (t.hasArbiter && (fromOpen || (r !== null && now <= r))) {
      const executableNow = !fromOpen && a !== null && r !== null && now > a && now <= r;
      add('Arbitrated', 'arbiter', executableNow ? 'now' : 'future', 'ga');
    }
    add('Unconfirmed', 'time', !fromOpen && r !== null && now > r ? 'now' : 'future', 'da');
    if (!t.hasArbiter) add('Released', 'counterparty', fromOpen ? 'future' : 'now', 'ga');
    add('Cancelled', 'both', 'conditional', 'ra');
    add('Agreed', 'both', 'conditional', 'ra');
  };
  if (d.state === 'Open') {
    const m = d.m();
    if (now <= m) {
      add('Accepted', 'buyer', 'conditional', 'na');
      if (!t.hasArbiter) add('Released', 'counterparty', 'now', 'ga');
      marked(true);
      add('SellerDefault', 'time', 'future', 'da');
    } else {
      add('SellerDefault', 'time', 'now', 'da');
      add('Cancelled', 'both', 'conditional', 'ra');
      add('Agreed', 'both', 'conditional', 'ra');
      if (reopenable()) add('Accepted', 'both', 'conditional', 'ra'); // only after both sign an extension
    }
  } else if (d.state === 'Marked') {
    marked(false);
  }
  // de-duplicate (same outcome reached from several branches): keep the first, which is the earliest window
  const seen = new Set<string>();
  return out.filter((p) => {
    const k = `${p.outcome}|${p.controller}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Next time any judgement changes, after `now` (spec §2-5). */
export function nextChangePoint(d: RuleDeal, now: bigint): bigint | null {
  const pts: bigint[] = [];
  if (d.state === 'Open') {
    const m = d.m();
    pts.push(m - (EXECUTION_MARGIN - 1n), m + 1n);
  } else if (d.state === 'Marked') {
    const a = d.a();
    const r = d.r();
    if (a !== null) pts.push(a - (EXECUTION_MARGIN - 1n), a + 1n);
    if (r !== null) pts.push(r + 1n);
  }
  const future = pts.filter((p) => p > now);
  return future.length ? future.reduce(minB) : null;
}

function acceptFeasibility(s: ExposureSnapshot | null, d: RuleDeal, now: bigint): { ok: boolean; note: string } {
  const deadline = d.state === 'Open' ? d.m() : d.a();
  if (deadline === null || deadline - now < EXECUTION_MARGIN) return { ok: false, note: 'less than 120 s before the accept deadline' };
  if (!s) return { ok: false, note: 'reference mode: accounts not checked' };
  const bal = d.terms.price - d.terms.buyerDeposit;
  if (s.sellerPayout.valid !== 'pass' || s.sellerPayout.owner !== 'pass') return { ok: false, note: 'seller payout account not confirmed' };
  if (s.buyerToken.valid !== 'pass' || s.buyerToken.owner !== 'pass') return { ok: false, note: 'buyer token account not confirmed' };
  if (bal > 0n) {
    if (s.buyerTokenBalance === null || s.buyerTokenBalance < bal) return { ok: false, note: 'buyer token balance below the balance due, or unknown' };
    if (s.sellerPayout.notFrozen !== 'pass' || s.sellerPayout.extensionsAllowTransfer !== 'pass') return { ok: false, note: 'balance transfer to the seller not confirmed' };
    if (s.buyerToken.notFrozen !== 'pass' || s.buyerToken.extensionsAllowTransfer !== 'pass') return { ok: false, note: 'balance transfer from the buyer not confirmed' };
  }
  return { ok: true, note: 'needs the buyer’s signature before the deadline' };
}

function pathResult(p: RawPath, t: RuleTerms, vault: bigint | null, recognize: boolean | null): PathResult {
  const l = lockedOf(t);
  const d = t.buyerDeposit;
  const b = t.sellerBond;
  const bal = t.price - t.buyerDeposit;
  const allocated = vault === null ? p.toBuyer : finalizeV2({ toSeller: l - p.toBuyer, toBuyer: p.toBuyer }, l, vault).buyer;
  const Da = minB(allocated, d);
  const Ra = minB(maxB(allocated - d, 0n), b);
  const Ba = allocated - Da - Ra;
  const X = d + b + (p.paysBalance ? bal : 0n);
  const Xref = d + (p.paysBalance ? bal : 0n);
  const rec = (x: bigint): Amount => (recognize === null ? un('reference mode: receipt conditions not checked') : recognize ? S(x) : S(0n));
  const Dr = rec(Da);
  const Rr = rec(Ra);
  const Br: Amount = recognize === null ? un('reference mode') : S(0n); // seller contribution not proven in S1-a
  const V: Amount = recognize === null ? un('reference mode: nothing recognized') : S(maxB(0n, X - (recognize ? Da + Ra : 0n)));
  return {
    outcome: p.outcome,
    controller: p.controller,
    window: p.window,
    decidedToBuyer: S(p.toBuyer),
    decidedRange: p.range ? [S(p.range[0]), S(p.range[1])] : null,
    allocatedToBuyer: S(allocated),
    recovery: { D: { allocated: S(Da), recognized: Dr }, R: { allocated: S(Ra), recognized: Rr }, B: { allocated: S(Ba), recognized: Br } },
    X: { conservative: S(X), ifSellerFundedBond: S(Xref) },
    V,
    assumesBond: true,
  };
}

const worst = (vals: Amount[]): Amount => {
  if (vals.length === 0) return un('no reachable path');
  const u = vals.find(isUn);
  if (u) return u;
  return S((vals as string[]).map(BigInt).reduce(maxB));
};

/** setPayout: the buyer moves its payout to a working account; only the vault, deployment and rule binding must hold. */
export type PayoutFix = { ok: true } | { ok: false; why: string };

function incidents(paths: { raw: RawPath; res: PathResult }[], t: RuleTerms, state: 'Open' | 'Marked', accept: { ok: boolean; note: string }, payoutFix: PayoutFix, reference: boolean): IncidentResult[] {
  const steerable = (p: { raw: RawPath }) => p.raw.cls !== 'ra' && p.raw.cls !== 'na';
  const acc = paths.find((p) => p.raw.outcome === 'Accepted' && p.raw.cls === 'na');
  const mk = (incident: Incident, outs: RuleOutcome[], opts: { payout?: boolean; noSignature?: boolean; noCounterparty?: boolean } = {}): IncidentResult => {
    const ps = paths.filter((p) => outs.includes(p.raw.outcome) && steerable(p));
    let forced: Amount;
    if (reference) forced = un('reference mode: nothing recognized');
    else if (opts.payout) forced = ps.length ? S(ps.map((p) => BigInt(p.res.X.conservative)).reduce(maxB)) : un('incident not reachable at this time'); // nothing received on any path the buyer cannot steer
    else forced = ps.length === 0 ? un('incident not reachable at this time') : worst(ps.map((p) => p.res.V));
    const failOrSucceed = (succ: Amount): Amount => (isUn(forced) || isUn(succ) ? forced : S(maxB(BigInt(forced), BigInt(succ))));
    const policies: PolicyValue[] = [{ policy: 'none', worst: forced, conditional: false }];
    if (ps.length > 0 && !opts.payout && !opts.noSignature && acc) {
      const succ: Amount = accept.ok ? acc.res.V : un(accept.note);
      policies.push({ policy: 'accept', worst: failOrSucceed(succ), ifSucceeds: succ, conditional: true, note: accept.note });
    }
    if (ps.length > 0 && opts.payout) {
      // if the payout is replaced by a working account: X − D − R on each path (allocations, not current recognition)
      const fixed = ps.map((p) => S(maxB(0n, BigInt(p.res.X.conservative) - BigInt(p.res.recovery.D.allocated) - BigInt(p.res.recovery.R.allocated))));
      const succ: Amount = payoutFix.ok ? worst(fixed) : un(payoutFix.why);
      policies.push({ policy: 'setPayout', worst: failOrSucceed(succ), ifSucceeds: succ, conditional: true, note: 'needs the buyer’s signature, a new valid account and fees; not verified' });
    }
    // minimum over policies including no response; each policy counts its own failure, so it is never below the forced worst
    let after: Amount = forced;
    let afterPolicy: PolicyValue['policy'] = 'none';
    if (!isUn(forced)) {
      for (const p of policies) {
        if (!isUn(p.worst) && BigInt(p.worst) < BigInt(after as string)) { after = p.worst; afterPolicy = p.policy; }
      }
    }
    // voluntary maximum within the incident: forced paths plus what the buyer can still choose alone, plus agreements
    // unless the incident rules out the counterparty's signature; a buyer that cannot sign chooses nothing
    const volPaths = opts.noSignature ? ps
      : [...ps, ...paths.filter((p) => p.raw.cls === 'na' || (p.raw.cls === 'ra' && !opts.noCounterparty))];
    const vol = reference ? un('reference mode: nothing recognized') : ps.length === 0 ? un('incident not reachable at this time') : worst(volPaths.map((p) => p.res.V));
    return { incident, forcedWorst: forced, worstAfterResponse: after, worstAfterResponsePolicy: afterPolicy, policies, voluntaryMax: vol, pathsConsidered: ps.map((p) => p.raw.outcome), outOfScope: false, assumesBond: true };
  };
  const all: RuleOutcome[] = ['SellerDefault', 'Unconfirmed', 'Arbitrated', 'Released'];
  const res: IncidentResult[] = [
    // not delivering does not stop the seller from marking: every path the seller or arbiter can reach
    mk('seller_no_delivery', all),
    mk('seller_marks_worthless', ['Unconfirmed', 'Arbitrated', 'Released']),
    // an unresponsive seller neither marks nor signs: from Open only the deadline decides; once marked, time or the arbiter
    mk('seller_unresponsive', state === 'Open' ? ['SellerDefault'] : ['Unconfirmed', 'Arbitrated'], { noCounterparty: true }),
    mk('buyer_cannot_sign', all, { noSignature: true }),
  ];
  if (t.hasArbiter) {
    res.push(mk('arbiter_unresponsive', ['Unconfirmed']));
    res.push(mk('arbiter_biased', ['Arbitrated']));
  }
  res.push(mk('payout_frozen_or_closed', all, { payout: true }));
  res.push({
    incident: 'network_or_program_outage', forcedWorst: un('outside the evaluated range'), worstAfterResponse: un('outside the evaluated range'), worstAfterResponsePolicy: 'none',
    policies: [], voluntaryMax: un('outside the evaluated range'), pathsConsidered: [], outOfScope: true, assumesBond: true,
  });
  return res;
}

const NOTES = [
  'Display only: estimates at the reported time under stated assumptions; no recovery is promised.',
  'Amounts are in the deal’s token; other currencies, sale values and follow-on losses are not evaluated (total loss cap unconfirmed).',
  'The seller bond’s source is not traced: X includes it as if the buyer had paid it; the figure without it is shown for reference.',
  'Bond effectiveness is unavailable: no seller contribution is proven in this version.',
  'Agreements and a fair arbiter are never assumed; ranges use the buyer’s worst point.',
  'A response counts its own failure (no signature, failed transaction), so the worst case after a response equals the forced worst; ifSucceeds shows what a successful response would give.',
];

function payoutFix(s: ExposureSnapshot, usable: boolean): PayoutFix {
  if (!usable) return { ok: false, why: 'deployment or rule binding not verified' };
  const v = s.vault;
  if (v.valid !== 'pass' || v.owner !== 'pass' || v.notFrozen !== 'pass' || v.extensionsAllowTransfer !== 'pass') return { ok: false, why: 'vault not confirmed: a new payout account would not help' };
  if (s.mint.extensionsAllowed !== 'pass' || s.mint.noFreezeAuthority !== 'pass') return { ok: false, why: 'mint conditions not passed' };
  return { ok: true };
}

/** Exposure for a deal (live snapshot) or for terms before signing (reference only). */
export function exposureV2(input: ExposureSnapshot | ReferenceInput): ExposureResult {
  if (input.mode === 'reference') {
    const d = new RuleDeal({ ...input.terms }, input.now);
    const raw = enumeratePaths(d, input.now);
    const paths = raw.map((p) => ({ raw: p, res: pathResult(p, input.terms, null, null) }));
    const nxt = nextChangePoint(d, input.now);
    return {
      mode: 'reference', status: 'provisional', now: S(input.now),
      expiresAt: S(nxt === null ? input.now + RESULT_TTL : minB(input.now + RESULT_TTL, nxt)),
      receivable: { status: 'unknown', reasons: ['accounts not created yet: receipt conditions unconfirmed (conditional)'] },
      paths: paths.map((p) => p.res),
      perIncident: incidents(paths, input.terms, 'Open', acceptFeasibility(null, d, input.now), { ok: false, why: 'reference mode' }, true),
      settled: null, bondEffectiveness: un('seller contribution not proven'),
      notes: ['Reference calculation from the terms only; nothing is recognized before signing in this version.', ...NOTES],
    };
  }
  const s = input;
  const rcv = receivability(s);
  const usable = s.deploymentVerified && s.rulesBound;
  const recognize = usable && rcv.status === 'pass';
  const status = s.finalized && s.state === 'Settled' ? 'settlementFinal' : 'provisional';
  const notes = [...NOTES];
  if (status === 'settlementFinal') notes.push('Final applies to the settlement recorded in the deal only; vault and payout figures are as of the confirmed read.');
  if (!s.deploymentVerified) notes.push('Deployment or account binding not verified: nothing recognized.');
  if (!s.rulesBound) notes.push('Rule binding constant missing or mismatched: nothing recognized.');
  const d = new RuleDeal({ ...s.terms }, s.openedAt, s.state, s.markedAt);
  if (s.now === null) {
    return {
      mode: 'live', status, now: null, expiresAt: null, receivable: rcv, paths: [], perIncident: [], settled: null,
      bondEffectiveness: un('seller contribution not proven'), notes: [...notes, 'Clock unavailable: no figures.'],
    };
  }
  if (!usable) {
    return {
      mode: 'live', status, now: S(s.now), expiresAt: S(s.now + RESULT_TTL), receivable: rcv, paths: [], perIncident: [], settled: null,
      bondEffectiveness: un('seller contribution not proven'),
      notes: [...notes, 'The rules behind every figure are not verified for this deployment: no figures.'],
    };
  }
  if (s.state === 'Settled') {
    const claimable = claimBuyerAmountV2(s.owedSeller, s.vaultAmount);
    // the program sets buyer_claimed exactly when nothing is owed to the buyer; anything else is not a state it writes
    const consistent = s.buyerClaimed === (s.owedBuyer === 0n);
    const unclaimed = s.buyerClaimed ? 0n : s.owedBuyer;
    const extra = maxB(0n, s.vaultAmount - s.owedSeller - unclaimed);
    const recognizedFuture: Amount = !consistent ? un('inconsistent claim state') : recognize ? S(minB(unclaimed, claimable)) : S(0n);
    return {
      mode: 'live', status, now: S(s.now), expiresAt: S(s.now + RESULT_TTL),
      receivable: rcv, paths: [], perIncident: [],
      settled: {
        outcome: s.outcome, pastReceipt: un('needs the claim transaction and attribution evidence (not rebuilt in this version)'),
        unclaimedBuyerAllocation: S(unclaimed), claimableNow: S(claimable), recognizedFutureRecovery: recognizedFuture, extraDepositReference: S(extra),
      },
      bondEffectiveness: un('seller contribution not proven'), notes,
    };
  }
  const now = s.now;
  const raw = enumeratePaths(d, now);
  const paths = raw.map((p) => ({ raw: p, res: pathResult(p, s.terms, s.vaultAmount, recognize) }));
  const nxt = nextChangePoint(d, now);
  return {
    mode: 'live', status, now: S(now), expiresAt: S(nxt === null ? now + RESULT_TTL : minB(now + RESULT_TTL, nxt)),
    receivable: rcv, paths: paths.map((p) => p.res),
    perIncident: incidents(paths, s.terms, s.state as 'Open' | 'Marked', acceptFeasibility(s, d, now), payoutFix(s, usable), false),
    settled: null, bondEffectiveness: un('seller contribution not proven'), notes,
  };
}
