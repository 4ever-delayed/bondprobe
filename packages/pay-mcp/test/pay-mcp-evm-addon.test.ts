// Base (EVM) add-on split (queue 310, approval 103): pay-mcp loads viem and @x402/evm only when Base is turned on, and the npm
// package leaves them to @bondprobe/pay-mcp-evm. Solana-only starts never reach the Base libraries; a missing add-on is one clear
// error naming the package (Base refused, Solana unaffected). The Base signing code and rules are unchanged (evm-pay tests).
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { EVM_ADDON_PACKAGE, isMissingEvmAddon, loadEvmWalletLazy } from '@bondprobe/pay-mcp/evm-load';
import { EvmAuthorizationMismatch as FromErrors } from '@bondprobe/pay-mcp/evm-errors';
import { EvmAuthorizationMismatch as FromWallet } from '@bondprobe/pay-mcp/evm-wallet';
import { policyFromEnv } from '@bondprobe/pay-mcp/policy';

const HERE = dirname(fileURLToPath(import.meta.url));
const P = join(HERE, '../');
const missing = (spec: string) => Object.assign(new Error(`Cannot find package '${spec}' imported from /x/node_modules/@bondprobe/pay-mcp/dist/evm-wallet.js`), { code: 'ERR_MODULE_NOT_FOUND' });
const policy = () => policyFromEnv({ X402_NETWORK: 'devnet', X402_ALLOWED_DOMAINS: 'api.good.test', X402_TRUSTED_PAY_TO: '0x2222222222222222222222222222222222222222' });

describe('pay-mcp Base add-on loading', () => {
  it('recognises only a missing viem or @x402/evm', () => {
    expect(isMissingEvmAddon(missing('viem'))).toBe(true);
    expect(isMissingEvmAddon(missing('@x402/evm'))).toBe(true);
    expect(isMissingEvmAddon(Object.assign(new Error("Cannot find module '/x/node_modules/viem/accounts/index.js'"), { code: 'ERR_MODULE_NOT_FOUND' }))).toBe(true);
    expect(isMissingEvmAddon(missing('@solana/kit'))).toBe(false);
    expect(isMissingEvmAddon(new Error("Cannot find package 'viem'"))).toBe(false); // no module-not-found code
    expect(isMissingEvmAddon(null)).toBe(false);
  });

  it('turns a missing add-on into one error naming the package, without the key path', async () => {
    const err = await loadEvmWalletLazy('/secret/path/base.key', 'eip155:84532', policy(), async () => { throw missing('viem'); }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^evm_addon_missing: /);
    expect((err as Error).message).toContain(EVM_ADDON_PACKAGE);
    expect((err as Error).message).toContain(`-p ${EVM_ADDON_PACKAGE}`);
    expect((err as Error).message).not.toContain('/secret/path');
  });

  it('passes any other import error through unchanged', async () => {
    const boom = Object.assign(new Error('SyntaxError in evm-wallet'), { code: 'X' });
    await expect(loadEvmWalletLazy('/k', 'eip155:84532', policy(), async () => { throw boom; })).rejects.toBe(boom);
  });

  it('loads the same Base wallet as before when the libraries are installed', async () => {
    const key = generatePrivateKey();
    const dir = mkdtempSync(join(tmpdir(), 'paymcp-evm-addon-'));
    const path = join(dir, 'base.key');
    writeFileSync(path, key + '\n');
    const w = await loadEvmWalletLazy(path, 'eip155:84532', policy());
    expect(w.address).toBe(privateKeyToAccount(key).address);
    expect(w.network).toBe('eip155:84532');
  });

  it('keeps one error class for the payment path (instanceof still matches)', () => {
    expect(FromWallet).toBe(FromErrors);
  });
});

/** Static (non-type, non-dynamic) relative imports of a source file */
function staticImports(src: string): { relative: string[]; bare: string[] } {
  const relative: string[] = []; const bare: string[] = [];
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
  for (const m of src.matchAll(re)) (m[1].startsWith('.') ? relative : bare).push(m[1]);
  return { relative, bare };
}

describe('pay-mcp start-up never reaches the Base libraries statically', () => {
  it('server.ts static import graph has no viem, @x402/evm or evm-wallet.ts', () => {
    const seen = new Set<string>(); const bad: string[] = [];
    const walk = (file: string) => {
      if (seen.has(file)) return; seen.add(file);
      const { relative, bare } = staticImports(readFileSync(join(P, 'src', file), 'utf8'));
      for (const b of bare) if (b === 'viem' || b.startsWith('viem/') || b.startsWith('@x402/evm')) bad.push(`${file} -> ${b}`);
      for (const r of relative) walk(r.replace(/^\.\//, '').replace(/\.js$/, '.ts'));
    };
    walk('server.ts');
    expect(seen.has('evm-load.ts')).toBe(true);
    expect(seen.has('evm-wallet.ts')).toBe(false);
    expect(bad).toEqual([]);
  });

  it('the npm build leaves viem and @x402/evm to the add-on, which is optional for pay-mcp', () => {
    const prep = readFileSync(join(P, '../../scripts/prepare-npm.ts'), 'utf8');
    expect(prep).toContain("const EVM_ADDON_DEPS = ['viem', '@x402/evm'] as const;");
    expect(prep).toMatch(/make\('pay-mcp',[\s\S]*?dependencies: withoutEvm\(deps\('pay-mcp'/);
    expect(prep).toContain("peerDependenciesMeta: { '@bondprobe/pay-mcp-evm': { optional: true } }");
    expect(prep).toContain("name: '@bondprobe/pay-mcp-evm'");
  });

  it('README, agent install guide and add-on README say how to add it', () => {
    const readme = readFileSync(join(P, 'README.md'), 'utf8');
    const base = readme.slice(readme.indexOf('## Base (EVM) per-request payments'), readme.indexOf('## Require a seller lock'));
    expect(base).toContain(`-p ${EVM_ADDON_PACKAGE}`);
    expect(base).toContain('evm_addon_missing');
    expect(readFileSync(join(P, 'llms-install.md'), 'utf8')).toContain(EVM_ADDON_PACKAGE);
    const addon = readFileSync(join(P, 'evm-addon/README.md'), 'utf8');
    expect(addon).toContain('Internal review only, not independently audited.');
    expect(addon).not.toMatch(/\baudited\b(?<!independently audited)/);
  });
});
