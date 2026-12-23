// Bond v2 deal rules in TypeScript, step for step with the core crate (programs-v2/agent402-bond-v2-core/src/lib.rs),
// including its error names, saturating arithmetic and overflow panics. Pure: no chain reads.
// A differential test (test/v2-rules.vectors.test.ts) replays vectors written from the Rust crate against this file;
// exposure figures may only be computed from functions covered by that test.

export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;
export const U64_MAX = (1n << 64n) - 1n;

export const DAY = 86_400n;
export const HOUR = 3_600n;
export const GRACE_MIN = HOUR;
export const GRACE_MAX = DAY;
export const REVIEW_MIN = GRACE_MIN;
export const REVIEW_MAX = 7n * DAY;
export const ARB_MIN = HOUR;
export const ARB_MAX = 7n * DAY;
export const MAX_DELIVER = 30n * DAY;
export const MAX_BOND_BPS = 2_000n;
export const BPS = 10_000n;

export type RuleError =
  | 'Paused' | 'SameParty' | 'ZeroPrice' | 'ZeroBond' | 'BondTooLarge' | 'DepositTooLarge' | 'DeadlineInPast'
  | 'TermTooLong' | 'GraceOutOfRange' | 'ReviewWindowOutOfRange' | 'BadShare' | 'BadArbiter' | 'PerDealCapExceeded'
  | 'TotalCapExceeded' | 'NotOpen' | 'AlreadyMarked' | 'MarkTooLate' | 'AcceptTooLate' | 'NotYetSettleable' | 'BadSplit'
  | 'ArbiterSet' | 'ReleaseTooLate' | 'Unauthorized' | 'OutsideArbiterWindow' | 'ExtendNotLonger' | 'Overflow';

export type RuleState = 'Open' | 'Marked' | 'Settled';
export type RuleOutcome = 'Accepted' | 'Unconfirmed' | 'SellerDefault' | 'Cancelled' | 'Agreed' | 'Arbitrated' | 'Released';

/** An arithmetic overflow that would abort the program instruction (overflow-checks are on in the deployed build). */
export class RulePanic extends Error {
  constructor(what: string) {
    super(`overflow: ${what}`);
    this.name = 'RulePanic';
  }
}

const clampI64 = (x: bigint) => (x < I64_MIN ? I64_MIN : x > I64_MAX ? I64_MAX : x);
const satAddI64 = (a: bigint, b: bigint) => clampI64(a + b);
const subI64 = (a: bigint, b: bigint) => {
  const x = a - b;
  if (x < I64_MIN || x > I64_MAX) throw new RulePanic('i64 subtract');
  return x;
};
const satAddU64 = (a: bigint, b: bigint) => (a + b > U64_MAX ? U64_MAX : a + b);
const addU64 = (a: bigint, b: bigint) => {
  const x = a + b;
  if (x > U64_MAX) throw new RulePanic('u64 add');
  return x;
};
const maxI = (a: bigint, b: bigint) => (a > b ? a : b);
const minI = (a: bigint, b: bigint) => (a < b ? a : b);

export interface RuleTerms {
  price: bigint;
  sellerBond: bigint;
  buyerDeposit: bigint;
  deliverBy: bigint;
  grace: bigint;
  reviewWindow: bigint;
  sellerShareBps: number;
  hasArbiter: boolean;
  arbiterWindow: bigint;
}

export const lockedOf = (t: RuleTerms) => satAddU64(t.sellerBond, t.buyerDeposit);
export const markDeadlineOf = (t: RuleTerms) => satAddI64(t.deliverBy, t.grace);

export interface CheckOpenInput {
  now: bigint;
  paused: boolean;
  sameParty: boolean;
  arbiterIsParty: boolean;
  perDealCap: bigint;
  totalCap: bigint;
  totalLocked: bigint;
}

/** core `check_open`, full scope (pause, caps, overflow). Returns the first error in the same order, or null. */
export function checkOpenV2Full(t: RuleTerms, i: CheckOpenInput): RuleError | null {
  if (i.paused) return 'Paused';
  if (i.sameParty) return 'SameParty';
  if (t.price === 0n) return 'ZeroPrice';
  if (t.sellerBond === 0n) return 'ZeroBond';
  if (t.sellerBond > (t.price * MAX_BOND_BPS) / BPS) return 'BondTooLarge';
  if (t.buyerDeposit > t.price) return 'DepositTooLarge';
  if (t.deliverBy <= i.now) return 'DeadlineInPast';
  if (subI64(t.deliverBy, i.now) > MAX_DELIVER) return 'TermTooLong';
  if (t.grace < GRACE_MIN || t.grace > GRACE_MAX) return 'GraceOutOfRange';
  if (t.reviewWindow < REVIEW_MIN || t.reviewWindow > REVIEW_MAX) return 'ReviewWindowOutOfRange';
  if (BigInt(t.sellerShareBps) > BPS) return 'BadShare';
  if (t.hasArbiter) {
    if (i.arbiterIsParty || t.arbiterWindow < ARB_MIN || t.arbiterWindow > ARB_MAX) return 'BadArbiter';
  } else if (t.arbiterWindow !== 0n) return 'BadArbiter';
  const l = t.sellerBond + t.buyerDeposit;
  if (l > U64_MAX) return 'Overflow';
  if (l > i.perDealCap) return 'PerDealCapExceeded';
  if (i.totalLocked + l > U64_MAX || i.totalLocked + l > i.totalCap) return 'TotalCapExceeded';
  return null;
}

export interface RuleDecision {
  outcome: RuleOutcome;
  toSeller: bigint;
  toBuyer: bigint;
}

export type StepResult<T> = { ok: true; value: T } | { ok: false; error: RuleError };
const err = (error: RuleError): { ok: false; error: RuleError } => ({ ok: false, error });

/** core `Deal`: methods return a result and change the deal only on success (as the Rust methods do). */
export class RuleDeal {
  constructor(
    public terms: RuleTerms,
    public openedAt: bigint,
    public state: RuleState = 'Open',
    public markedAt: bigint | null = null,
  ) {}

  clone(): RuleDeal {
    return new RuleDeal({ ...this.terms }, this.openedAt, this.state, this.markedAt);
  }

  a(): bigint | null {
    return this.markedAt === null ? null : satAddI64(maxI(this.markedAt, this.terms.deliverBy), this.terms.reviewWindow);
  }
  r(): bigint | null {
    const a = this.a();
    return a === null ? null : satAddI64(a, this.terms.arbiterWindow);
  }
  m(): bigint {
    return markDeadlineOf(this.terms);
  }
  settleBy(): bigint {
    const t = this.terms;
    return satAddI64(satAddI64(satAddI64(satAddI64(t.deliverBy, t.grace), t.reviewWindow), t.arbiterWindow), 1n);
  }
  locked(): bigint {
    return lockedOf(this.terms);
  }

  private close(outcome: RuleOutcome, toSeller: bigint): RuleDecision {
    this.state = 'Settled';
    const l = this.locked();
    const s = minI(toSeller, l);
    return { outcome, toSeller: s, toBuyer: l - s };
  }

  mark(now: bigint): StepResult<null> {
    if (this.state === 'Settled') return err('NotOpen');
    if (this.state === 'Marked') return err('AlreadyMarked');
    if (now > this.m()) return err('MarkTooLate');
    this.markedAt = now;
    this.state = 'Marked';
    return { ok: true, value: null };
  }

  accept(now: bigint): StepResult<RuleDecision> {
    if (this.state === 'Settled') return err('NotOpen');
    const deadline = this.state === 'Open' ? this.m() : (this.a() ?? I64_MIN);
    if (now > deadline) return err('AcceptTooLate');
    return { ok: true, value: this.close('Accepted', this.locked()) };
  }

  settle(now: bigint): StepResult<RuleDecision> {
    if (this.state === 'Settled') return err('NotOpen');
    const t = this.terms;
    if (this.state === 'Open' && now > this.m()) return { ok: true, value: this.close('SellerDefault', 0n) };
    if (this.state === 'Marked' && now > (this.r() ?? I64_MAX)) {
      // `as u64` in Rust keeps the low 64 bits; only bps > 10000 (rejected at open) can exceed u64.
      const k = ((t.buyerDeposit * BigInt(t.sellerShareBps)) / BPS) & U64_MAX;
      const s = addU64(t.sellerBond, k); // checked before the state changes
      return { ok: true, value: this.close('Unconfirmed', s) };
    }
    return err('NotYetSettleable');
  }

  cancel(): StepResult<RuleDecision> {
    if (this.state === 'Settled') return err('NotOpen');
    return { ok: true, value: this.close('Cancelled', this.terms.sellerBond) };
  }

  settleAgreed(toSeller: bigint): StepResult<RuleDecision> {
    if (this.state === 'Settled') return err('NotOpen');
    if (toSeller > this.locked()) return err('BadSplit');
    return { ok: true, value: this.close('Agreed', toSeller) };
  }

  sellerRelease(now: bigint): StepResult<RuleDecision> {
    if (this.state === 'Settled') return err('NotOpen');
    if (this.terms.hasArbiter) return err('ArbiterSet');
    if (this.state === 'Open' && now > this.m()) return err('ReleaseTooLate');
    return { ok: true, value: this.close('Released', this.terms.sellerBond) };
  }

  decide(now: bigint, isArbiter: boolean, toSeller: bigint): StepResult<RuleDecision> {
    if (this.state === 'Settled') return err('NotOpen');
    if (!this.terms.hasArbiter || !isArbiter) return err('Unauthorized');
    const a = this.a();
    const r = this.r();
    if (this.state !== 'Marked' || a === null || r === null) return err('OutsideArbiterWindow');
    if (now <= a || now > r) return err('OutsideArbiterWindow');
    if (toSeller > this.locked()) return err('BadSplit');
    return { ok: true, value: this.close('Arbitrated', toSeller) };
  }

  extend(deliverBy: bigint, reviewWindow: bigint): StepResult<null> {
    if (this.state === 'Settled') return err('NotOpen');
    const t = this.terms;
    if (deliverBy < t.deliverBy || reviewWindow < t.reviewWindow || (deliverBy === t.deliverBy && reviewWindow === t.reviewWindow)) {
      return err('ExtendNotLonger');
    }
    if (subI64(deliverBy, this.openedAt) > MAX_DELIVER) return err('TermTooLong');
    if (reviewWindow > REVIEW_MAX) return err('ReviewWindowOutOfRange');
    t.deliverBy = deliverBy;
    t.reviewWindow = reviewWindow;
    return { ok: true, value: null };
  }
}

export interface RuleOwed {
  seller: bigint;
  buyer: bigint;
  short: boolean;
}

/** core `finalize`: amounts owed given what the vault holds (pro rata to the seller, rest to the buyer, if short). */
export function finalizeV2(d: Pick<RuleDecision, 'toSeller' | 'toBuyer'>, locked: bigint, vault: bigint): RuleOwed {
  if (vault >= locked || locked === 0n) return { seller: d.toSeller, buyer: d.toBuyer, short: false };
  const s = (d.toSeller * vault) / locked;
  return { seller: s, buyer: vault - s, short: true };
}

export const claimSellerAmountV2 = (owedSeller: bigint, vault: bigint) => minI(owedSeller, vault);
export const claimBuyerAmountV2 = (owedSeller: bigint, vault: bigint) => (vault > owedSeller ? vault - owedSeller : 0n);
