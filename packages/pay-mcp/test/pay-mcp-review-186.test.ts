// 186: pay-mcp fixes from the external scan of packages/pay-mcp/src: public-host check for requests outside the payment
// allowlist, Bond per-recipient daily caps, receipts must name the known settlement transaction.
import { describe, expect, it } from 'vitest';
import { publicHostProblem, hostTextBlocked } from '@bondprobe/pay-mcp/netguard';
import { directoryUrlProblem } from '@bondprobe/pay-mcp/bond-directory';
import { dailyCheck } from '@bondprobe/pay-mcp/bond-sign';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { checkReceipt } from '@bondprobe/pay-mcp/receipt';

describe('186 public-host check', () => {
  it('private names and addresses are refused by text; names resolving to private addresses are refused after lookup', async () => {
    for (const h of ['localhost', 'printer.local.', 'svc.cluster.svc', '127.0.0.1', '10.0.0.5', '[::1]']) expect(hostTextBlocked(h)).toBe('private_address');
    expect(await publicHostProblem('seller.example.com', async () => [{ address: '10.1.1.1' }])).toBe('private_address');
    expect(await publicHostProblem('seller.example.com', async () => [{ address: '93.184.215.14' }])).toBeNull();
    expect(await publicHostProblem('nx.example.com', async () => { throw new Error('ENOTFOUND'); })).toBeNull();
  });
  it('a directory entry with a trailing-dot local name is refused', () => {
    expect(directoryUrlProblem('https://router.local./x')).toBe('not a public host name');
    expect(directoryUrlProblem('https://jobs.example.com/x')).toBeNull();
  });
});

describe('186 Bond per-recipient daily cap', () => {
  it('a Bond deposit counts toward X402_MAX_USD_PER_RECIPIENT_PER_DAY for that seller', () => {
    const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: 'a.example.com', X402_MAX_USD_PER_RECIPIENT_PER_DAY: '1', X402_MAX_USD_PER_DAY: '10' });
    const d = { policy, history: { today: () => ({ count: 0, usd: 0, preq: 0n }), recipientToday: () => ({ count: 1, usd: 0.8, preq: 0n }) } } as never;
    const usdc = { symbol: 'USDC', mint: policy.mints.USDC, decimals: 6 } as never;
    expect(dailyCheck(d, usdc, 300_000n, 'Seller1111111111111111111111111111111111111').join()).toMatch(/over_daily_recipient_usd_limit/);
    expect(dailyCheck(d, usdc, 300_000n)).toEqual([]);
  });
});

describe('186 receipt must name the settlement transaction this client knows', () => {
  it('a receipt without a transaction is not verified when the transaction is known', async () => {
    const payload = Buffer.from(JSON.stringify({ v: 1, kind: 'agent402.x402-receipt', signer: '11111111111111111111111111111111', payment: { network: 'n', asset: 'a', amount: '1', payTo: 'p' } })).toString('base64url');
    const r = await checkReceipt(`${payload}.${Buffer.from('x').toString('base64url')}`, { method: 'GET', url: 'https://x/p', responseBody: new ArrayBuffer(0), payment: { network: 'n', asset: 'a', amount: '1', payTo: 'p', transaction: 'TX1' } });
    expect(r.reasons).toContain('receipt_payment_mismatch: transaction');
  });
});
