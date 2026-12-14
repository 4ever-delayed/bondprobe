// pay-mcp wallet_status: standing SPL allowances (delegates) on the wallet's token accounts — read only, shown only when present
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { allowancesFromAccounts, rpcAllowances, type TokenAllowance } from '@bondprobe/pay-mcp/delegation';
import { jsonlHistory } from '@bondprobe/pay-mcp/history';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';
import { createPayServer } from '@bondprobe/pay-mcp/tools';
import type { Wallet } from '@bondprobe/pay-mcp/wallet';

const OWNER = 'Own1111111111111111111111111111111111111111';
const ATA = 'Ata1111111111111111111111111111111111111111';
const DELEGATE = 'De1e111111111111111111111111111111111111111';
const acct = (delegate?: string, amount = '0', ui = '0') => ({ pubkey: ATA, account: { data: { parsed: { info: { tokenAmount: { uiAmountString: '9' }, ...(delegate ? { delegate, delegatedAmount: { amount, uiAmountString: ui } } : {}) } } } } });

const wallet: Wallet = {
  address: OWNER, network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', signedCount: 0,
  async sign() { throw new Error('no signing in this test'); },
  async signBytes() { throw new Error('no signing in this test'); },
  async balances() { return { USDC: '9' }; },
};

async function status(allowances?: (o: string, m: Record<string, string | undefined>) => Promise<TokenAllowance[] | null>) {
  const policy = policyFromEnv({ X402_NETWORK: 'devnet' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createPayServer({ policy, wallet, history: jsonlHistory(join(mkdtempSync(join(tmpdir(), 'al-')), 'h.jsonl'), () => policy.mints), fetch, ...(allowances ? { allowances } : {}) }).connect(a);
  const client = new Client({ name: 't', version: '0' });
  await client.connect(b);
  const r = await client.callTool({ name: 'wallet_status', arguments: {} });
  return JSON.parse((r.content as { text: string }[])[0].text);
}

describe('standing token allowances', () => {
  it('parses only accounts with a delegate and a non-zero delegated amount', () => {
    expect(allowancesFromAccounts('USDC', [acct(), acct(DELEGATE, '0'), acct(DELEGATE, '5000000', '5')])).toEqual([
      { asset: 'USDC', tokenAccount: ATA, delegate: DELEGATE, delegatedAmount: '5000000', delegatedDisplay: '5 USDC' },
    ]);
  });

  it('rpcAllowances: reads each configured mint, null on RPC failure', async () => {
    const calls: string[] = [];
    const ok = (async (_u: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)).params[1].mint);
      return new Response(JSON.stringify({ result: { value: [acct(DELEGATE, '1000000', '1')] } }));
    }) as unknown as typeof fetch;
    expect(await rpcAllowances('http://rpc.test', ok)(OWNER, { USDC: 'MintU', PREQ: undefined })).toHaveLength(1);
    expect(calls).toEqual(['MintU']);
    const bad = (async () => new Response(JSON.stringify({ error: { message: 'x' } }))) as unknown as typeof fetch;
    expect(await rpcAllowances('http://rpc.test', bad)(OWNER, { USDC: 'MintU' })).toBeNull();
    const thrown = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
    expect(await rpcAllowances('http://rpc.test', thrown)(OWNER, { USDC: 'MintU' })).toBeNull();
  });

  it('wallet_status is unchanged when there is no allowance, no reader, or the read fails', async () => {
    const base = await status();
    expect(base.onchainAllowances).toBeUndefined();
    expect(await status(async () => [])).toEqual(base);
    expect(await status(async () => null)).toEqual(base);
    expect(await status(async () => { throw new Error('down'); })).toEqual(base);
  });

  it('wallet_status lists an allowance and warns, limits unchanged', async () => {
    const base = await status();
    const st = await status(async () => [{ asset: 'USDC', tokenAccount: ATA, delegate: DELEGATE, delegatedAmount: '5000000', delegatedDisplay: '5 USDC' }]);
    expect(st.onchainAllowances).toEqual([{ asset: 'USDC', tokenAccount: ATA, delegate: DELEGATE, delegatedAmount: '5000000', delegatedDisplay: '5 USDC' }]);
    expect(st.warnings.join('\n')).toMatch(/standing allowance: .* may move up to 5 USDC without a new signature, outside pay-mcp limits/);
    expect(st.limits).toEqual(base.limits);
    expect(st.allowedDomains).toEqual(base.allowedDomains);
  });
});
