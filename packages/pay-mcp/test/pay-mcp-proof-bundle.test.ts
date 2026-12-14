// pay-mcp proof bundle (D2): one verifiable JSON per payment (policy hash, pre-check, payment, seller receipt). Read only.
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { receiptSignerFromBytes, signReceipt } from '@bondprobe/pay-server';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { buildProofBundle, canonicalJson, policyHash, verifyProofBundle } from '@bondprobe/pay-mcp/proof-bundle';
import type { ChainTx } from '@bondprobe/pay-mcp/verify-receipt';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', PAY_TO = '3re9JiNpwbf3y4c4ywT1mDRnVVHfHss14Pq2xaTaTGYH';
const NET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', TX = '5'.repeat(88), URL_ = 'https://api.example.com/x402/job?w=1';
const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: 'api.example.com', X402_TRUSTED_PAY_TO: PAY_TO });
const payment = { resource: URL_, network: NET, asset: USDC, amount: '50000', payTo: PAY_TO, transaction: TX, at: '2026-11-28T00:00:00Z' };
const chain = (amount: number): ChainTx => ({ meta: { err: null,
  preTokenBalances: [{ mint: USDC, owner: PAY_TO, uiTokenAmount: { amount: '0' } }],
  postTokenBalances: [{ mint: USDC, owner: PAY_TO, uiTokenAmount: { amount: String(amount) } }] } });
const SELLER_KEY = Keypair.generate();
async function receipt(amount = '50000') {
  const s = await receiptSignerFromBytes(SELLER_KEY.secretKey);
  return signReceipt(s, { issuedAt: payment.at, request: { method: 'GET', path: '/x402/job?w=1', bodySha256: null }, response: { status: 200, bodySha256: 'a'.repeat(64) },
    payment: { network: NET, asset: USDC, amount, payTo: PAY_TO, transaction: TX } });
}

describe('proof bundle', () => {
  it('canonical JSON sorts keys and writes bigints as strings; the policy hash ignores start-up warnings', async () => {
    expect(canonicalJson({ b: 1n, a: [{ d: undefined, c: null }] })).toBe('{"a":[{"c":null}],"b":"1"}');
    expect(await policyHash({ ...policy, warnings: ['x'] })).toBe(await policyHash(policy));
    expect(await policyHash({ ...policy, maxUsdPerDay: 2 })).not.toBe(await policyHash(policy));
  });
  it('a bundle with a matching receipt verifies against the rules and the chain', async () => {
    const b = await buildProofBundle({ agent: { registry: 'solana:x:8oo4', asset: 'HYcW' }, policy, preflight: { url: URL_, fixes: 0, codes: [] }, payment, receipt: await receipt() });
    expect(b).toMatchObject({ v: 1, kind: 'agent402.payment-proof', policyHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const v = await verifyProofBundle(JSON.parse(JSON.stringify(b)), { policy, chainTx: chain(50000), expectedSigner: SELLER_KEY.publicKey.toBase58() });
    expect(v.reasons).toEqual([]);
    expect(v.verified).toBe(true);
    // 186: without the seller's key pinned, a receipt is not proof (anyone can sign one with a key of their own)
    const unpinned = await verifyProofBundle(JSON.parse(JSON.stringify(b)), { policy, chainTx: chain(50000) });
    expect(unpinned).toMatchObject({ verified: false, consistent: true });
    expect(unpinned.reasons.join()).toMatch(/receipt_signer_not_pinned/);
    const otherKey = await verifyProofBundle(JSON.parse(JSON.stringify(b)), { policy, chainTx: chain(50000), expectedSigner: Keypair.generate().publicKey.toBase58() });
    expect(otherKey.verified).toBe(false);
  });
  it('flags other rules, a recipient or host outside them, a receipt for a different amount, a pre-check with fixes, and a short on-chain amount', async () => {
    const other = policyFromEnv({ X402_ALLOWED_DOMAINS: 'other.example', X402_TRUSTED_PAY_TO: 'Buyer1111111111111111111111111111111111111' });
    const b = await buildProofBundle({ policy, preflight: { url: URL_, fixes: 1, codes: ['resource_url_http'] }, payment, receipt: await receipt('1') });
    const v = await verifyProofBundle(b, { policy: other, chainTx: chain(1) });
    const failed = v.checks.filter((c) => !c.ok).map((c) => c.check);
    expect(failed).toEqual(expect.arrayContaining(['policy_hash', 'policy_domain', 'policy_recipient', 'preflight_clean', 'receipt_matches_payment']));
    expect(v.verified).toBe(false);
    expect((await verifyProofBundle({ ...b, kind: 'x' })).checks).toEqual([{ check: 'format', ok: false }]);
    await expect(buildProofBundle({ policy, payment: { ...payment, amount: '0.05' } })).rejects.toThrow(/integer/);
  });
  it('without a receipt it is consistent but not verified, and says what was not checked', async () => {
    const v = await verifyProofBundle(await buildProofBundle({ policy, payment }), { chainTx: chain(50000) });
    expect(v.verified).toBe(false);
    expect(v.consistent).toBe(true);
    expect(v.reasons.join(' ')).toMatch(/no_signed_evidence/);
    expect(v.notChecked.join(' ')).toMatch(/spending rules.*receipt.*on chain/);
  });
});
