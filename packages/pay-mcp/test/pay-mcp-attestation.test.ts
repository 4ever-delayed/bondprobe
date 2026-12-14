import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import { createAgent } from '@bondprobe/pay-mcp/agent';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { NETWORKS, policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { attestationMessage, attestationPolicyFromEnv, checkAttestation, parseAttestation, type AttestationPolicy } from '@bondprobe/pay-mcp/attestation';
import { getBase58Decoder } from '@solana/kit';

const NOW = new Date('2026-11-30T00:00:00Z');
const T = Math.floor(NOW.getTime() / 1000);
const DUSDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const PAYTO = Keypair.generate().publicKey.toBase58();
const HOST = 'api.good.test';

async function signer() {
  const kp = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { pub: getBase58Decoder().decode(raw), key: kp.privateKey };
}
async function mint(s: { pub: string; key: CryptoKey }, o: Partial<{ subject: string; verdict: string; issuedAt: number; expiresAt: number }> = {}, asB64 = false) {
  const a = { subject: PAYTO, verdict: 'ALLOW', issuedAt: T - 60, expiresAt: T + 3600, ...o };
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', s.key, new TextEncoder().encode(attestationMessage(a as never))));
  const json = JSON.stringify({ v: 1, ...a, signer: s.pub, sig: Buffer.from(sig).toString('base64url') });
  return asB64 ? Buffer.from(json).toString('base64url') : json;
}

describe('pay-mcp attestation (offline, opt-in)', () => {
  it('policy: off unless valid signer keys are listed; REQUIRED only counts with signers', () => {
    expect(attestationPolicyFromEnv({})).toEqual({ signers: [], required: false });
    expect(attestationPolicyFromEnv({ X402_ATTESTATION_REQUIRED: 'on' })).toEqual({ signers: [], required: false });
    // 185: a malformed signer key stops the server instead of being dropped (it could switch REQUIRED off)
    expect(() => attestationPolicyFromEnv({ X402_ATTESTATION_SIGNERS: `${PAYTO}, not-a-key`, X402_ATTESTATION_REQUIRED: 'on' })).toThrow(/not a base58 public key/);
    expect(attestationPolicyFromEnv({ X402_ATTESTATION_SIGNERS: `${PAYTO}, `, X402_ATTESTATION_REQUIRED: 'on' })).toEqual({ signers: [PAYTO], required: true });
  });

  it('check: ALLOW passes, WARN confirms, BLOCK and every bad case refuse', async () => {
    const s = await signer();
    const p: AttestationPolicy = { signers: [s.pub], required: false };
    expect((await checkAttestation(p, await mint(s), PAYTO, NOW)).effect).toBe('pass');
    expect((await checkAttestation(p, await mint(s, {}, true), PAYTO, NOW)).effect).toBe('pass');
    expect((await checkAttestation(p, await mint(s, { verdict: 'WARN' }), PAYTO, NOW)).effect).toBe('confirm');
    expect((await checkAttestation(p, await mint(s, { verdict: 'BLOCK' }), PAYTO, NOW)).reason).toMatch(/^attestation_block/);
    expect((await checkAttestation(p, await mint(s, { subject: DUSDC }), PAYTO, NOW)).reason).toMatch(/^attestation_subject_mismatch/);
    expect((await checkAttestation(p, await mint(s, { expiresAt: T - 1, issuedAt: T - 100 }), PAYTO, NOW)).reason).toBe('attestation_expired');
    expect((await checkAttestation(p, await mint(s, { issuedAt: T + 3600, expiresAt: T + 7200 }), PAYTO, NOW)).reason).toMatch(/future/);
    expect((await checkAttestation(p, await mint(s, { expiresAt: T + 8 * 86400 }), PAYTO, NOW)).reason).toMatch(/7 days/);
    const other = await signer();
    expect((await checkAttestation(p, await mint(other), PAYTO, NOW)).reason).toMatch(/^attestation_signer_not_trusted/);
    // signed by another key but claiming a trusted signer
    const forged = JSON.parse(await mint(other)); forged.signer = s.pub;
    expect((await checkAttestation(p, JSON.stringify(forged), PAYTO, NOW)).reason).toBe('attestation_bad_signature');
    // verdict changed after signing
    const flipped = JSON.parse(await mint(s, { verdict: 'BLOCK' })); flipped.verdict = 'ALLOW';
    expect((await checkAttestation(p, JSON.stringify(flipped), PAYTO, NOW)).reason).toBe('attestation_bad_signature');
    expect('invalid' in parseAttestation('{"v":2}')).toBe(true);
    expect((await checkAttestation(p, 'garbage', PAYTO, NOW)).reason).toMatch(/^attestation_invalid/);
    // missing: passes unless required
    expect((await checkAttestation(p, undefined, PAYTO, NOW)).effect).toBe('pass');
    expect((await checkAttestation({ ...p, required: true }, undefined, PAYTO, NOW)).reason).toMatch(/^attestation_missing/);
    // feature off: never looks at the token
    expect(await checkAttestation({ signers: [], required: false }, 'garbage', PAYTO, NOW)).toEqual({ effect: 'pass' });
  });

  function agentWith(att: AttestationPolicy | undefined, confirmAbove?: string) {
    const policy = policyFromEnv({ X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: HOST, X402_TRUSTED_PAY_TO: PAYTO, ...(confirmAbove ? { X402_CONFIRM_ABOVE_USD: confirmAbove } : {}) });
    const history = jsonlHistory(join(mkdtempSync(join(tmpdir(), 'paymcp-att-')), 'h.jsonl'), () => policy.mints);
    const pr = { x402Version: 2, resource: { url: `https://${HOST}/paid` }, accepts: [{ scheme: 'exact', network: NETWORKS.devnet, asset: DUSDC, amount: '20000', payTo: PAYTO, maxTimeoutSeconds: 60, extra: { feePayer: 'FEE' } }] };
    let signed = 0; const asked: string[] = [];
    const wallet = { address: 'BUYER', network: NETWORKS.devnet, get signedCount() { return signed; }, async sign() { signed++; return 'X'; }, async balances() { return {}; }, async signBytes(): Promise<Uint8Array> { throw new Error('unused'); } };
    const f = (async (_u: unknown, init?: RequestInit) => (init?.headers as Record<string, string> | undefined)?.['payment-signature']
      ? new Response('{"ok":true}', { status: 200 })
      : new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(pr as never) } })) as typeof fetch;
    const agent = createAgent({ policy, wallet, history, fetch: f, confirm: async (m) => { asked.push(m); return 'decline'; }, now: () => NOW, ...(att ? { attestation: att } : {}) });
    return { agent, signed: () => signed, asked };
  }

  it('agent off (default): quote identical with or without an attached attestation, no attestation field', async () => {
    const a = await agentWith(undefined).agent.quote({ url: `https://${HOST}/paid`, attestation: 'garbage' });
    const b = await agentWith(undefined).agent.quote({ url: `https://${HOST}/paid` });
    const { quoteId: _a, ...ra } = a; const { quoteId: _b, ...rb } = b;
    expect(ra).toEqual(rb);
    expect(a.attestation).toBeUndefined();
  });

  it('agent on: BLOCK refuses before signing, WARN asks the human, ALLOW changes nothing', async () => {
    const s = await signer();
    const p = { signers: [s.pub], required: false };
    const blk = agentWith(p);
    const r1 = await blk.agent.payAndFetch({ url: `https://${HOST}/paid`, attestation: await mint(s, { verdict: 'BLOCK' }) });
    expect(r1.result).toBe('refused');
    expect(r1.reasons?.join(' ')).toMatch(/attestation_block/);
    expect(blk.signed()).toBe(0);
    const warn = agentWith(p);
    const r2 = await warn.agent.payAndFetch({ url: `https://${HOST}/paid`, attestation: await mint(s, { verdict: 'WARN' }) });
    expect(warn.asked.length).toBe(1);
    expect(r2.result).toBe('declined_by_user');
    expect(warn.signed()).toBe(0);
    const allow = agentWith(p);
    const r3 = await allow.agent.payAndFetch({ url: `https://${HOST}/paid`, attestation: await mint(s) });
    expect(r3.result).toBe('paid');
    expect(allow.asked.length).toBe(0);
    expect(r3.payment?.amount).toBe('20000');
    const req = agentWith({ ...p, required: true });
    const r4 = await req.agent.payAndFetch({ url: `https://${HOST}/paid` });
    expect(r4.reasons?.join(' ')).toMatch(/attestation_missing/);
    expect(req.signed()).toBe(0);
  });

  it('agent on: ALLOW does not skip an existing confirmation', async () => {
    const s = await signer();
    const x = agentWith({ signers: [s.pub], required: false }, '0.01');
    const r = await x.agent.payAndFetch({ url: `https://${HOST}/paid`, attestation: await mint(s) });
    expect(x.asked.length).toBe(1);
    expect(r.result).toBe('declined_by_user');
  });
});
