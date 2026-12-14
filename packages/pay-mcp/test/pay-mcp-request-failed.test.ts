// pay-mcp: a fetch that throws before anything is signed (oversized 402 headers, DNS, reset) comes back as a refusal
// with the cause code instead of a bare "fetch failed" error. Nothing is signed, and the opt-in pause counter ignores it.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { createAgent, requestFailedReason } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { policyFromEnv, type PolicyEnv } from '@bondprobe/pay-mcp/policy';

const TRUSTED = Keypair.generate().publicKey.toBase58();
const HOST = 'api.good.test';
const BASE: PolicyEnv = { X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: TRUSTED };
const U = { url: `https://${HOST}/paid` };

const undiciError = (code: string, message: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), { code }) });

function setup(thrown: unknown, pauseAfterRefusals?: number) {
  const policy = policyFromEnv(BASE);
  const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-reqfail-')), 'h.jsonl'), () => policy.mints);
  const signs: unknown[][] = [];
  const wallet = { address: 'BUYER', network: 'solana:devnet', async sign(...a: unknown[]) { signs.push(a); return 'SIGNED'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('not used'); } };
  let calls = 0;
  const f = (async () => { calls++; throw thrown; }) as typeof fetch;
  const agent = createAgent({ policy, wallet: wallet as never, history, fetch: f, confirm: async () => 'accept', ...(pauseAfterRefusals ? { pauseAfterRefusals } : {}) });
  return { agent, signs, history, calls: () => calls };
}

describe('pay-mcp: request failures before signing', () => {
  it('oversized response headers → refused request_failed with the undici code, nothing signed', async () => {
    const t = setup(undiciError('UND_ERR_HEADERS_OVERFLOW', 'Headers Overflow Error'));
    for (const r of [await t.agent.quote(U), await t.agent.payAndFetch(U)]) {
      expect(r.result).toBe('refused');
      expect(r.reasons).toHaveLength(1);
      expect(r.reasons![0].split(':')[0]).toBe('request_failed');
      expect(r.reasons![0]).toContain('UND_ERR_HEADERS_OVERFLOW');
      expect(r.reasons![0]).toContain('headers are larger');
    }
    expect(t.signs).toHaveLength(0);
    expect(t.calls()).toBe(2);
    expect(t.history.list()[0]).toMatchObject({ result: 'refused', signed: false });
    expect(t.history.today().count).toBe(0);
  });

  it('other causes keep their code; unknown errors still refuse without signing', async () => {
    const cases: [unknown, string][] = [
      [undiciError('ENOTFOUND', 'getaddrinfo ENOTFOUND api.good.test'), 'ENOTFOUND'],
      [undiciError('ECONNRESET', 'read ECONNRESET'), 'ECONNRESET'],
      [Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }), 'TimeoutError'],
      [new TypeError('fetch failed'), 'unknown'],
      ['plain string', 'unknown'],
    ];
    for (const [thrown, code] of cases) {
      const t = setup(thrown);
      const r = await t.agent.payAndFetch(U);
      expect(r.result).toBe('refused');
      expect(r.reasons![0].startsWith(`request_failed: ${code} (`)).toBe(true);
      expect(r.reasons![0]).toContain('nothing was signed or paid');
      expect(t.signs).toHaveLength(0);
    }
  });

  it('detail is one line and bounded', () => {
    const r = requestFailedReason(new Error('x\n'.repeat(500)));
    expect(r).not.toContain('\n');
    expect(r.length).toBeLessThan(260);
  });

  it('does not count toward X402_PAUSE_AFTER_REFUSALS', async () => {
    const t = setup(undiciError('ECONNREFUSED', 'connect ECONNREFUSED'), 2);
    for (let i = 0; i < 4; i++) {
      const r = await t.agent.payAndFetch(U);
      expect(r.reasons![0].split(':')[0]).toBe('request_failed');
    }
    expect(t.calls()).toBe(4);
  });
});
