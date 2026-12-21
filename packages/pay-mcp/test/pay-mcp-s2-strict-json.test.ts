// S2 §2-1 strict JSON: raw number judgment, duplicate keys, UTF-8, surrogates, limits.
import { describe, expect, it } from 'vitest';
import { DISPLAY_JSON_LIMITS, judgeNumber, JsonRefused, parseStrictJson } from '../src/strict-json.js';

const p = (s: string | Uint8Array) => parseStrictJson(typeof s === 'string' ? new TextEncoder().encode(s) : s);
const code = (f: () => unknown) => { try { f(); return 'ok'; } catch (e) { return e instanceof JsonRefused ? e.code : `other:${(e as Error).message}`; } };

describe('S2 judgeNumber', () => {
  it('accepts safe integers in any exact spelling', () => {
    for (const [t, v] of [['0', 0], ['1', 1], ['1.0', 1], ['1e0', 1], ['10e-1', 1], ['1.5e1', 15], ['9007199254740991', 2 ** 53 - 1], ['-9007199254740991', -(2 ** 53 - 1)], ['0.0e5', 0]] as const) expect(judgeNumber(t)).toBe(v);
  });
  it('refuses fractions, unsafe integers, -0 in any spelling, huge exponents without expanding them', () => {
    expect(code(() => judgeNumber('0.5'))).toBe('not_integer');
    expect(code(() => judgeNumber('1.0000000000000001'))).toBe('not_integer');
    expect(code(() => judgeNumber('9007199254740991.1'))).toBe('not_integer');
    expect(code(() => judgeNumber('9007199254740992'))).toBe('unsafe_integer');
    expect(code(() => judgeNumber('9007199254740993'))).toBe('unsafe_integer');
    for (const t of ['-0', '-0.0', '-0e0']) expect(code(() => judgeNumber(t))).toBe('negative_zero');
    const t0 = Date.now();
    expect(code(() => judgeNumber('1e999999999'))).toBe('unsafe_integer');
    expect(code(() => judgeNumber('1e-999999999'))).toBe('not_integer');
    expect(code(() => judgeNumber('1e99999999999999999999'))).toBe('unsafe_integer');
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe('S2 parseStrictJson', () => {
  it('parses a normal document', () => {
    expect(p('{"x402Version":2,"accepts":[{"amount":"10000","a":null,"b":true}]}')).toEqual({ x402Version: 2, accepts: [{ amount: '10000', a: null, b: true }] });
  });
  it('refuses duplicate keys at any depth (not last-wins)', () => {
    expect(code(() => p('{"a":1,"a":2}'))).toBe('duplicate_key');
    expect(code(() => p('{"x":{"b":"secret","b":"ok"}}'))).toBe('duplicate_key');
    expect(code(() => p('{"a":1,"\\u0061":2}'))).toBe('duplicate_key');
  });
  it('refuses bad UTF-8, a BOM, lone surrogates from escapes; accepts valid pairs', () => {
    expect(code(() => p(Uint8Array.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])))).toBe('utf8');
    expect(code(() => p(Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{}')])))).toBe('bom');
    expect(code(() => p('{"a":"\\ud800"}'))).toBe('lone_surrogate');
    expect(code(() => p('{"\\udc00":1}'))).toBe('lone_surrogate');
    expect(p('{"a":"\\ud83d\\ude00"}')).toEqual({ a: '\u{1F600}' });
  });
  it('refuses truncated, trailing data and bad syntax', () => {
    for (const s of ['{"a":1', '{"a":1}}', '{"a":1} x', '[1,]', '{a:1}', '01', '1.', '"\t"']) expect(code(() => p(s))).not.toBe('ok');
  });
  it('enforces depth, item and byte limits', () => {
    expect(code(() => p('['.repeat(40) + ']'.repeat(40)))).toBe('too_deep');
    expect(code(() => p(`[${new Array(5000).fill(0).join(',')}]`))).toBe('too_many_items');
    expect(code(() => p(`"${'a'.repeat(70000)}"`))).toBe('too_large');
  });
  it('refuses prototype-related keys, also when escaped (R4b A2); refuses an over-long number token in display mode (R4b A5)', () => {
    for (const k of ['__proto__', '\\u005f_proto__', 'constructor', 'prototype', 'toJSON']) expect(code(() => p(`{"a":{"${k}":{"x":1}}}`))).toBe('forbidden_key');
    expect(code(() => p('{"proto":1,"constructorX":2}'))).toBe('ok');
    const long = '0'.repeat(4097);
    expect(code(() => parseStrictJson(new TextEncoder().encode(long), DISPLAY_JSON_LIMITS))).toBe('number_token');
    expect(code(() => parseStrictJson(new TextEncoder().encode('0'.repeat(4096)), DISPLAY_JSON_LIMITS))).toBe('number_syntax');
  });
});
