// Seller 402 check (queue 161): `bondprobe-pay-server check <url>` reads a 402 like a buyer, without a wallet.
// Shapes taken from the read-only compatibility run (queue 160): relative or http resource.url, v1 body only, MPP, zero amount.
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import { bazaarInputRequest, missingRequiredInput, check402Url, check402UrlWithPrices, CHECK_HELP, checkDiscoveryUrl, errorJson, findingsJson, formatFindings, inspect402, inspectDiscovery, openapiMatchPath, paidUsdc402, parseCheckArgs, requestFailedMessage, wantsCheckHelp, type Answer } from '@bondprobe/pay-server/check402';

const SOL = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const URL0 = 'https://seller.example/paid';
const sol = (o: Record<string, unknown> = {}) => ({ scheme: 'exact', network: SOL, asset: USDC, amount: '2000', payTo: '11111111111111111111111111111111', maxTimeoutSeconds: 60, extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4' }, ...o });
const base = (o: Record<string, unknown> = {}) => ({ scheme: 'exact', network: 'eip155:8453', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '2000', payTo: '0x' + 'ab'.repeat(20), maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' }, ...o });
const pr = (o: Record<string, unknown> = {}) => ({ x402Version: 2, resource: { url: URL0, description: 'Price of one thing', mimeType: 'application/json' }, accepts: [sol()], ...o });
const answer = (p: unknown, extra: Partial<Answer> = {}): Answer => {
  const h = p === null ? null : encodePaymentRequiredHeader(p as never);
  return { status: 402, header: (n) => (n === 'payment-required' ? h : null), body: '{}', ...extra };
};
const codes = (a: Answer) => inspect402(a, URL0).map((x) => `${x.level}:${x.code}`);

describe('inspect402', () => {
  it('a well-formed Solana + Base 402 has nothing to fix', () => {
    const list = inspect402(answer(pr({ accepts: [sol(), base()] })), URL0);
    expect(list.filter((x) => x.level === 'fix')).toEqual([]);
    expect(list.filter((x) => x.code === 'price').map((x) => x.message)).toEqual(['accepts[0]: Solana mainnet, 0.002 USDC (amount "2000").', 'accepts[1]: Base, 0.002 USDC (amount "2000").']);
    expect(formatFindings(list)).toMatch(/Nothing to fix found\. Nothing was signed or paid\.$/);
  });
  it('notes when a refused first option stops the whole official client although a later one is payable (queue 426)', () => {
    const noFee = sol({ extra: { name: 'USD Coin', version: '2' } });
    const both = inspect402(answer(pr({ accepts: [noFee, base()] })), URL0);
    const n = both.find((x) => x.code === 'first_option_blocks')!;
    expect(n.level).toBe('note');
    expect(n.message).toMatch(/^accepts\[0\] has fee_payer, .*accepts\[1\] is payable/);
    expect(both.filter((x) => x.level === 'fix').map((x) => x.code)).toEqual(['fee_payer']);
    expect(codes(answer(pr({ accepts: [base({ extra: { invoiceId: 'x' } }), sol()] })))).toContain('note:first_option_blocks');
    // payable first option, refused later option, single option, or nothing payable later: no note
    expect(codes(answer(pr({ accepts: [base(), noFee] })))).not.toContain('note:first_option_blocks');
    expect(codes(answer(pr({ accepts: [noFee] })))).not.toContain('note:first_option_blocks');
    expect(codes(answer(pr({ accepts: [noFee, base({ extra: {} })] })))).not.toContain('note:first_option_blocks');
    // a v1 network name in accepts[0] is skipped by the client's own filter, so it does not block
    expect(codes(answer(pr({ accepts: [base({ network: 'base' }), sol()] })))).not.toContain('note:first_option_blocks');
  });
  it('flags the resource.url shapes seen in the compatibility run', () => {
    expect(codes(answer(pr({ resource: { url: '/paid?q=1', description: 'x', mimeType: 'application/json' } })))).toContain('fix:resource_url_relative');
    expect(codes(answer(pr({ resource: { url: 'http://seller.example/paid', description: 'x', mimeType: 'application/json' } })))).toContain('fix:resource_url_http');
    expect(codes(answer(pr({ resource: { url: 'https://other.example/paid', description: 'x', mimeType: 'application/json' } })))).toContain('note:resource_url_host');
  });
  it('notes a Solana option that allows version-1 settlement transactions (queue 348)', () => {
    const fp = '2wKupLR9q6wXYppw8Gr2NvCxKnLcwqiYrNjwH1W8Fm7Z';
    const v01 = inspect402(answer(pr({ accepts: [sol({ extra: { feePayer: fp, transactionVersions: [0, 1] } }), base()] })), URL0);
    expect(v01.filter((x) => x.code === 'tx_version_1').map((x) => `${x.level}:${x.message.slice(0, 11)}`)).toEqual(['note:accepts[0]:']);
    expect(v01.find((x) => x.code === 'tx_version_1')!.message).toMatch(/maxSupportedTransactionVersion: 1/);
    expect(v01.filter((x) => x.level === 'fix')).toEqual([]);
    expect(codes(answer(pr({ accepts: [sol({ extra: { feePayer: fp, transactionVersions: [0] } })] })))).not.toContain('note:tx_version_1');
    expect(codes(answer(pr()))).not.toContain('note:tx_version_1');
    expect(codes(answer(pr({ accepts: [base({ extra: { name: 'USD Coin', version: '2', transactionVersions: [0, 1] } })] })))).not.toContain('note:tx_version_1');
  });
  it('an x402 v1 object in the PAYMENT-REQUIRED header is a note, not version/amount/network fixes (queue 404)', () => {
    // Shape seen 2026-12-05 on a live seller: the official @x402/core 2.31 client decodes it and pays with X-PAYMENT (v1)
    const v1opt = { scheme: 'exact', network: 'base', maxAmountRequired: '750000', resource: URL0, description: 'x', mimeType: 'application/json', payTo: '0x' + 'ab'.repeat(20), maxTimeoutSeconds: 120, asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', extra: { name: 'USD Coin', version: '2' } };
    const c = codes(answer({ x402Version: 1, accepts: [v1opt] }));
    expect(c).toContain('note:v1_header');
    for (const x of ['fix:version', 'fix:amount_field', 'fix:network_name']) expect(c).not.toContain(x);
    expect(c.filter((x) => x.startsWith('fix:'))).toEqual([]);
    // the rest is still checked against the CAIP-2 network: a missing EIP-712 domain stays a fix
    expect(codes(answer({ x402Version: 1, accepts: [{ ...v1opt, extra: {} }] }))).toContain('fix:eip712_domain');
    expect(codes(answer({ x402Version: 1, accepts: [{ ...v1opt, network: 'solana', asset: USDC, payTo: '11111111111111111111111111111111', extra: {} }] }))).toContain('fix:fee_payer');
    // a v2 object with v1 field names keeps the fixes; an unknown version keeps fix:version
    const v2bad = codes(answer(pr({ accepts: [{ ...v1opt }] })));
    for (const x of ['fix:amount_field', 'fix:network_name']) expect(v2bad).toContain(x);
    expect(codes(answer(pr({ x402Version: 3 })))).toContain('fix:version');
  });
  it('flags option problems', () => {
    const c = codes(answer(pr({ accepts: [sol({ amount: '0' }), sol({ amount: '0.01' }), sol({ extra: {} }), base({ extra: {} }), sol({ network: 'solana' }), sol({ scheme: 'flat' }), sol({ payTo: '0xabc' })] })));
    for (const x of ['fix:amount_zero', 'fix:amount_format', 'fix:fee_payer', 'fix:eip712_domain', 'fix:network_name', 'fix:scheme', 'fix:payto_format']) expect(c).toContain(x);
    expect(codes(answer(pr({ accepts: [] })))).toContain('fix:accepts_empty');
    expect(codes(answer(pr({ accepts: [sol({ network: 'eip155:137' })] })))).toContain('note:network_other');
    // Look-alike names (seen on a public x402 test bench): a fix that names the CAIP-2 id, not a note
    const la = answer(pr({ accepts: [sol({ network: 'solana-mainnet' })] }));
    expect(codes(la)).toContain('fix:network_name');
    expect(codes(la)).not.toContain('note:network_other');
    expect(JSON.stringify(inspect402(la, URL0))).toContain('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
    expect(JSON.stringify(inspect402(answer(pr({ accepts: [sol({ network: 'base-mainnet' })] })), URL0))).toContain('eip155:8453');
  });
  it('reads the non-v2 shapes', () => {
    expect(codes(answer(null, { body: JSON.stringify({ x402Version: 1, accepts: [{}] }) }))).toEqual(['note:v1_body_only']);
    expect(codes(answer(null, { header: (n) => (n === 'www-authenticate' ? 'Payment id="1"' : null) }))).toEqual(['note:mpp']);
    expect(codes(answer(null))).toEqual(['fix:header_missing']);
    expect(codes(answer(null, { body: JSON.stringify({ x402Version: 2, accepts: [{}] }) }))).toEqual(['fix:v2_body_only']);
    // hosting platform 402s (12-04 Index run): not an x402 server answer
    expect(codes(answer(null, { header: (n) => (n === 'x-vercel-error' ? 'DEPLOYMENT_DISABLED' : null), body: '{"error":{"code":"402","message":"Payment required"}}' }))).toEqual(['fix:host_platform_402']);
    expect(codes(answer(null, { body: '{"type":"router_limit_exceeded","message":"This project has reached its resource limit.","code":402}' }))).toEqual(['fix:host_platform_402']);
    expect(codes({ status: 402, header: (n) => (n === 'payment-required' ? '%%%' : null), body: '' })).toEqual(['fix:header_undecodable']);
    expect(codes({ status: 200, header: () => null, body: '' })).toEqual(['fix:status']);
  });
  it('discovery and description notes', () => {
    expect(codes(answer(pr()))).toContain('note:discovery_missing');
    expect(codes(answer(pr({ resource: { url: URL0, description: 'x'.repeat(501), mimeType: 'a' } })))).toContain('fix:description_too_long');
    // counted in Unicode code points (x402 issue #2993): 300 emoji = 600 UTF-16 units but 300 code points
    expect(codes(answer(pr({ resource: { url: URL0, description: '\u{1F600}'.repeat(300), mimeType: 'a' } })))).not.toContain('fix:description_too_long');
    expect(codes(answer(pr({ resource: { url: URL0, description: '\u{1F600}'.repeat(501), mimeType: 'a' } })))).toContain('fix:description_too_long');
    expect(codes(answer(pr({ extensions: { bazaar: { info: { input: { type: 'http', method: 'GET' } }, schema: {} } } })))).toContain('ok:discovery');
  });
});

describe('Permit2 note and JSON output (queue 167, 168)', () => {
  it('a Base option that asks for Permit2 gets a note, not a fix; EIP-3009 (no assetTransferMethod) gets neither', () => {
    const c = codes(answer(pr({ accepts: [base({ extra: { name: 'USD Coin', version: '2', assetTransferMethod: 'permit2' } })] })));
    expect(c).toContain('note:permit2');
    expect(c.filter((x) => x.startsWith('fix:'))).toEqual([]);
    expect(codes(answer(pr({ accepts: [base()] })))).not.toContain('note:permit2');
    expect(codes(answer(pr({ accepts: [sol({ extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', assetTransferMethod: 'permit2' } })] })))).not.toContain('note:permit2');
  });
  it('findingsJson has the same findings, fix first, and the fix count', () => {
    const list = inspect402(answer(pr({ accepts: [sol({ amount: '0' }), base()] })), URL0);
    const j = JSON.parse(findingsJson(URL0, list));
    expect(j.url).toBe(URL0);
    expect(j.signedOrPaid).toBe(false);
    expect(j.fixes).toBe(list.filter((x) => x.level === 'fix').length);
    expect(j.fixes).toBeGreaterThan(0);
    expect(j.findings).toHaveLength(list.length);
    expect(j.findings[0].level).toBe('fix');
    expect(j.findings.map((x: { level: string }) => x.level).indexOf('ok')).toBeGreaterThan(j.findings.map((x: { level: string }) => x.level).lastIndexOf('fix'));
    expect(CHECK_HELP).toContain('--json');
  });
});

describe('check402Url (local seller)', () => {
  it('sends one request without a payment header and inspects the answer', async () => {
    const seen: (string | undefined)[] = [];
    let url = '';
    const server = createServer((req, res) => {
      seen.push(req.headers['payment-signature'] as string | undefined, req.headers['x-payment'] as string | undefined);
      res.writeHead(402, { 'payment-required': encodePaymentRequiredHeader(pr({ resource: { url, description: 'x', mimeType: 'application/json' } }) as never) });
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const a = server.address();
    url = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/paid`;
    try {
      const list = await check402Url(url);
      expect(list.filter((x) => x.level === 'fix')).toEqual([]);
      expect(seen).toEqual([undefined, undefined]);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });
  it('a zero price on a GET with no input adds a note to try again with input (queue 173)', async () => {
    const zero = (async () => new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr({ accepts: [sol({ amount: '0' })] }) as never) } })) as unknown as typeof fetch;
    const g = (await check402Url(URL0, {}, zero)).map((x) => `${x.level}:${x.code}`);
    expect(g).toContain('fix:amount_zero');
    expect(g).toContain('note:amount_zero_no_input');
    const p = (await check402Url(URL0, { method: 'POST', body: '{"a":1}' }, zero)).map((x) => `${x.level}:${x.code}`);
    expect(p).toContain('fix:amount_zero');
    expect(p).not.toContain('note:amount_zero_no_input');
    const ok = (async () => new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr() as never) } })) as unknown as typeof fetch;
    expect((await check402Url(URL0, {}, ok)).map((x) => x.code)).not.toContain('amount_zero_no_input');
  });
  it('a zero price next to a sign-in-with-x challenge is a sign-in gate note, not a fix (queue 178)', async () => {
    const siwx = { 'sign-in-with-x': { info: { domain: 'seller.example' } } };
    const c = codes(answer(pr({ accepts: [sol({ amount: '0' }), base({ amount: '0' })], extensions: siwx })));
    expect(c).toContain('note:amount_zero_siwx');
    expect(c.filter((x) => x === 'note:amount_zero_siwx')).toHaveLength(2);
    expect(c).not.toContain('fix:amount_zero');
    // a priced option keeps its price line, and without the challenge a zero price is still a fix
    expect(codes(answer(pr({ accepts: [sol()], extensions: siwx })))).toContain('ok:price');
    expect(codes(answer(pr({ accepts: [sol({ amount: '0' })], extensions: { bazaar: {} } })))).toContain('fix:amount_zero');
    const fake = (async () => new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr({ accepts: [sol({ amount: '0' })], extensions: siwx }) as never) } })) as unknown as typeof fetch;
    const g = (await check402Url(URL0, {}, fake)).map((x) => `${x.level}:${x.code}`);
    expect(g).not.toContain('note:amount_zero_no_input');
    expect(g.filter((x) => x.startsWith('fix:'))).toEqual([]);
  });
  it('reads the x402 payment-identifier extension as ok or a note, never a fix (queue 266)', () => {
    const withPid = (v: unknown) => codes(answer(pr({ extensions: { 'payment-identifier': v } })));
    expect(withPid({ info: { required: false }, schema: {} })).toContain('ok:payment_identifier');
    expect(withPid({ info: { required: true } })).toContain('note:payment_identifier_required');
    expect(withPid({ info: {} })).toContain('note:payment_identifier_shape');
    expect(withPid('x')).toContain('note:payment_identifier_shape');
    for (const v of [{ info: { required: true } }, { info: {} }]) expect(withPid(v).filter((x) => x.startsWith('fix:'))).toEqual([]);
    // absent: nothing about it, output as before
    expect(codes(answer(pr())).some((x) => x.includes('payment_identifier'))).toBe(false);
  });
  it('refuses plain http outside localhost and reports redirects', async () => {
    expect((await check402Url('http://seller.example/paid'))[0].code).toBe('url_http');
    const fake = (async () => new Response(null, { status: 308, headers: { location: 'https://other.example/' } })) as unknown as typeof fetch;
    expect((await check402Url(URL0, {}, fake))[0].code).toBe('redirect');
  });
  it('large 402 headers (queue 342, 359): a note above 8000 bytes (aiohttp line limit 8190), a fix when Node fetch refuses the headers, other request errors still throw', async () => {
    const many = Array.from({ length: 40 }, (_, i) => sol({ amount: String(1000 + i), extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', note: 'x'.repeat(120) } }));
    expect(encodePaymentRequiredHeader(pr({ accepts: many }) as never).length).toBeGreaterThan(8 * 1024);
    expect(codes(answer(pr({ accepts: many })))).toContain('note:header_large');
    expect(codes(answer(pr()))).not.toContain('note:header_large');
    // Queue 359: aiohttp's 8190-byte header line limit (Bosco Labs write-up, 2026-11-17) — note from 8000 bytes, below Node's 16 KB.
    const pad = (n: number) => encodePaymentRequiredHeader(pr({ accepts: [sol({ extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', note: 'x'.repeat(n) } })] }) as never).length;
    let n = 5000; while (pad(n) <= 8100) n += 3;
    const near = pr({ accepts: [sol({ extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', note: 'x'.repeat(n) } })] });
    const nearLen = pad(n);
    expect(nearLen).toBeGreaterThan(8000);
    expect(nearLen + 'PAYMENT-REQUIRED: '.length).toBeLessThanOrEqual(8190);
    const nearNote = inspect402(answer(near), URL0).find((x) => x.code === 'header_large');
    expect(nearNote?.level).toBe('note');
    expect(nearNote?.message).toContain('aiohttp');
    expect(nearNote?.message).not.toContain('over that limit');
    const bigNote = inspect402(answer(pr({ accepts: many })), URL0).find((x) => x.code === 'header_large');
    expect(bigNote?.message).toContain('over that limit');
    const overflow = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Headers Overflow Error'), { code: 'UND_ERR_HEADERS_OVERFLOW' }) }); }) as unknown as typeof fetch;
    const r = await check402UrlWithPrices(URL0, {}, overflow);
    expect(r.findings.map((x) => `${x.level}:${x.code}`)).toEqual(['fix:headers_too_large']);
    expect(r.usdcAmounts).toEqual([]);
    const dns = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) }); }) as unknown as typeof fetch;
    await expect(check402Url(URL0, {}, dns)).rejects.toThrow('fetch failed');
  });
  it('README check commands only use flags the CLI help lists (queue 184)', () => {
    const u = ['../packages/pay-server/README.md', '../README.md'].map((p) => new URL(p, import.meta.url)).find((x) => existsSync(x));
    const md = readFileSync(u!, 'utf8');
    const lines = md.split('\n').filter((l) => /pay-server(@[^\s]+)? check /.test(l));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const l of lines) for (const f of l.match(/--[a-z-]+/g) ?? []) expect(CHECK_HELP).toContain(f);
    expect(md).toContain('check https://your-endpoint.example.com/paid --json');
    expect(CHECK_HELP).toContain('1 = something to fix');
  });
});

describe('check arguments and output (queue 186, 187, 188)', () => {
  it('--post must be a JSON object or array; usage errors send nothing', () => {
    expect(parseCheckArgs([URL0])).toEqual({ url: URL0, method: 'GET', body: undefined, json: false });
    expect(parseCheckArgs([URL0, '--post', '{"a":1}', '--json'])).toEqual({ url: URL0, method: 'POST', body: '{"a":1}', json: true });
    expect(parseCheckArgs(['--post', '[1]', URL0])).toMatchObject({ url: URL0, method: 'POST', body: '[1]' });
    for (const bad of [['--post', 'wallet=abc', URL0], [URL0, '--post', '"x"'], [URL0, '--post', 'null'], [URL0, '--post', '--json'], [URL0, '--post']]) expect(parseCheckArgs(bad)).toHaveProperty('error');
    expect(parseCheckArgs([URL0, '--Post', '{}'])).toEqual({ error: expect.stringContaining('Unknown option --Post') });
    expect(parseCheckArgs([])).toHaveProperty('error');
    expect(parseCheckArgs([URL0, URL0])).toHaveProperty('error');
    expect(CHECK_HELP).toContain('2 = usage error');
  });
  it('check --help / -h prints the help (exit 0, nothing sent); a --post body of "--help" is not a help request (queue 279)', () => {
    expect(wantsCheckHelp(['--help'])).toBe(true);
    expect(wantsCheckHelp([URL0, '-h'])).toBe(true);
    expect(wantsCheckHelp([URL0, '--discovery'])).toBe(false);
    expect(wantsCheckHelp([URL0, '--post', '--help'])).toBe(false);
    expect(wantsCheckHelp([])).toBe(false);
  });
  it('a failed request with --json still prints JSON: error, fixes null, nothing signed or paid', () => {
    const j = JSON.parse(errorJson(URL0, 'Request failed: timeout'));
    expect(j).toEqual({ url: URL0, fixes: null, error: 'Request failed: timeout', findings: [], signedOrPaid: false });
    expect(CHECK_HELP).toContain('"fixes": null');
  });
  it('the text report says what was checked first; the last line is unchanged', () => {
    const list = inspect402(answer(pr()), URL0);
    const out = formatFindings(list, { method: 'POST', url: URL0 }).split('\n');
    expect(out[0]).toBe(`Checked POST ${URL0} without a payment header.`);
    expect(out.at(-1)).toBe('Nothing to fix found. Nothing was signed or paid.');
    expect(formatFindings(list).split('\n')[0]).not.toMatch(/^Checked /);
  });
});

describe('check --discovery (queue 240): /openapi.json and /.well-known/x402 the way x402scan reads them', () => {
  const paidOp = (o: Record<string, unknown> = {}) => ({ responses: { '200': { description: 'ok' }, '402': { description: 'Payment required' } }, 'x-payment-info': { protocols: [{ x402: {} }], price: { mode: 'fixed', currency: 'USD', amount: '0.05' } }, ...o });
  const oa = (paths: Record<string, unknown> = { '/paid': { get: paidOp() } }, o: Record<string, unknown> = {}) => ({ status: 200, body: JSON.stringify({ openapi: '3.1.0', info: { title: 't', version: '1' }, paths, ...o }) });
  const wk = (b: unknown = { version: 1, resources: [URL0] }) => ({ status: 200, body: JSON.stringify(b) });
  const dc = (openapi: unknown, wellKnown: unknown) => inspectDiscovery({ openapi: openapi as never, wellKnown: wellKnown as never }, URL0).map((x) => `${x.level}:${x.code}`);

  it('well-formed documents have nothing to fix', () => {
    const c = dc(oa(), wk());
    expect(c.filter((x) => !x.startsWith('ok:'))).toEqual([]);
    expect(c).toEqual(['ok:payment_info', 'ok:well_known']);
    expect(dc(oa({ '/paid': { post: paidOp({ 'x-payment-info': { protocols: [{ x402: {} }], price: { mode: 'dynamic', currency: 'USD', min: '0.01', max: '1.00' } } }) } }), wk())).toEqual(['ok:payment_info', 'ok:well_known']);
  });
  it('missing documents are notes, not fixes', () => {
    expect(dc({ status: 404, body: '' }, { status: 404, body: '' })).toEqual(['note:openapi_missing', 'note:well_known_missing', 'note:discovery_docs_missing']);
    expect(dc(null, { status: 308, body: '', location: 'https://x.example/' })).toEqual(['note:openapi_unreadable', 'note:well_known_redirect', 'note:discovery_docs_missing']);
  });
  it('malformed documents are fixes', () => {
    expect(dc({ status: 200, body: '{"openapi": ' }, wk())).toContain('fix:openapi_json');
    expect(dc({ status: 200, body: '<!DOCTYPE html><html>' }, wk())).toContain('note:openapi_missing');
    expect(dc({ status: 200, body: JSON.stringify({ paths: {} }) }, wk())).toContain('fix:openapi_fields');
    expect(dc(oa({ '/paid': { get: paidOp({ responses: { '200': {} } }) } }), wk())).toContain('fix:payment_info_no_402');
    expect(dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: [], price: { mode: 'fixed', currency: 'USD', amount: '0.05' } } }) } }), wk())).toContain('fix:payment_info_protocols');
    for (const price of [{ mode: 'fixed', currency: 'USD', amount: '$0.05' }, { mode: 'fixed', currency: 'EUR', amount: '1' }, { mode: 'dynamic', currency: 'USD', min: '2', max: '1' }, { mode: 'tiered', currency: 'USD' }])
      expect(dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: [{ x402: {} }], price } }) } }), wk())).toContain('fix:payment_info_price');
    expect(dc(oa(), wk({ version: 2, resources: [URL0] }))).toContain('fix:well_known_version');
    expect(dc(oa(), wk({ version: 1, resources: [] }))).toContain('fix:well_known_resources');
    expect(dc(oa(), wk({ version: 1, resources: ['/paid'] }))).toContain('note:well_known_resource_relative');
    expect(dc(oa(), wk({ version: 1, resources: ['GET /paid'] }))).not.toContain('fix:well_known_resources');
    // relative entries still count as listing the checked route (Syntalic-style "GET /path", 2026-11-30)
    expect(dc(oa(), wk({ version: 1, resources: ['GET /paid'] }))).not.toContain('note:well_known_url_not_listed');
    expect(dc(oa(), wk({ version: 1, resources: ['/paid'] }))).not.toContain('note:well_known_url_not_listed');
    expect(dc(oa(), wk({ version: 1, resources: ['GET /other'] }))).toContain('note:well_known_url_not_listed');
    expect(dc(oa(), wk({ version: 1, resources: ['http://seller.example/paid'] }))).toContain('fix:well_known_resource_url');
  });
  it('agentcash compatibility (2026-11-30 compare): string protocols with a structured price are a fix; legacy flat price is a note', () => {
    expect(dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: ['x402'], price: { mode: 'fixed', currency: 'USD', amount: '0.05' } } }) } }), wk())).toContain('fix:payment_info_protocols_strings');
    const legacy = dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: ['x402'], price: '$0.01' } }) } }), wk());
    expect(legacy).toContain('note:payment_info_price_legacy');
    expect(legacy).not.toContain('fix:payment_info_price');
    expect(legacy).not.toContain('fix:payment_info_protocols_strings');
  });
  it('shapes seen in the field: protocol objects, a $0 sign-in route, resources as objects (2026-11-29 sweep)', () => {
    const c = dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: [{ x402: {} }, { mpp: { method: 'tempo' } }], price: { mode: 'dynamic', currency: 'USD', min: '0.002', max: '0.004' } } }) } }), wk({ version: 1, resources: [{ url: URL0, summary: 'x' }] }));
    expect(c.filter((x) => x.startsWith('fix:'))).toEqual([]);
    expect(c).toContain('ok:payment_info');
    expect(c).toContain('note:well_known_resource_object');
    expect(c).not.toContain('note:well_known_url_not_listed');
    const z = dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: [{ x402: {} }], price: { mode: 'fixed', currency: 'USD', amount: '0' } } }) } }), wk());
    expect(z).toContain('note:payment_info_price_zero');
    expect(z.filter((x) => x.startsWith('fix:'))).toEqual([]);
  });
  it('notes a paid URL the documents do not list, and a price that looks like token units', () => {
    const c = dc(oa({ '/other': { get: paidOp() }, '/paid': { get: { responses: {} } } }), wk({ version: 1, resources: ['https://seller.example/other'] }));
    expect(c).toContain('note:openapi_url_not_listed');
    expect(c).toContain('note:well_known_url_not_listed');
    expect(dc(oa({ '/x': { get: { responses: {} } } }), wk())).toContain('note:openapi_no_payment_info');
    expect(dc(oa({ '/paid': { get: paidOp({ 'x-payment-info': { protocols: [{ x402: {} }], price: { mode: 'fixed', currency: 'USD', amount: '50000' } } }) } }), wk())).toContain('note:payment_info_amount_units');
  });
  it('reads OpenAPI path templates and a servers base path (2026-11-30 sweep: Blocksize /v1/vwap/{pair}, EarnFi servers /api/ai-agent/v1)', () => {
    const tpl = inspectDiscovery({ openapi: oa({ '/v1/vwap/{pair}': { get: paidOp() } }) as never, wellKnown: wk() as never }, 'https://seller.example/v1/vwap/BTC-USD').map((x) => `${x.level}:${x.code}`);
    expect(tpl).not.toContain('note:openapi_url_not_listed');
    const two = inspectDiscovery({ openapi: oa({ '/v1/vwap/{pair}': { get: paidOp() } }) as never, wellKnown: wk() as never }, 'https://seller.example/v1/vwap/BTC/USD').map((x) => `${x.level}:${x.code}`);
    expect(two).toContain('note:openapi_url_not_listed');
    const srv = inspectDiscovery({ openapi: oa({ '/x402': { get: paidOp() } }, { servers: [{ url: 'https://seller.example/api/ai-agent/v1' }] }) as never, wellKnown: wk() as never }, 'https://seller.example/api/ai-agent/v1/x402').map((x) => `${x.level}:${x.code}`);
    expect(srv).not.toContain('note:openapi_url_not_listed');
    expect(dc(oa({ '/other': { get: paidOp() } }, { servers: [{ url: '/api' }] }), wk())).toContain('note:openapi_url_not_listed');
    expect(openapiMatchPath({}, ['/a/{id}', '/a/b'], '/a/b')).toBe('/a/b');
    expect(openapiMatchPath({ servers: [{ url: 'https://{host}/v1' }] }, ['/x'], '/v1/x')).toBeNull();
    expect(openapiMatchPath({}, ['/a.b/{id}'], '/aXb/1')).toBeNull();
    // the listed price is compared through the template too
    const pm = inspectDiscovery({ openapi: oa({ '/v1/vwap/{pair}': { get: paidOp() } }) as never, wellKnown: wk() as never }, 'https://seller.example/v1/vwap/BTC-USD', { method: 'GET', usdcAmounts: ['50000'] }).map((x) => `${x.level}:${x.code}`);
    expect(pm).toContain('ok:payment_info_price_match');
  });
  it('checkDiscoveryUrl sends two GETs to the same origin with no payment header; default check is unchanged', async () => {
    const seen: { url: string; method?: string; headers?: unknown }[] = [];
    const fake = (async (u: string, init: RequestInit) => {
      seen.push({ url: u, method: init.method, headers: init.headers });
      return u.endsWith('/openapi.json') ? new Response(oa().body, { status: 200 }) : new Response(wk().body, { status: 200 });
    }) as unknown as typeof fetch;
    const list = await checkDiscoveryUrl(URL0 + '?q=1', {}, fake);
    expect(seen.map((x) => `${x.method} ${x.url}`)).toEqual(['GET https://seller.example/openapi.json', 'GET https://seller.example/.well-known/x402']);
    expect(seen.every((x) => x.headers === undefined)).toBe(true);
    expect(list.filter((x) => x.level !== 'ok')).toEqual([]);
    const thrower = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect((await checkDiscoveryUrl(URL0, {}, thrower)).map((x) => x.code)).toEqual(['openapi_unreadable', 'well_known_unreadable', 'discovery_docs_missing']);
    expect((await checkDiscoveryUrl('http://seller.example/paid', {}, fake))[0].code).toBe('url_http');
  });
  it('--discovery is opt-in: arguments, help and the text report', () => {
    expect(parseCheckArgs([URL0])).not.toHaveProperty('discovery');
    expect(parseCheckArgs([URL0, '--discovery'])).toEqual({ url: URL0, method: 'GET', body: undefined, json: false, discovery: true });
    expect(CHECK_HELP).toContain('--discovery');
    const list = inspect402(answer(pr()), URL0);
    expect(formatFindings(list, { method: 'GET', url: URL0 }).split('\n')[1]).not.toMatch(/^Also read/);
    expect(formatFindings(list, { method: 'GET', url: URL0, discovery: true }).split('\n').slice(0, 2)).toEqual([`Checked GET ${URL0} without a payment header.`, 'Also read https://seller.example/openapi.json and /.well-known/x402 (GET, no payment header).']);
  });
});

describe('check --discovery compares the listed price with the 402 amount (queue 260)', () => {
  const paidOp = (price: unknown) => ({ responses: { '402': { description: 'Payment required' } }, 'x-payment-info': { protocols: [{ x402: {} }], price } });
  const oa = (price: unknown, method = 'get') => ({ status: 200, body: JSON.stringify({ openapi: '3.1.0', info: { title: 't', version: '1' }, paths: { '/paid': { [method]: paidOp(price) } } }) });
  const wk = { status: 200, body: JSON.stringify({ version: 1, resources: [URL0] }) };
  const run = (price: unknown, amounts: string[], method: 'GET' | 'POST' = 'GET', opMethod = 'get') =>
    inspectDiscovery({ openapi: oa(price, opMethod) as never, wellKnown: wk as never }, URL0, { method, usdcAmounts: amounts }).map((x) => `${x.level}:${x.code}`);
  const fixed = (amount: string) => ({ mode: 'fixed', currency: 'USD', amount });
  it('reads the USDC amounts of a 402 (Solana and Base USDC only, not zero, not other assets)', () => {
    expect(paidUsdc402(answer(pr({ accepts: [sol(), base({ amount: '3000' })] })))).toEqual(['2000', '3000']);
    expect(paidUsdc402(answer(pr({ accepts: [sol({ asset: 'So11111111111111111111111111111111111111112' }), sol({ amount: '0' })] })))).toEqual([]);
    expect(paidUsdc402(answer(null))).toEqual([]);
    expect(paidUsdc402({ ...answer(pr()), status: 200 })).toEqual([]);
  });
  it('fixed price: match is ok, a different amount is a note (never a fix)', () => {
    expect(run(fixed('0.002'), ['2000'])).toContain('ok:payment_info_price_match');
    const c = run(fixed('0.05'), ['2000', '50000']);
    expect(c).toContain('note:payment_info_price_mismatch');
    expect(c.filter((x) => x.startsWith('fix:'))).toEqual([]);
    expect(run(fixed('0.0020000'), ['2000'])).toContain('ok:payment_info_price_match');
    expect(run(fixed('0.0020001'), ['2000'])).toContain('note:payment_info_price_mismatch');
  });
  it('dynamic price: inside min..max is ok, outside is a note', () => {
    const dyn = { mode: 'dynamic', currency: 'USD', min: '0.001', max: '0.01' };
    expect(run(dyn, ['1000'])).toContain('ok:payment_info_price_match');
    expect(run(dyn, ['10000'])).toContain('ok:payment_info_price_match');
    expect(run(dyn, ['20000'])).toContain('note:payment_info_price_mismatch');
  });
  it('says nothing when there is nothing to compare', () => {
    const none = (c: string[]) => c.filter((x) => x.includes('price_match') || x.includes('price_mismatch'));
    expect(none(run(fixed('0.05'), []))).toEqual([]);
    expect(none(run(fixed('0.05'), ['2000'], 'POST'))).toEqual([]);
    expect(none(run(fixed('$0.05'), ['2000']))).toEqual([]);
    expect(none(inspectDiscovery({ openapi: oa(fixed('0.05')) as never, wellKnown: wk as never }, URL0).map((x) => x.code))).toEqual([]);
  });
  it('check402UrlWithPrices sends the same single request as check402Url and returns its findings', async () => {
    let calls = 0;
    const fake = (async () => { calls++; return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr() as never) } }); }) as unknown as typeof fetch;
    const r = await check402UrlWithPrices(URL0, {}, fake);
    expect(calls).toBe(1);
    expect(r.usdcAmounts).toEqual(['2000']);
    expect(r.findings).toEqual(await check402Url(URL0, {}, fake));
    expect((await check402UrlWithPrices('http://seller.example/paid', {}, fake))).toEqual({ findings: [expect.objectContaining({ code: 'url_http' })], usdcAmounts: [] });
  });
});

describe('check402 upto and permit2 (queue 405, @x402/evm and @x402/svm 2.31 sources)', () => {
  const fac = '0x8CDA367232d78c067116e3260da881d2da8ffa39';
  it('EVM upto with facilitatorAddress is a note, and needs no token EIP-712 domain', () => {
    const c = codes(answer(pr({ accepts: [base({ scheme: 'upto', extra: { assetTransferMethod: 'permit2', facilitatorAddress: fac } })] })));
    expect(c).toContain('note:scheme_upto');
    for (const x of ['fix:scheme', 'fix:eip712_domain', 'fix:upto_facilitator']) expect(c).not.toContain(x);
  });
  it('EVM upto without facilitatorAddress is a fix', () => {
    expect(codes(answer(pr({ accepts: [base({ scheme: 'upto', extra: { name: 'USD Coin', version: '2' } })] })))).toContain('fix:upto_facilitator');
  });
  it('exact with permit2 needs no token EIP-712 domain; exact EIP-3009 still does', () => {
    expect(codes(answer(pr({ accepts: [base({ extra: { assetTransferMethod: 'permit2' } })] })))).not.toContain('fix:eip712_domain');
    expect(codes(answer(pr({ accepts: [base({ extra: {} })] })))).toContain('fix:eip712_domain');
  });
  it('Solana upto needs feePayer, receiverAuthorizer and withdrawDelay', () => {
    const ok = codes(answer(pr({ accepts: [sol({ scheme: 'upto', extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', receiverAuthorizer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', withdrawDelay: 600 } })] })));
    expect(ok).toContain('note:scheme_upto');
    expect(ok).not.toContain('fix:upto_svm_extra');
    const bad = codes(answer(pr({ accepts: [sol({ scheme: 'upto', extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4', withdrawDelay: 0 } })] })));
    expect(bad).toContain('fix:upto_svm_extra');
  });
  it('an unknown scheme is still a fix', () => {
    expect(codes(answer(pr({ accepts: [base({ scheme: 'stream' })] })))).toContain('fix:scheme');
  });
});

describe('extensions.bazaar info.input request with --discovery (PC-1205-b, x402 #3104)', () => {
  const bzGet = (q: Record<string, unknown>) => pr({ extensions: { bazaar: { info: { input: { type: 'http', method: 'GET', queryParams: q } }, schema: {} } } });
  const hdr = (p: unknown) => encodePaymentRequiredHeader(p as never);
  const serve = (second: number) => {
    const urls: string[] = [];
    const fake = (async (u: string, init?: RequestInit) => {
      urls.push(String(u));
      expect(new Headers(init?.headers).has('payment-signature')).toBe(false);
      expect(new Headers(init?.headers).has('x-payment')).toBe(false);
      if (urls.length === 1) return new Response('{}', { status: 402, headers: { 'payment-required': hdr(bzGet({ symbol: 'SOL', n: 2 })) } });
      return new Response('nope', { status: second });
    }) as unknown as typeof fetch;
    return { urls, fake };
  };
  it('builds the GET from queryParams on the same origin and path; POST is reported, other shapes are ignored', () => {
    expect(bazaarInputRequest(URL0, hdr(bzGet({ symbol: 'SOL', n: 2, deep: { x: 1 } })))).toEqual({ method: 'GET', url: `${URL0}?symbol=SOL&n=2` });
    expect(bazaarInputRequest(`${URL0}?symbol=SOL`, hdr(bzGet({ symbol: 'SOL' })))).toBeNull();
    expect(bazaarInputRequest(URL0, hdr(bzGet({})))).toBeNull();
    expect(bazaarInputRequest(URL0, hdr(pr({ extensions: { bazaar: { info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: {} } } } } })))).toEqual({ method: 'POST' });
    expect(bazaarInputRequest(URL0, hdr(pr()))).toBeNull();
    expect(bazaarInputRequest(URL0, null)).toBeNull();
    expect(bazaarInputRequest(URL0, 'not base64 json')).toBeNull();
  });
  it('default check stays one request with the same findings', async () => {
    const { urls, fake } = serve(400);
    const list = await check402Url(URL0, {}, fake);
    expect(urls).toEqual([URL0]);
    expect(list.map((x) => x.code).filter((c) => c.startsWith('bazaar_input'))).toEqual([]);
  });
  it('with bazaarInput: one more GET; not 402 is a note, 402 is ok, never a fix', async () => {
    const a = serve(400);
    const l1 = (await check402UrlWithPrices(URL0, { bazaarInput: true }, a.fake)).findings.map((x) => `${x.level}:${x.code}`);
    expect(a.urls).toEqual([URL0, `${URL0}?symbol=SOL&n=2`]);
    expect(l1).toContain('note:bazaar_input_not_402');
    expect(l1.filter((x) => x.startsWith('fix:'))).toEqual([]);
    const b = serve(402);
    expect((await check402UrlWithPrices(URL0, { bazaarInput: true }, b.fake)).findings.map((x) => `${x.level}:${x.code}`)).toContain('ok:bazaar_input_402');
  });
  it('no second request for POST checks, non-402 answers, or a POST input (note only)', async () => {
    const a = serve(400);
    await check402UrlWithPrices(URL0, { method: 'POST', body: '{}', bazaarInput: true }, a.fake);
    expect(a.urls).toHaveLength(1);
    let n = 0;
    const ok200 = (async () => { n++; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    await check402UrlWithPrices(URL0, { bazaarInput: true }, ok200);
    expect(n).toBe(1);
    let m = 0;
    const postIn = (async () => { m++; return new Response('{}', { status: 402, headers: { 'payment-required': hdr(pr({ extensions: { bazaar: { info: { input: { type: 'http', method: 'POST', bodyType: 'json', body: {} } } } } })) } }); }) as unknown as typeof fetch;
    const l = (await check402UrlWithPrices(URL0, { bazaarInput: true }, postIn)).findings.map((x) => `${x.level}:${x.code}`);
    expect(m).toBe(1);
    expect(l).toContain('note:bazaar_input_post');
  });
  it('a failed second request is a note, not an error', async () => {
    let n = 0;
    const fake = (async () => { n++; if (n === 1) return new Response('{}', { status: 402, headers: { 'payment-required': hdr(bzGet({ q: 'x' })) } }); throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    expect((await check402UrlWithPrices(URL0, { bazaarInput: true }, fake)).findings.map((x) => x.code)).toContain('bazaar_input_unreadable');
  });
  it('help and README describe the extra GET', () => {
    expect(CHECK_HELP).toContain('extensions.bazaar info.input');
    expect(readFileSync('packages/pay-server/README.md', 'utf8')).toContain('bazaar_input_not_402');
  });
});

// Queue 492 (12-07): `check` printed "Request failed: fetch failed" for every network problem; a seller checking
// their own URL needs the cause (DNS, refused, TLS certificate) — same cause codes as pay-mcp request_failed.
describe('check: request failure cause (queue 492)', () => {
  it('names the undici cause code and what it means', () => {
    const f = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`x ${code}`), { code }) });
    expect(requestFailedMessage(f('ENOTFOUND'))).toBe('Request failed: ENOTFOUND (host not found (DNS))');
    expect(requestFailedMessage(f('CERT_HAS_EXPIRED'))).toBe('Request failed: CERT_HAS_EXPIRED (the TLS certificate has expired)');
    expect(requestFailedMessage(f('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))).toContain('missing intermediate certificate');
    expect(requestFailedMessage(f('ESOMETHING'))).toBe('Request failed: ESOMETHING (x ESOMETHING)');
    expect(requestFailedMessage(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))).toBe('Request failed: TimeoutError (no answer before the deadline)');
    expect(requestFailedMessage(new Error('plain'))).toBe('Request failed: plain');
    expect(requestFailedMessage('odd')).toBe('Request failed: odd');
  });
  it('real fetch: a refused connection shows ECONNREFUSED, not only "fetch failed"', async () => {
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    await new Promise<void>((r) => srv.close(() => r()));
    const e = await fetch(`http://127.0.0.1:${port}/paid`).then(() => null, (x: unknown) => x);
    expect(requestFailedMessage(e)).toBe('Request failed: ECONNREFUSED (the server refused the connection)');
  });
});

describe('272: required input missing but 402 anyway', () => {
  const schemaHdr = (required: unknown) => encodePaymentRequiredHeader(pr({ extensions: { bazaar: { info: { input: { type: 'http', method: 'GET', queryParams: { email: 'jane@acme.com' } } }, schema: { properties: { input: { properties: { queryParams: { type: 'object', required } } } } } } } }) as never);
  it('lists required query inputs the URL lacks; nothing when present, absent or malformed', () => {
    expect(missingRequiredInput(URL0, schemaHdr(['email']))).toEqual(['email']);
    expect(missingRequiredInput(`${URL0}?email=a%40b.c`, schemaHdr(['email']))).toEqual([]);
    expect(missingRequiredInput(URL0, schemaHdr('email'))).toEqual([]);
    expect(missingRequiredInput(URL0, encodePaymentRequiredHeader(pr() as never))).toEqual([]);
    expect(missingRequiredInput(URL0, null)).toEqual([]);
    expect(missingRequiredInput(URL0, 'not base64 json')).toEqual([]);
  });
  it('the default check adds a note (never a fix) with no extra request', async () => {
    const urls: string[] = [];
    const fake = (async (u: string | URL) => { urls.push(String(u)); return new Response('{}', { status: 402, headers: { 'payment-required': schemaHdr(['email']) } }); }) as unknown as typeof fetch;
    const list = (await check402Url(URL0, {}, fake)).map((x) => `${x.level}:${x.code}`);
    expect(urls).toEqual([URL0]);
    expect(list).toContain('note:input_required_missing');
    const withInput = (await check402Url(`${URL0}?email=a%40b.c`, {}, fake)).map((x) => x.code);
    expect(withInput).not.toContain('input_required_missing');
  });
});
