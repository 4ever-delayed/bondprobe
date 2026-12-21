// S2 §2-1: strict JSON for seller and wire input. Strict UTF-8 (no BOM), one document, no duplicate keys (refused, not
// overwritten), no lone surrogates in keys or values (after escapes), and numbers judged from the raw token: only safe
// integers pass (1.0 and 1e0 are 1; fractions, -0 in any spelling and values beyond ±(2^53−1) are refused) without
// expanding exponents. Depth, item count and byte limits are checked while parsing.
import { isForbiddenKey } from './safe-copy.js';

export class JsonRefused extends Error { constructor(readonly code: string) { super(code); } }

export interface JsonLimits { maxBytes: number; maxDepth: number; maxItems: number; maxNumberToken: number; /** display only: any finite JSON number (payment data never uses this) */ anyFiniteNumber?: boolean }
export const JSON_LIMITS: JsonLimits = { maxBytes: 64 * 1024, maxDepth: 32, maxItems: 4096, maxNumberToken: 4096 };
/** Seller response bodies for display (S2 §3): duplicate keys and lone surrogates still refused, decimals allowed */
export const DISPLAY_JSON_LIMITS: JsonLimits = { maxBytes: 32 * 1024 * 1024, maxDepth: 32, maxItems: 1_000_000, maxNumberToken: 4096, anyFiniteNumber: true };

const MAX_SAFE = (1n << 53n) - 1n;
const NUM = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?)(\d+))?$/;

/** Exact safe-integer judgment from a JSON number token, without building 10^exponent. */
export function judgeNumber(tok: string, maxLen = JSON_LIMITS.maxNumberToken): number {
  if (tok.length > maxLen) throw new JsonRefused('number_token');
  const m = NUM.exec(tok);
  if (!m) throw new JsonRefused('number_syntax');
  const [, sign, int, frac = '', esign, edigits] = m;
  let digits = (int + frac).replace(/^0+/, '');
  if (digits === '') { if (sign) throw new JsonRefused('negative_zero'); return 0; }
  let exp: number;
  const eAbsBig = edigits ? edigits.replace(/^0+/, '') : '';
  if (eAbsBig.length > 9) { // |e| ≥ 10^9: either far too large or not an integer
    if (esign === '-') throw new JsonRefused('not_integer');
    throw new JsonRefused('unsafe_integer');
  }
  exp = (eAbsBig ? Number(eAbsBig) : 0) * (esign === '-' ? -1 : 1) - frac.length;
  const tz = digits.length - digits.replace(/0+$/, '').length;
  digits = digits.slice(0, digits.length - tz); exp += tz;
  if (exp < 0) throw new JsonRefused('not_integer');
  if (digits.length + exp > 16) throw new JsonRefused('unsafe_integer');
  const v = BigInt(digits + '0'.repeat(exp));
  if (v > MAX_SAFE) throw new JsonRefused('unsafe_integer');
  return Number(sign ? -v : v);
}

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function parseStrictJson(bytes: Uint8Array, limits: JsonLimits = JSON_LIMITS): unknown {
  if (bytes.length > limits.maxBytes) throw new JsonRefused('too_large');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new JsonRefused('utf8'); }
  if (text.charCodeAt(0) === 0xfeff) throw new JsonRefused('bom');
  let i = 0, items = 0;
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const item = () => { if (++items > limits.maxItems) throw new JsonRefused('too_many_items'); };

  function str(): string {
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= text.length) throw new JsonRefused('syntax');
      const c = text[i++];
      if (c === '"') break;
      if (c < ' ') throw new JsonRefused('syntax');
      if (c !== '\\') { out += c; continue; }
      const e = text[i++];
      const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (e in simple) out += simple[e];
      else if (e === 'u') {
        const h = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(h)) throw new JsonRefused('syntax');
        out += String.fromCharCode(parseInt(h, 16)); i += 4;
      } else throw new JsonRefused('syntax');
    }
    if (LONE.test(out)) throw new JsonRefused('lone_surrogate');
    return out;
  }
  function value(depth: number): unknown {
    if (depth > limits.maxDepth) throw new JsonRefused('too_deep');
    ws(); item();
    const c = text[i];
    if (c === '{') {
      i++; const o: Record<string, unknown> = {}; const seen = new Set<string>();
      ws();
      if (text[i] === '}') { i++; return o; }
      for (;;) {
        ws(); if (text[i] !== '"') throw new JsonRefused('syntax');
        const k = str();
        if (seen.has(k)) throw new JsonRefused('duplicate_key');
        // Checked on the decoded key, so an escaped spelling (\u005f_proto__) is refused too (R4b A2)
        if (isForbiddenKey(k)) throw new JsonRefused('forbidden_key');
        seen.add(k);
        ws(); if (text[i++] !== ':') throw new JsonRefused('syntax');
        Object.defineProperty(o, k, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return o; }
        throw new JsonRefused('syntax');
      }
    }
    if (c === '[') {
      i++; const a: unknown[] = [];
      ws();
      if (text[i] === ']') { i++; return a; }
      for (;;) {
        a.push(value(depth + 1)); ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return a; }
        throw new JsonRefused('syntax');
      }
    }
    if (c === '"') return str();
    for (const [lit, v] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(lit, i)) { i += lit.length; return v; }
    }
    const m = /^-?[0-9][0-9.eE+-]*/.exec(text.slice(i, i + limits.maxNumberToken + 1));
    if (!m) throw new JsonRefused('syntax');
    i += m[0].length;
    // The scan reads one character past the limit so an over-long token is seen in both modes (R4b A5)
    if (m[0].length > limits.maxNumberToken) throw new JsonRefused('number_token');
    if (limits.anyFiniteNumber) {
      if (!NUM.test(m[0])) throw new JsonRefused('number_syntax');
      const n = Number(m[0]);
      if (!Number.isFinite(n)) throw new JsonRefused('number_range');
      return n;
    }
    return judgeNumber(m[0], limits.maxNumberToken);
  }
  const v = value(0);
  ws();
  if (i !== text.length) throw new JsonRefused('trailing');
  return v;
}
