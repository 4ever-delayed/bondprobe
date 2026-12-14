// Loads the Base (EVM) wallet only when Base is turned on (X402_ALLOWED_NETWORKS includes base and X402_EVM_KEY_PATH is set).
// The Base signing libraries (viem, @x402/evm) are not dependencies of the npm package @bondprobe/pay-mcp: they come with the
// add-on package @bondprobe/pay-mcp-evm. Solana-only users never load or install them, which keeps the first start short.
// Nothing about the rules changes: the same evm-wallet.ts signs, after the same checks; without the add-on, every Base option is refused.
import type { EvmNetwork } from './evm-policy.js';
import type { PayPolicy } from './policy.js';
import type { Wallet } from './wallet.js';

export const EVM_ADDON_PACKAGE = '@bondprobe/pay-mcp-evm';
/** Modules that only the add-on brings in */
export const EVM_ADDON_MODULES = ['viem', '@x402/evm'] as const;

type EvmWalletModule = { loadEvmWallet: (keyPath: string, network: EvmNetwork, policy: PayPolicy) => Promise<Wallet> };

/** True when an import failed because viem or @x402/evm is not installed (and not for any other error) */
export function isMissingEvmAddon(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | null;
  if (!err || (err.code !== 'ERR_MODULE_NOT_FOUND' && err.code !== 'MODULE_NOT_FOUND')) return false;
  const msg = typeof err.message === 'string' ? err.message : '';
  return EVM_ADDON_MODULES.some((m) => msg.includes(`'${m}'`) || msg.includes(`"${m}"`) || msg.includes(`${m}/`));
}

export const EVM_ADDON_HINT =
  `Base payments need the add-on package ${EVM_ADDON_PACKAGE} (same version as pay-mcp). ` +
  `Start the server with: npx -y -p @bondprobe/pay-mcp -p ${EVM_ADDON_PACKAGE} bondprobe-pay-mcp`;

/** Same as evm-wallet.loadEvmWallet, but imports it only now; a missing add-on becomes one clear error naming the package */
export async function loadEvmWalletLazy(
  keyPath: string, network: EvmNetwork, policy: PayPolicy,
  importer: () => Promise<EvmWalletModule> = () => import('./evm-wallet.js'),
): Promise<Wallet> {
  let mod: EvmWalletModule;
  try { mod = await importer(); } catch (e) {
    if (isMissingEvmAddon(e)) throw new Error(`evm_addon_missing: ${EVM_ADDON_HINT}`);
    throw e;
  }
  return mod.loadEvmWallet(keyPath, network, policy);
}
