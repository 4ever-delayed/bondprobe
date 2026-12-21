// S2 §2-1 safe copy: no code from the input runs; only plain data passes.
import { describe, expect, it } from 'vitest';
import { copyAccountBytes, CopyRefused, safeCopy } from '../src/safe-copy.js';

const code = (f: () => unknown) => { try { f(); return 'ok'; } catch (e) { return e instanceof CopyRefused ? e.code : `other:${(e as Error).message}`; } };

describe('S2 safeCopy', () => {
  it('copies and freezes plain data; key order kept', () => {
    const src = { b: 1, a: ['x', { c: null, d: true }] };
    const out = safeCopy<typeof src>(src);
    expect(out).toEqual(src);
    expect(Object.isFrozen(out) && Object.isFrozen(out.a) && Object.isFrozen(out.a[1])).toBe(true);
    src.b = 2;
    expect(out.b).toBe(1);
  });
  it('refuses proxies (also revoked) without running a trap', () => {
    let ran = 0;
    const p = new Proxy({}, { ownKeys() { ran++; return []; }, getPrototypeOf() { ran++; return Object.prototype; } });
    expect(code(() => safeCopy({ a: p }))).toBe('proxy');
    const r = Proxy.revocable({}, {}); r.revoke();
    expect(code(() => safeCopy(r.proxy))).toBe('proxy');
    expect(ran).toBe(0);
  });
  it('refuses getters without calling them, symbols, toJSON, non-enumerable, class instances, forbidden keys', () => {
    let called = 0;
    expect(code(() => safeCopy(Object.defineProperty({}, 'x', { get() { called++; return 1; }, enumerable: true })))).toBe('accessor');
    expect(called).toBe(0);
    expect(code(() => safeCopy({ [Symbol('s')]: 1 }))).toBe('symbol_key');
    expect(code(() => safeCopy({ toJSON: 1 }))).toBe('forbidden_key');
    expect(code(() => safeCopy(Object.defineProperty({}, 'h', { value: 1, enumerable: false })))).toBe('non_enumerable');
    expect(code(() => safeCopy(new Date()))).toBe('prototype');
    expect(code(() => safeCopy(JSON.parse('{"__proto__":{"x":1}}')))).toBe('forbidden_key');
  });
  it('refuses sparse arrays and arrays with extra properties', () => {
    const sparse: unknown[] = [1]; sparse[2] = 3;
    expect(code(() => safeCopy(sparse))).toBe('sparse_or_extra');
    const extra = Object.assign([1], { x: 1 });
    expect(code(() => safeCopy(extra))).toBe('sparse_or_extra');
  });
  it('refuses unsafe numbers, -0, NaN, Infinity, bigint, lone surrogates', () => {
    for (const v of [2 ** 53, -0, NaN, Infinity, 0.5]) expect(code(() => safeCopy({ v }))).toBe('number');
    expect(code(() => safeCopy({ v: 1n }))).toBe('type');
    expect(code(() => safeCopy({ v: '\uD800' }))).toBe('lone_surrogate');
    expect(code(() => safeCopy({ ['\uDC00']: 1 }))).toBe('lone_surrogate');
    expect(code(() => safeCopy({ v: '\uD83D\uDE00' }))).toBe('ok');
  });
  it('undefined only at listed exact paths; refused elsewhere, including same-named nested keys', () => {
    const paths = new Set(['resource', 'extensions', 'accepted.extra.memo']);
    expect(safeCopy({ resource: undefined, accepted: { extra: { memo: undefined } } }, paths)).toEqual({ accepted: { extra: {} } });
    expect(code(() => safeCopy({ other: { resource: undefined } }, paths))).toBe('undefined');
  });
  it('R4b A3: a literal key that looks like a nested path cannot stand for it', () => {
    const paths = new Set(['extra.memo']);
    expect(code(() => safeCopy({ 'extra.memo': undefined }, paths))).toBe('undefined');
    expect(code(() => safeCopy({ extra: { memo: undefined } }, paths))).toBe('ok');
    expect(code(() => safeCopy({ '': { memo: undefined } }, new Set(['.memo'])))).toBe('undefined');
    expect(code(() => safeCopy({ 'a[]': undefined }, new Set(['a[]'])))).toBe('undefined');
  });
  it('R4b A4: a Uint16Array given the Uint8Array prototype is refused', () => {
    const u16 = new Uint16Array([1, 2]);
    Object.setPrototypeOf(u16, Uint8Array.prototype);
    expect(code(() => copyAccountBytes(u16))).toBe('bytes_type');
  });
  it('refuses cycles; counts shared references expanded', () => {
    const a: Record<string, unknown> = {}; a.self = a;
    expect(code(() => safeCopy(a))).toBe('cycle');
    const shared = { s: 'x'.repeat(1000) };
    const many = { list: Array.from({ length: 100 }, () => shared) };
    expect(code(() => safeCopy(many))).toBe('too_large');
  });
});

describe('S2 copyAccountBytes', () => {
  it('copies only the viewed range of a pooled Buffer into fresh memory', () => {
    const b = Buffer.from([1, 2, 3]);
    const c = copyAccountBytes(b);
    expect([...c]).toEqual([1, 2, 3]);
    expect(c.buffer.byteLength).toBe(3);
    b[0] = 9;
    expect(c[0]).toBe(1);
  });
  it('refuses subclasses, other typed arrays, shared memory, detached buffers, proxies', () => {
    class Sub extends Uint8Array {}
    expect(code(() => copyAccountBytes(new Sub(2)))).toBe('bytes_type');
    expect(code(() => copyAccountBytes(new Uint16Array(2)))).toBe('bytes_type');
    expect(code(() => copyAccountBytes(new Uint8Array(new SharedArrayBuffer(4))))).toBe('bytes_buffer');
    const ab = new ArrayBuffer(4); const u = new Uint8Array(ab); structuredClone(ab, { transfer: [ab] });
    expect(code(() => copyAccountBytes(u))).toBe('bytes_detached');
    expect(code(() => copyAccountBytes(new Proxy(new Uint8Array(2), {})))).toBe('bytes_type');
  });
  it('ignores an instance-level byteLength override', () => {
    const u = new Uint8Array([1, 2]);
    Object.defineProperty(u, 'byteLength', { get: () => 1000 });
    expect(copyAccountBytes(u).length).toBe(2);
  });
});
