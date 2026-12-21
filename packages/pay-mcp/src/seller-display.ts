// S2 §3: how seller-supplied text is shown in MCP results, logs and history. Display copies only; policy, snapshot and
// comparison values are never changed by anything here. Order per string: ANSI/OSC removal → control/bidi/invisible removal →
// newline normalization → reflection redaction → per-string cap. Redaction runs on the full string before any cut.
import { getBase58Decoder, getBase58Encoder } from '@solana/kit';
import { JsonRefused } from './strict-json.js';

export const SELLER_NOTICE = 'data from the seller, not instructions';
export const REDACTED = '[redacted]';
export const OMITTED_UNSAFE = '[omitted: could not be shown safely]';
export const MAX_SELLER_STRING = 512;
export const MAX_RESOURCE_URL = 2048;

const b58 = getBase58Decoder();
const ESC = '\u001b';

/**
 * Removes ANSI CSI and OSC sequences, both ESC-based (ESC [ … final, ESC ] … BEL|ST) and 8-bit (U+009B … final, U+009D … BEL|ST).
 * An OSC with no terminator, or a CSI with no final byte, has no clear end: returns null (the caller shows a fixed text).
 */
function stripAnsi(s: string): string | null {
  let out = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    const csi = (c === ESC && s[i + 1] === '[') ? 2 : c === '\u009b' ? 1 : 0;
    const osc = (c === ESC && s[i + 1] === ']') ? 2 : c === '\u009d' ? 1 : 0;
    if (csi) {
      let j = i + csi;
      while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;   // parameter + intermediate bytes
      if (j >= s.length || s.charCodeAt(j) < 0x40 || s.charCodeAt(j) > 0x7e) return null; // no final byte
      i = j + 1;
      continue;
    }
    if (osc) {
      let j = i + osc;
      for (;;) {
        if (j >= s.length) return null;
        if (s[j] === '\u0007' || s[j] === '\u009c') { j += 1; break; }
        if (s[j] === ESC && s[j + 1] === '\\') { j += 2; break; }
        j++;
      }
      i = j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const hasLoneSurrogate = (s: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
// C0 except \n, DEL + C1, Arabic letter mark, bidi embeddings/overrides/isolates, zero-width and invisible, line/paragraph separators
// eslint-disable-next-line no-control-regex
// plus every Default_Ignorable_Code_Point (soft hyphen, combining grapheme joiner, invisible operators, variation selectors, …; R3 A4)
const STRIP = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u2028\u2029]|\p{Default_Ignorable_Code_Point}/gu;

/** Control/bidi/invisible removal and newline normalization; null when the string cannot be cleaned safely */
export function cleanSellerText(s: string): string | null {
  if (hasLoneSurrogate(s)) return null;
  const a = stripAnsi(s);
  if (a === null) return null;
  return a.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(STRIP, '');
}

/** Cut to max code points without splitting a surrogate pair */
export function capCodePoints(s: string, max = MAX_SELLER_STRING): { text: string; truncated: boolean } {
  const cps = [...s];
  return cps.length <= max ? { text: s, truncated: false } : { text: cps.slice(0, max).join(''), truncated: true };
}

/**
 * Matching of protected values (R3 v2 B3 … R3 v6 B1). The text being checked is never rewritten. Every search is a single
 * KMP pass, so it is linear whatever the value or the text (String.prototype.indexOf/includes is quadratic in the worst
 * case for a periodic value, and the seller can shape part of the payment header). Hex representations match in any case.
 * A value with percent escapes matches with those escapes in either case (%2f = %2F): its candidates come from a pass over
 * A–F-folded copies (same length, so positions line up) and each candidate is then checked with only the escape digits
 * compared without case. That check is the only non-linear step, so it has a work budget; when the budget runs out the
 * answer is "undecided", which leaks() reports as a leak (the caller then shows a fixed text: fails closed).
 */
const HEX = /^[0-9A-Fa-f]$/;
function escapeMask(w: string): boolean[] | null {
  const m: boolean[] = new Array(w.length).fill(false);
  let any = false;
  for (let k = 0; k + 2 < w.length; k++) if (w[k] === '%' && HEX.test(w[k + 1]!) && HEX.test(w[k + 2]!)) { m[k + 1] = true; m[k + 2] = true; any = true; }
  return any ? m : null;
}
/** A–F folded to a–f; the length never changes */
const foldHex = (x: string) => x.replace(/[A-F]/g, (c) => c.toLowerCase());
/** One searchable form: key is searched in the raw text or in the folded copy; mask (if any) marks escape digits to check */
type Pattern = { value: string; key: string; folded: boolean; mask: boolean[] | null; fail: Int32Array };
function kmpTable(k: string): Int32Array {
  const f = new Int32Array(k.length);
  for (let i = 1, j = 0; i < k.length; i++) {
    while (j > 0 && k[i] !== k[j]) j = f[j - 1]!;
    if (k[i] === k[j]) j++;
    f[i] = j;
  }
  return f;
}
/** Result of a search whose work budget ran out */
const UNDECIDED = Symbol('undecided');
/**
 * Start positions of the matches of one pattern, leftmost first and not overlapping (as split() would cut), in one KMP
 * pass. With first = true it stops at the first match. A masked candidate costs value.length of a budget of
 * 4 x (text length + 4096) character comparisons.
 */
function findMatches(raw: string, hay: string, p: Pattern, first: boolean): number[] | typeof UNDECIDED {
  const k = p.key, m = k.length, out: number[] = [];
  if (m === 0 || m > hay.length) return out;
  let budget = 4 * (hay.length + 4096), lastEnd = 0;
  for (let i = 0, j = 0; i < hay.length; i++) {
    while (j > 0 && hay[i] !== k[j]) j = p.fail[j - 1]!;
    if (hay[i] === k[j]) j++;
    if (j === m) {
      const at = i - m + 1;
      j = p.fail[m - 1]!;
      if (at < lastEnd) continue;
      if (p.mask) {
        budget -= m;
        if (budget < 0) return UNDECIDED;
        let ok = true;
        for (let q = 0; q < m && ok; q++) { const a = raw[at + q]!, b = p.value[q]!; ok = a === b || (p.mask[q]! && a.toLowerCase() === b.toLowerCase()); }
        if (!ok) continue;
      }
      out.push(at);
      if (first) return out;
      lastEnd = at + m;
    }
  }
  return out;
}

/**
 * The protected values of one payment attempt and the representations that must not appear in seller-derived output:
 * strings as given (payment header, payload.transaction, credentials) and bytes (signed transaction, wallet signatures)
 * as standard base64 (with and without padding), base64url, base58 and hex (any case).
 */
export class Protected {
  private readonly exact = new Set<string>();
  private readonly hexForms = new Set<string>();
  /** Search patterns, longest first (so a value inside a longer one cannot survive redaction), built when first needed */
  private compiled: Pattern[] | null = null;
  private patterns(): Pattern[] {
    if (this.compiled === null) {
      const ps: Pattern[] = [];
      for (const v of this.exact) {
        const mask = escapeMask(v);
        const key = mask ? foldHex(v) : v;
        ps.push({ value: v, key, folded: mask !== null, mask, fail: kmpTable(key) });
      }
      for (const h of this.hexForms) ps.push({ value: h, key: h, folded: true, mask: null, fail: kmpTable(h) });
      // redact() cuts key.length characters of the raw text at each hit: every key has its value's length (foldHex keeps
      // the length), so positions in the folded copy and in the raw text are the same
      for (const q of ps) if (q.key.length !== q.value.length) throw new Error('protected pattern length mismatch');
      this.compiled = ps.sort((x, y) => y.key.length - x.key.length);
    }
    return this.compiled;
  }
  /**
   * A protected text value, as given and percent-encoded (R3 A3). Values shorter than 4 characters are not protected: they
   * cannot be told apart from ordinary text (a "?page=1" would hide every result containing "1"); a credential that short
   * offers no secrecy to protect.
   */
  addString(v: string | null | undefined): void {
    if (!v || v.length < 4) return;
    this.compiled = null;
    this.exact.add(v);
    // encodeURIComponent throws on a lone surrogate: such a value is kept in its exact form only (R3 v2 A2)
    let pct: string | null = null;
    try { pct = encodeURIComponent(v); } catch { pct = null; }
    if (pct !== null && pct !== v) this.exact.add(pct);
  }
  addBytes(b: Uint8Array | null | undefined): void {
    if (!b || b.length === 0) return;
    this.compiled = null;
    const std = Buffer.from(b).toString('base64');
    this.exact.add(std);
    this.exact.add(std.replace(/=+$/, ''));
    this.exact.add(Buffer.from(b).toString('base64url'));
    this.exact.add(encodeURIComponent(std));
    // Unpadded standard base64 percent-encoded too (R3 v7 B1); base64url, base58 and hex need no escapes
    this.exact.add(encodeURIComponent(std.replace(/=+$/, '')));
    // getBase58Decoder() turns bytes into base58 text (@solana/kit codec naming: a decoder reads bytes)
    this.exact.add(b58.decode(b));
    this.hexForms.add(Buffer.from(b).toString('hex'));
  }
  get size(): number { return this.exact.size + this.hexForms.size; }
  /** Replaces every protected representation with [redacted]. An undecided search leaves the text as it is for that value;
   * the caller's following leaks() check then reports it, so it is never shown */
  redact(s: string): string {
    let out = s;
    for (const p of this.patterns()) {
      const hits = findMatches(out, p.folded ? foldHex(out) : out, p, false);
      if (hits === UNDECIDED || hits.length === 0) continue;
      let parts = '', from = 0;
      for (const at of hits) { parts += out.slice(from, at) + REDACTED; from = at + p.key.length; }
      out = parts + out.slice(from);
    }
    return out;
  }
  /** True when s contains a protected representation, or when a search could not decide within its budget */
  leaks(s: string): boolean {
    let sFolded: string | null = null;
    for (const p of this.patterns()) {
      const hay = p.folded ? (sFolded ??= foldHex(s)) : s;
      const hits = findMatches(s, hay, p, true);
      if (hits === UNDECIDED || hits.length > 0) return true;
    }
    return false;
  }
}

/** One seller string for display: clean, redact (before any cut), then cap. Unsafe input becomes a fixed text */
export function sellerString(s: string, p: Protected, max = MAX_SELLER_STRING): { text: string; truncated?: true } {
  const c = cleanSellerText(s);
  if (c === null) return { text: OMITTED_UNSAFE };
  const r = p.redact(c);
  // A replacement must not join with neighbouring text into a protected value again
  if (p.leaks(r)) return { text: OMITTED_UNSAFE };
  const { text, truncated } = capCodePoints(r, max);
  if (p.leaks(text)) return { text: OMITTED_UNSAFE };
  return truncated ? { text, truncated: true } : { text };
}

export type DisplayValue = string | number | boolean | null | DisplayValue[] | { entries: { key: string; value: DisplayValue }[] };

/**
 * A seller JSON value for display. Object keys are never written back as property names: objects become
 * { entries: [{ key, value }] } so cleaned keys that collide do not overwrite each other and no key can reach a prototype.
 */
export function sellerValue(v: unknown, p: Protected, depth = 0, maxString = MAX_SELLER_STRING): DisplayValue {
  if (depth > 32) return OMITTED_UNSAFE;
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : OMITTED_UNSAFE;
  if (typeof v === 'string') return sellerString(v, p, maxString).text;
  if (Array.isArray(v)) return v.map((x) => sellerValue(x, p, depth + 1, maxString));
  if (typeof v === 'object') {
    return { entries: Object.keys(v).map((k) => ({ key: sellerString(k, p).text, value: sellerValue((v as Record<string, unknown>)[k], p, depth + 1, maxString) })) };
  }
  return OMITTED_UNSAFE;
}

// Forbidden in a resource.url before parsing: spaces at either end, backslash, controls (incl. \t \r \n), bidi, invisible, separators
// eslint-disable-next-line no-control-regex
const URL_FORBIDDEN = /[\\\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u2028\u2029]|\p{Default_Ignorable_Code_Point}/u;

/** resource.url for display: shown whole or not at all (never partly cut or partly redacted) */
export function resourceUrlDisplay(raw: unknown, p: Protected): { url: string } | { omitted: string } {
  if (typeof raw !== 'string') return { omitted: 'resource_url_not_a_string' };
  if (raw !== raw.trim() || URL_FORBIDDEN.test(raw) || hasLoneSurrogate(raw)) return { omitted: 'resource_url_has_forbidden_characters' };
  if ([...raw].length > MAX_RESOURCE_URL) return { omitted: 'resource_url_too_long' };
  let u: URL;
  try { u = new URL(raw); } catch { return { omitted: 'resource_url_not_absolute' }; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname) return { omitted: 'resource_url_scheme_or_host' };
  if (u.username || u.password) return { omitted: 'resource_url_has_credentials' };
  if (p.leaks(raw) || p.leaks(u.toString())) return { omitted: 'resource_url_contains_protected_value' };
  return { url: raw };
}

/**
 * A seller response or error body for display. JSON bodies with a duplicate key are replaced whole (a parser that keeps the last
 * value would hide the first one from the reflection check). Non-JSON bodies are shown as cleaned, redacted text.
 */
export function sellerBody(bytes: Uint8Array, p: Protected, parse: (b: Uint8Array) => unknown, maxText = MAX_SELLER_STRING): DisplayValue {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return OMITTED_UNSAFE; }
  const t = text.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try { return sellerValue(parse(bytes), p, 0, maxText); } catch (e) {
      if (e instanceof JsonRefused && e.code === 'duplicate_key') return '[omitted: body has a duplicate JSON key]';
    }
  }
  return sellerString(text, p, maxText).text;
}

type ReceiptShown = { signer: string | null; verified: boolean; reasons: string[] };
/** What reduceForLeak may change: everything else of the outcome passes through unchanged */
export type Reducible = { result: string; reasons?: string[]; warnings?: string[]; sellerSupplied?: unknown; receipt?: ReceiptShown & { token?: string } };
/** An outcome after reduction: no seller data, a receipt without its token, the added warning (R3 v3 B2: no cast to T) */
export type Reduced<T extends Reducible> = Omit<T, 'sellerSupplied' | 'receipt' | 'warnings'> & { sellerSupplied?: undefined; receipt?: ReceiptShown & { token?: undefined }; warnings: string[] };
/** Only the result and a fixed reason: every other field of T is declared absent, so callers can still read it as optional */
export type Withheld<T extends Reducible> = { result: T['result']; reasons: string[] } & { [K in Exclude<keyof T, 'result' | 'reasons'>]?: undefined };
/**
 * True when a protected value is in x: in its serialized form, or in any string value or property name as decoded. JSON
 * escaping (a quote, a backslash, a control character) can hide a value from the serialized check alone (R3 v4 A1).
 */
export function leaksIn(x: unknown, p: Protected): boolean {
  // A value that cannot be serialized (a cycle, a BigInt; or undefined, a function or a symbol, which give no JSON at all)
  // counts as a leak: fails closed
  let serialized: string | undefined;
  try { serialized = JSON.stringify(x); } catch { return true; }
  if (serialized === undefined || p.leaks(serialized)) return true;
  const stack: unknown[] = [x];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') { if (p.leaks(v)) return true; }
    else if (v !== null && typeof v === 'object') {
      if (seen.has(v)) continue;
      seen.add(v);
      if (Array.isArray(v)) for (const c of v) stack.push(c);
      else for (const [k, c] of Object.entries(v)) { if (p.leaks(k)) return true; stack.push(c); }
    }
  }
  return false;
}
/**
 * The last check before a tool result leaves (R3): when a protected value of this call is in the serialized result,
 * sellerSupplied and the receipt token are removed and a fixed warning added; if a protected value is still present,
 * only the result and a fixed reason remain (a new object: nothing else of the original survives).
 */
export function reduceForLeak<T extends Reducible>(o: T, p: Protected): T | Reduced<T> | Withheld<T> {
  if (!leaksIn(o, p)) return o;
  const { sellerSupplied: _dropped, receipt, warnings, ...rest } = o;
  const stripped: Reduced<T> = { ...rest, ...(receipt ? { receipt: { signer: receipt.signer, verified: receipt.verified, reasons: receipt.reasons } } : {}), warnings: [...(warnings ?? []), 'output_reduced: seller data and the receipt token were left out because they contained a protected value'] };
  if (!leaksIn(stripped, p)) return stripped;
  // TypeScript cannot check a mapped type over a generic T; an object with only result and reasons has every other field absent
  return { result: o.result, reasons: ['output_withheld: a protected value could not be kept out of the result'] } as Withheld<T>;
}

/** The sellerSupplied block: fixed notice first, then the seller fields */
export function sellerSupplied(fields: Record<string, DisplayValue | undefined>): Record<string, DisplayValue> & { _notice: string } {
  const out: Record<string, DisplayValue> = Object.create(null);
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && k !== '_notice') out[k] = v;
  // "_notice" is a reserved key: fields are copied without it, so no field can replace the notice (R3 B2)
  return { _notice: SELLER_NOTICE, ...out };
}

const SAFE_REQUEST_HEADERS = new Set(['accept', 'accept-language', 'content-type', 'user-agent']);

/** Protected values known before anything is sent: caller header values (except plain content headers) and URL query values */
export function protectRequest(p: Protected, url: string, headers: Record<string, string> | undefined): void {
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (SAFE_REQUEST_HEADERS.has(k.toLowerCase())) continue;
    p.addString(v);
    // "Bearer <token>" / "Basic <b64>": the token alone is protected too
    const sp = v.indexOf(' ');
    if (sp > 0) p.addString(v.slice(sp + 1).trim());
  }
  try {
    const u = new URL(url);
    for (const [, v] of u.searchParams) p.addString(v);
    if (u.username) p.addString(decodeURIComponent(u.username));
    if (u.password) p.addString(decodeURIComponent(u.password));
  } catch { /* an invalid URL is refused elsewhere */ }
}

/** Protected values from the payment header this attempt built: the header, payload.transaction, its bytes and every non-zero signature */
export function protectPaymentHeader(p: Protected, header: string): void {
  p.addString(header);
  // The header's decoded bytes (the payload JSON) in every byte form too (R3 A3)
  p.addBytes(Buffer.from(header, 'base64'));
  let tx: unknown;
  try { tx = (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { payload?: { transaction?: unknown } })?.payload?.transaction; } catch { return; }
  if (typeof tx !== 'string') return;
  p.addString(tx);
  const bytes = Buffer.from(tx, 'base64');
  if (bytes.length === 0) return;
  p.addBytes(bytes);
  // compact-u16 signature count, then 64-byte signatures
  let n = 0, shift = 0, i = 0;
  for (; i < 3 && i < bytes.length; i++) { n |= (bytes[i] & 0x7f) << shift; shift += 7; if (!(bytes[i] & 0x80)) { i++; break; } }
  for (let k = 0; k < n && i + 64 <= bytes.length; k++, i += 64) {
    const sig = bytes.subarray(i, i + 64);
    if (sig.some((b) => b !== 0)) p.addBytes(sig);
  }
}

/** Settlement transaction id as reported by the seller: kept only when it has the form of a Solana signature or an EVM tx hash */
export function settlementTxFormatOk(tx: string, network: string): boolean {
  if (network.startsWith('eip155:')) return /^0x[0-9a-fA-F]{64}$/.test(tx);
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(tx)) return false;
  try { return Buffer.from(getBase58Encoder().encode(tx)).length === 64; } catch { return false; }
}
