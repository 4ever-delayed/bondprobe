// S2 §2-1: deep copy + freeze of objects that came from outside (SDK return values, public function inputs) without
// running any of their code. Proxies are refused before any property access; only own enumerable data properties of
// plain objects and dense arrays are read; cycles are refused; shared references are expanded and counted.
import { types } from 'node:util';

export interface CopyLimits { maxDepth: number; maxNodes: number; maxBytes: number }
export const DEFAULT_LIMITS: CopyLimits = { maxDepth: 32, maxNodes: 4096, maxBytes: 64 * 1024 };
/** Exact paths (dot-joined keys) where `undefined` means "key absent"; elsewhere `undefined` is refused. A path matches only
 * when no key on it is empty or contains '.', '[' or ']' (a literal key cannot stand for a nested path; R4b A3). */
export type UndefinedPaths = ReadonlySet<string>;

export class CopyRefused extends Error {
  constructor(readonly code: string) { super(code); }
}
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toJSON']);
/** Keys refused everywhere outside data crosses (safe-copy, strict JSON, jsonSafe): one private list behind a predicate, so
 * the checks cannot drift and no caller can change it (R4b v2 B1) */
export const isForbiddenKey = (k: string): boolean => FORBIDDEN_KEYS.has(k);

export function safeCopy<T = unknown>(input: unknown, undefinedPaths: UndefinedPaths = new Set(), limits: CopyLimits = DEFAULT_LIMITS): T {
  let nodes = 0, bytes = 0;
  const stack = new Set<object>();
  const count = (n: number) => { bytes += n; if (++nodes > limits.maxNodes || bytes > limits.maxBytes) throw new CopyRefused('too_large'); };
  const str = (s: string) => { if (LONE.test(s)) throw new CopyRefused('lone_surrogate'); count(s.length * 2 + 2); return s; };

  // path is null once a key on it could be read two ways; such a path never matches undefinedPaths
  function walk(v: unknown, depth: number, path: string | null): unknown {
    if (depth > limits.maxDepth) throw new CopyRefused('too_deep');
    if (v === null || typeof v === 'boolean') { count(4); return v; }
    if (typeof v === 'string') return str(v);
    if (typeof v === 'number') {
      if (!Number.isSafeInteger(v) || Object.is(v, -0)) throw new CopyRefused('number');
      count(16); return v;
    }
    if (typeof v !== 'object') throw new CopyRefused('type'); // undefined, bigint, symbol, function
    if (types.isProxy(v)) throw new CopyRefused('proxy');
    if (stack.has(v)) throw new CopyRefused('cycle');
    stack.add(v);
    try {
      const proto = Object.getPrototypeOf(v);
      const keys = Reflect.ownKeys(v);
      if (keys.some((k) => typeof k === 'symbol')) throw new CopyRefused('symbol_key');
      if (Array.isArray(v)) {
        if (proto !== Array.prototype) throw new CopyRefused('prototype');
        const lenD = Object.getOwnPropertyDescriptor(v, 'length')!;
        const len = lenD.value as number;
        if (keys.length !== len + 1) throw new CopyRefused('sparse_or_extra');
        const out: unknown[] = [];
        count(2);
        for (let i = 0; i < len; i++) {
          const d = Object.getOwnPropertyDescriptor(v, String(i));
          if (!d || !('value' in d) || !d.enumerable) throw new CopyRefused('accessor');
          if (d.value === undefined) throw new CopyRefused('undefined');
          out.push(walk(d.value, depth + 1, path === null ? null : `${path}[]`));
        }
        return Object.freeze(out);
      }
      if (proto !== Object.prototype && proto !== null) throw new CopyRefused('prototype');
      const out: Record<string, unknown> = {};
      count(2);
      for (const k of keys as string[]) {
        if (FORBIDDEN_KEYS.has(k)) throw new CopyRefused('forbidden_key');
        str(k);
        const d = Object.getOwnPropertyDescriptor(v, k)!;
        if (!('value' in d)) throw new CopyRefused('accessor');
        if (!d.enumerable) throw new CopyRefused('non_enumerable');
        const plainKey = k !== '' && !/[.[\]]/.test(k);
        const p = path === null || !plainKey ? null : path ? `${path}.${k}` : k;
        if (d.value === undefined) {
          if (p !== null && undefinedPaths.has(p)) continue;
          throw new CopyRefused('undefined');
        }
        Object.defineProperty(out, k, { value: walk(d.value, depth + 1, p), enumerable: true, writable: false, configurable: false });
      }
      return Object.freeze(out);
    } finally {
      stack.delete(v);
    }
  }
  return walk(input, 0, '') as T;
}

const TA = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (o: object, k: string) => Object.getOwnPropertyDescriptor(o, k)!.get! as (this: unknown) => unknown;
const taBuffer = getter(TA, 'buffer'), taOffset = getter(TA, 'byteOffset'), taLength = getter(TA, 'byteLength');
const abDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get as ((this: unknown) => boolean) | undefined;

/** Copies raw account bytes into fresh, unshared memory. Only exact Uint8Array/Buffer instances over a live ArrayBuffer. */
export function copyAccountBytes(x: unknown, maxBytes = 1024 * 1024): Uint8Array {
  // Brand checks, not only prototypes: a Uint16Array with a swapped prototype is not a Uint8Array (R4b A4)
  if (typeof x !== 'object' || x === null || types.isProxy(x) || !types.isUint8Array(x)) throw new CopyRefused('bytes_type');
  const proto = Object.getPrototypeOf(x);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) throw new CopyRefused('bytes_type');
  let buf: ArrayBuffer, off: number, len: number;
  try {
    buf = Reflect.apply(taBuffer, x, []) as ArrayBuffer;
    off = Reflect.apply(taOffset, x, []) as number; len = Reflect.apply(taLength, x, []) as number;
  } catch { throw new CopyRefused('bytes_type'); }
  if (types.isProxy(buf) || !types.isArrayBuffer(buf) || Object.getPrototypeOf(buf) !== ArrayBuffer.prototype) throw new CopyRefused('bytes_buffer');
  // ArrayBuffer.prototype.detached exists from Node 22; on an older runtime account bytes are refused (fails closed; R4b B7)
  if (!abDetached || Reflect.apply(abDetached, buf, [])) throw new CopyRefused('bytes_detached');
  if (len > maxBytes) throw new CopyRefused('too_large');
  const out = new Uint8Array(len);
  out.set(new Uint8Array(buf, off, len));
  return out;
}
