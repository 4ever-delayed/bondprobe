// S2 §3 seller display rules (unit): cleaning, reflection redaction before cutting, {key,value} entries, resource.url whole-or-nothing.
import { describe, expect, it } from 'vitest';
import { getBase58Decoder } from '@solana/kit';
import { capCodePoints, cleanSellerText, OMITTED_UNSAFE, Protected, REDACTED, resourceUrlDisplay, SELLER_NOTICE, sellerBody, sellerString, sellerSupplied, sellerValue } from '../src/seller-display.js';
import { parseStrictJson } from '../src/strict-json.js';

const SIG = new Uint8Array(64).map((_, i) => (i * 7 + 3) & 0xff);
const prot = () => { const p = new Protected(); p.addBytes(SIG); p.addString('PAYMENT-HEADER-VALUE-xyz'); return p; };
const enc = (s: string) => new TextEncoder().encode(s);

describe('S2 seller display — cleaning', () => {
  it('removes ANSI CSI/OSC (ESC and 8-bit), controls, bidi, invisible, separators; normalizes newlines', () => {
    expect(cleanSellerText('a\u001b[31mred\u001b[0m b')).toBe('ared b');
    expect(cleanSellerText('x\u001b]8;;https://evil\u0007link\u001b]8;;\u001b\\y')).toBe('xlinky');
    expect(cleanSellerText('a\u009b1;2mb\u009d0;t\u009cc')).toBe('abc');
    expect(cleanSellerText('l1\r\nl2\rl3\nl4')).toBe('l1\nl2\nl3\nl4');
    expect(cleanSellerText('p\u202eay\u2066\u200bme\ufeff\u2028\u0000\u0085\t')).toBe('payme');
  });
  it('unterminated OSC, CSI without final byte and lone surrogates cannot be cleaned → null (fixed text)', () => {
    expect(cleanSellerText('ok\u001b]0;title never ends')).toBeNull();
    expect(cleanSellerText('ok\u001b[12')).toBeNull();
    expect(cleanSellerText('a\ud800b')).toBeNull();
    expect(sellerString('a\udc00', new Protected()).text).toBe(OMITTED_UNSAFE);
  });
  it('cap keeps surrogate pairs whole', () => {
    expect(capCodePoints('😀😀😀', 2)).toEqual({ text: '😀😀', truncated: true });
  });
});

describe('S2 seller display — reflection', () => {
  const b58 = getBase58Decoder().decode(SIG);
  const forms = [Buffer.from(SIG).toString('base64'), Buffer.from(SIG).toString('base64').replace(/=+$/, ''), Buffer.from(SIG).toString('base64url'), b58, Buffer.from(SIG).toString('hex'), Buffer.from(SIG).toString('hex').toUpperCase(), 'PAYMENT-HEADER-VALUE-xyz'];
  it('every representation of a protected value is replaced, in keys and values', () => {
    const p = prot();
    for (const f of forms) {
      expect(sellerString(`echo: ${f} end`, p).text).toBe(`echo: ${REDACTED} end`);
      const v = sellerValue({ [f]: f }, p) as { entries: { key: string; value: string }[] };
      expect(v.entries[0]).toEqual({ key: REDACTED, value: REDACTED });
    }
  });
  it('redaction happens before cutting: a value straddling the 512 cap never leaks a prefix-cut copy past the check', () => {
    const p = prot();
    const s = 'x'.repeat(500) + b58;
    const out = sellerString(s, p);
    expect(out.text).toBe('x'.repeat(500) + REDACTED);
    expect(p.leaks(out.text)).toBe(false);
  });
  it('control characters inside a protected value do not hide it (cleaning runs before redaction)', () => {
    const p = prot();
    const hidden = b58.slice(0, 10) + '\u200b' + b58.slice(10);
    expect(sellerString(hidden, p).text).toBe(REDACTED);
  });
});

describe('S2 seller display — structure', () => {
  it('objects become {key,value} entries; colliding cleaned keys both survive; __proto__ is just data', () => {
    const p = new Protected();
    const v = sellerValue(JSON.parse('{"a\\u200b":1,"a":2,"__proto__":{"polluted":true}}'), p) as { entries: { key: string; value: unknown }[] };
    expect(v.entries.map((e) => e.key)).toEqual(['a', 'a', '__proto__']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  it('sellerSupplied starts with the fixed notice', () => {
    const s = sellerSupplied({ description: 'd', extra: undefined });
    expect(Object.keys(s)).toEqual(['_notice', 'description']);
    expect(s._notice).toBe(SELLER_NOTICE);
  });
  it('bodies: duplicate JSON key replaces the whole body; invalid UTF-8 omitted; text is cleaned and redacted', () => {
    const p = prot();
    expect(sellerBody(enc('{"a":1,"a":"PAYMENT-HEADER-VALUE-xyz"}'), p, (b) => parseStrictJson(b))).toBe('[omitted: body has a duplicate JSON key]');
    expect(sellerBody(new Uint8Array([0xff, 0xfe]), p, (b) => parseStrictJson(b))).toBe(OMITTED_UNSAFE);
    expect(sellerBody(enc('<b>PAYMENT-HEADER-VALUE-xyz</b>\u001b[2J'), p, (b) => parseStrictJson(b))).toBe(`<b>${REDACTED}</b>`);
    expect(sellerBody(enc('{"ok":true,"n":[1,"x"]}'), p, (b) => parseStrictJson(b))).toEqual({ entries: [{ key: 'ok', value: true }, { key: 'n', value: [1, 'x'] }] });
  });
});

describe('S2 seller display — resource.url', () => {
  const p = prot();
  it('shown whole when valid', () => {
    expect(resourceUrlDisplay('https://api.good.test/paid?x=1', p)).toEqual({ url: 'https://api.good.test/paid?x=1' });
  });
  it('omitted, never cut or partly redacted, when anything is wrong', () => {
    const cases: [unknown, string][] = [
      [42, 'resource_url_not_a_string'],
      [' https://a.test/', 'resource_url_has_forbidden_characters'],
      ['https://a.test/\tx', 'resource_url_has_forbidden_characters'],
      ['https://a.test\\x', 'resource_url_has_forbidden_characters'],
      ['https://a.test/\u202ex', 'resource_url_has_forbidden_characters'],
      [`https://a.test/${'x'.repeat(2100)}`, 'resource_url_too_long'],
      ['/relative', 'resource_url_not_absolute'],
      ['javascript://a.test/', 'resource_url_scheme_or_host'],
      ['https://u:p@a.test/', 'resource_url_has_credentials'],
      ['https://a.test/?sig=PAYMENT-HEADER-VALUE-xyz', 'resource_url_contains_protected_value'],
    ];
    for (const [raw, why] of cases) expect(resourceUrlDisplay(raw, p)).toEqual({ omitted: why });
  });
});
