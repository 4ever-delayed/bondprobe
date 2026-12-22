// Exact form of every payment-journal record body, as the payment state writes it. The same check runs before a record is
// written and when the journal is replayed, so a running version cannot write a journal it cannot open again.
import { getBase58Encoder } from '@solana/kit';

const HEX64 = /^[0-9a-f]{64}$/;
const INTENT_ID = /^int_[0-9a-f]{24}$/;
const ATTEMPT_ID = /^att_[0-9a-f]{24}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BLOCKHASH = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SERVICE = ['not_requested', 'delivered', 'undelivered', 'unknown'];
const RESULT = ['chain_success_matched', 'chain_failed', 'unknown'];

const str = (v: unknown) => typeof v === 'string' && v !== '';
// Canonical only: the exact text toISOString() gives back for that instant (no normalized dates such as 02-30)
const iso = (v: unknown) => { if (typeof v !== 'string' || !ISO.test(v)) return false; const t = Date.parse(v); return !Number.isNaN(t) && new Date(t).toISOString() === v; };
/** A blockhash as the signing path reads it from a message: base58 of exactly 32 bytes (also required of the RPC's latest blockhash) */
export const blockhashOk = (v: unknown) => { if (typeof v !== 'string' || !BLOCKHASH.test(v)) return false; try { return getBase58Encoder().encode(v).length === 32; } catch { return false; } };
const uint = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const keysAre = (o: Record<string, unknown>, required: string[], optional: string[] = []) => {
  const ks = Object.keys(o);
  return required.every((k) => Object.prototype.hasOwnProperty.call(o, k)) && ks.every((k) => required.includes(k) || optional.includes(k));
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function approvalOk(a: unknown): boolean {
  if (!isObj(a) || !keysAre(a, ['wallet', 'network', 'asset', 'amount', 'payTo', 'resource', 'ext'])) return false;
  return str(a.wallet) && str(a.network) && str(a.asset) && str(a.payTo) && typeof a.amount === 'string' && /^\d+$/.test(a.amount)
    && typeof a.resource === 'string' && HEX64.test(a.resource) && (a.ext === '' || (typeof a.ext === 'string' && HEX64.test(a.ext)));
}

/** True when a record body has exactly the form the payment state writes (references and transitions are checked separately) */
export function recordBodyOk(b: unknown): boolean {
  if (!isObj(b)) return false;
  switch (b.type) {
    case 'genesis': return keysAre(b, ['type', 'storeId', 'at']) && str(b.storeId) && iso(b.at);
    case 'intent': return keysAre(b, ['type', 'intentId', 'request', 'approval', 'approvalKey', 'at']) && typeof b.intentId === 'string' && INTENT_ID.test(b.intentId)
      && typeof b.request === 'string' && HEX64.test(b.request) && approvalOk(b.approval) && typeof b.approvalKey === 'string' && HEX64.test(b.approvalKey) && iso(b.at);
    case 'attempt': return keysAre(b, ['type', 'intentId', 'attemptId', 'msgHash', 'blockhash', 'lastValidBlockHeight', 'slot', 'at']) && typeof b.intentId === 'string' && INTENT_ID.test(b.intentId)
      && typeof b.attemptId === 'string' && ATTEMPT_ID.test(b.attemptId) && typeof b.msgHash === 'string' && HEX64.test(b.msgHash) && blockhashOk(b.blockhash)
      && uint(b.lastValidBlockHeight) && uint(b.slot) && iso(b.at);
    case 'signed': return keysAre(b, ['type', 'attemptId', 'sigHash', 'at']) && typeof b.attemptId === 'string' && ATTEMPT_ID.test(b.attemptId) && typeof b.sigHash === 'string' && HEX64.test(b.sigHash) && iso(b.at);
    case 'released':
    case 'ended_unreleased': return keysAre(b, ['type', 'attemptId', 'at']) && typeof b.attemptId === 'string' && ATTEMPT_ID.test(b.attemptId) && iso(b.at);
    case 'closed_unpaid': return keysAre(b, ['type', 'intentId', 'at']) && typeof b.intentId === 'string' && INTENT_ID.test(b.intentId) && iso(b.at);
    case 'result': return keysAre(b, ['type', 'attemptId', 'result', 'at'], ['anomaly']) && typeof b.attemptId === 'string' && ATTEMPT_ID.test(b.attemptId)
      && RESULT.includes(b.result as string) && iso(b.at) && (!('anomaly' in b) || (b.anomaly === true && b.result === 'unknown'));
    case 'service': return keysAre(b, ['type', 'intentId', 'service', 'at']) && typeof b.intentId === 'string' && INTENT_ID.test(b.intentId) && SERVICE.includes(b.service as string) && iso(b.at);
    default: return false;
  }
}
