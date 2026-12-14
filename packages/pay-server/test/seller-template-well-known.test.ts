// Seller template (examples/bond-seller-worker): GET /.well-known/x402 for discovery tools (queue 241).
// Locks in: only with X402_PRICE_USD; version 1 and the full paid URL; the body passes pay-server `check --discovery`;
// the bare POST to /x402/job that discovery tools probe gets a 402 (paidRouteHandler, no input → 402).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { inspectDiscovery } from '@bondprobe/pay-server/check402';
import { OPENAPI_PATH, openApiX402, WELL_KNOWN_X402_PATH, wellKnownX402, X402_JOB_PATH } from '../examples/bond-seller-worker/well-known.js';

const ORIGIN = 'https://seller.example';

describe('seller template: /.well-known/x402', () => {
  it('off unless X402_PRICE_USD is set', () => {
    expect(wellKnownX402(undefined, ORIGIN)).toBeNull();
    expect(wellKnownX402('', ORIGIN)).toBeNull();
    expect(wellKnownX402('  ', ORIGIN)).toBeNull();
  });
  it('on: version 1 and the full https URL of the paid route', () => {
    expect(wellKnownX402('0.05', ORIGIN)).toEqual({ version: 1, resources: ['https://seller.example/x402/job'] });
    expect(wellKnownX402('0.05', 'https://proxy.example/')).toEqual({ version: 1, resources: ['https://proxy.example/x402/job'] });
    expect(WELL_KNOWN_X402_PATH).toBe('/.well-known/x402');
  });
  it('the body reads clean in pay-server check --discovery', () => {
    const list = inspectDiscovery({ openapi: { status: 404, body: '' }, wellKnown: { status: 200, body: JSON.stringify(wellKnownX402('0.05', ORIGIN)) } }, ORIGIN + X402_JOB_PATH);
    expect(list.filter((x) => x.level === 'fix')).toEqual([]);
    expect(list.map((x) => x.code)).toEqual(['openapi_missing', 'well_known']);
  });
  it('index.ts serves it only with the x402 route on, before the 404; the job path matches the route', () => {
    const src = readFileSync(new URL('../examples/bond-seller-worker/index.ts', import.meta.url), 'utf8');
    expect(src).toContain("if (route && req.method === 'GET' && new URL(req.url).pathname === WELL_KNOWN_X402_PATH)");
    expect(src.indexOf('WELL_KNOWN_X402_PATH)')).toBeLessThan(src.indexOf("{ error: 'not found' }"));
    expect(src).toContain(`path: '${X402_JOB_PATH}'`);
    const readme = readFileSync(new URL('../examples/bond-seller-worker/README.md', import.meta.url), 'utf8');
    expect(readme).toContain('GET /.well-known/x402');
  });

  it('openapi.json: off unless X402_PRICE_USD is a plain positive decimal', () => {
    for (const v of [undefined, '', ' ', '0', '0.00', '$0.05', '1e-2', '-1', 'abc']) expect(openApiX402(v, ORIGIN, 'Convert CSV')).toBeNull();
    expect(OPENAPI_PATH).toBe('/openapi.json');
  });
  it('openapi.json: one paid POST operation with x-payment-info (fixed USD string) and a 402 response', () => {
    const doc = openApiX402(' 0.05 ', 'https://seller.example/', 'Convert CSV') as any;
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info).toEqual({ title: 'Convert CSV', version: '1' });
    expect(doc.servers).toEqual([{ url: 'https://seller.example' }]);
    const op = doc.paths[X402_JOB_PATH].post;
    expect(op['x-payment-info']).toEqual({ protocols: [{ x402: {} }], price: { mode: 'fixed', currency: 'USD', amount: '0.05' } });
    expect(Object.keys(op.responses)).toContain('402');
    expect(Object.keys(doc.paths)).toEqual([X402_JOB_PATH]);
    expect(openApiX402('0.05', ORIGIN, '', { type: 'object', required: ['csv'] }) as any).toMatchObject({ info: { title: 'x402 job' }, paths: { [X402_JOB_PATH]: { post: { requestBody: { content: { 'application/json': { schema: { required: ['csv'] } } } } } } } });
  });
  it('both documents together read with no fix and no note in pay-server check --discovery', () => {
    const list = inspectDiscovery({
      openapi: { status: 200, body: JSON.stringify(openApiX402('0.05', ORIGIN, 'Convert CSV')) },
      wellKnown: { status: 200, body: JSON.stringify(wellKnownX402('0.05', ORIGIN)) },
    }, ORIGIN + X402_JOB_PATH);
    expect(list.filter((x) => x.level !== 'ok')).toEqual([]);
    expect(list.map((x) => x.code).sort()).toEqual(['payment_info', 'well_known']);
  });
  it('index.ts serves openapi.json only with the x402 route on, before the 404', () => {
    const src = readFileSync(new URL('../examples/bond-seller-worker/index.ts', import.meta.url), 'utf8');
    expect(src).toContain("if (route && req.method === 'GET' && new URL(req.url).pathname === OPENAPI_PATH)");
    expect(src.indexOf('OPENAPI_PATH)')).toBeLessThan(src.indexOf("{ error: 'not found' }"));
  });
});
