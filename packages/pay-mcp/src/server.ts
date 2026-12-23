#!/usr/bin/env node
// @bondprobe/pay-mcp. With no command it runs the MCP server (stdio), configured with environment variables: policy.ts PolicyEnv and the following:
//   X402_KEYPAIR_PATH  payment wallet key file (Solana CLI JSON). Without it, no payments (x402_quote only)
//   X402_RPC_URL       RPC used to build payment transactions (public RPC if unset)
//   X402_HISTORY_PATH  payment history JSONL (default ~/.agent402/payments.jsonl)
//   X402_DNS_CHECK  off = skip the resolved-address check for requests outside the payment allowlist (netguard.ts; skipped behind HTTPS_PROXY)
//   X402_ALLOWED_NETWORKS / X402_PREFER_NETWORK / X402_EVM_KEY_PATH  Base (EVM) per-request payments, off by default (evm-config.ts)
//   X402_ATTESTATION_SIGNERS / X402_ATTESTATION_REQUIRED  check a caller-attached signed attestation about the receiver offline; off by default (attestation.ts)
//   X402_PAUSE_AFTER_REFUSALS  after N refused payment attempts in a row, refuse every payment until restart; off by default (agent.ts)
//   X402_PAYMENT_ID            'on': send an x402 payment-identifier when the seller's 402 declares it (Solana); off by default (agent.ts)
//   X402_DISCOVERY_ECHO        'on': copy the seller's declared extensions.bazaar into the payment payload (catalog listing); off by default (agent.ts)
//   X402_PAYMENT_JOURNAL       'on': local payment journal for Solana payments (s8-runtime.ts); off by default
//   X402_JOURNAL_DIR / X402_JOURNAL_STORE_DIR  journal folder / its checkpoint and key folder (default ~/.agent402/journal, ~/.agent402/journal-store)
//   X402_BOND_PREFER / X402_UNBONDED_CONFIRM_ABOVE_USD  check a 402 extensions.bond claim on chain, ask before paying above a threshold (a balance read is not a lock); off by default (bond-402.ts)
//   X402_TRUST_FILE  sellers added with x402_trust after the human approves (default ~/.agent402/trusted.json; off = no trust tools)
// Allowlists (X402_ALLOWED_DOMAINS, X402_TRUSTED_PAY_TO) default to empty = reject everything
// Commands: init (create a dedicated payment wallet key file), export-csv (payment history as CSV), verify-receipt, help
import { journalReason, openS8, paymentJournalFromEnv, type S8Runtime } from './s8-runtime.js';
import { TOKEN_PROGRAM } from './bond-tx.js';
import { TOKEN_2022_PROGRAM } from './svm-verify.js';
import { attestationPolicyFromEnv } from './attestation.js';
import { discoveryEchoFromEnv, pauseAfterRefusalsFromEnv, paymentIdFromEnv } from './agent.js';
import { rpcAllowances } from './delegation.js';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { historyToCsv } from './csv.js';
import { jsonlHistory } from './history.js';
import { rpcAccounts } from './locks.js';
import { rpcClock } from './bond.js';
import { bondPolicyFromEnv, bondRpc } from './bond-sign.js';
import { exposureRpc } from './bond-v2-exposure.js';
import { initWallet } from './init.js';
import { policyFromEnv } from './policy.js';
import { applyTrust, fileTrustStore } from './trust.js';
import { evmConfigFromEnv } from './evm-config.js';
import { createPayServer } from './tools.js';
import { singleDispatchFetch } from './single-dispatch.js';
import { bondV2PolicyFromEnv, resolveV2Program } from './bond-v2.js';
import { bondPreferPolicy } from './bond-402.js';
import { mcpTasksFromEnv } from './bond-v2-task.js';
import { rpcReadTx, verifyReceipt, type ChainTx } from './verify-receipt.js';

/** X402_BOND_DIRECTORY_URL: unset = the default directory, "off" = bond_find_sellers refuses, otherwise an https URL */
function directoryUrlFromEnv(v: string | undefined): string | null | undefined {
  const t = v?.trim();
  if (!t) return undefined;
  if (t.toLowerCase() === 'off') return null;
  if (!t.startsWith('https://')) { console.error('X402_BOND_DIRECTORY_URL must be an https URL or "off"; the seller directory is off'); return null; }
  return t;
}
import { loadWallet, type Wallet } from './wallet.js';
// Base wallet code (viem, @x402/evm) is imported only when Base is turned on — see evm-load.ts
import { loadEvmWalletLazy } from './evm-load.js';

const DEFAULT_HISTORY = join(homedir(), '.agent402', 'payments.jsonl');
const HELP = `@bondprobe/pay-mcp

  npx -y @bondprobe/pay-mcp                     run the MCP server (stdio)
  npx -y @bondprobe/pay-mcp init [--path <file>] [--network devnet]
                                                   create a dedicated payment wallet key file (default ~/.agent402/pay-wallet.json)
  npx -y @bondprobe/pay-mcp export-csv [--history <file>] [--out <file>]
                                                   write the local payment history as CSV (stdout unless --out)
  npx -y @bondprobe/pay-mcp verify-receipt --receipt <value or @file> [--signer <base58>] [--response-file <file>]
         [--method GET|POST] [--url <url or path>] [--request-body-file <file>] [--rpc <url>|--no-chain]
                                                   check a seller's signed x402 receipt; exit 0 only if every given check passes
  npx -y @bondprobe/pay-mcp verify-proof --bundle <file> [--signer <seller receipt key>] [--rules-from-env] [--rpc <url>|--no-chain]
                                                   check a payment proof bundle (rules hash, recipient, host, receipt, payment on chain);
                                                   --rules-from-env compares with the X402_* rules in this environment
`;

const [cmd, ...args] = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (cmd === 'init') {
  try {
    const r = await initWallet({ path: opt('--path'), network: opt('--network') === 'devnet' ? 'devnet' : 'mainnet' });
    console.log(r.text);
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
} else if (cmd === 'export-csv') {
  const history = jsonlHistory(opt('--history') ?? process.env.X402_HISTORY_PATH ?? DEFAULT_HISTORY, () => ({ USDC: '', PREQ: '', A402: '' }));
  const entries = history.list(Number.MAX_SAFE_INTEGER).reverse(); // oldest first
  const csv = historyToCsv(entries);
  const outPath = opt('--out');
  if (!outPath) process.stdout.write(csv);
  else {
    try {
      writeFileSync(outPath, csv, { flag: 'wx' });
      console.error(`Wrote ${entries.length} payment record(s) to ${outPath}`);
    } catch (e) {
      console.error((e as NodeJS.ErrnoException).code === 'EEXIST' ? `A file already exists at ${outPath}. It was not changed.` : (e as Error).message);
      process.exitCode = 1;
    }
  }
} else if (cmd === 'verify-receipt') {
  const { readFileSync } = await import('node:fs');
  const val = (v: string | undefined) => (v?.startsWith('@') ? readFileSync(v.slice(1), 'utf8').trim() : v);
  const receipt = val(opt('--receipt'));
  if (!receipt) { console.error(`--receipt is required\n\n${HELP}`); process.exitCode = 2; }
  else {
    const { createHash } = await import('node:crypto');
    const file = (f?: string) => (f ? readFileSync(f, 'utf8') : undefined);
    const rf = opt('--response-file');
    // hash the file's exact bytes (works for any content type)
    const responseBodySha256 = rf ? createHash('sha256').update(readFileSync(rf)).digest('hex') : undefined;
    const rpc = args.includes('--no-chain') ? null : opt('--rpc') ?? process.env.X402_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
    let chainTx: ChainTx | null | undefined;
    try {
      const tx = JSON.parse(Buffer.from(receipt.split('.')[0] ?? '', 'base64url').toString()).payment?.transaction;
      if (rpc && typeof tx === 'string') chainTx = await rpcReadTx(rpc)(tx);
    } catch { chainTx = undefined; }
    const r = await verifyReceipt(receipt, { expectedSigner: opt('--signer'), method: opt('--method'), url: opt('--url'),
      requestBody: file(opt('--request-body-file')), responseBodySha256, chainTx });
    console.log(JSON.stringify(r, null, 2));
    process.exitCode = r.verified ? 0 : 1;
  }
} else if (cmd === 'verify-proof') {
  const { readFileSync } = await import('node:fs');
  const { verifyProofBundle } = await import('./proof-bundle.js');
  const f = opt('--bundle');
  if (!f) { console.error(`--bundle is required\n\n${HELP}`); process.exitCode = 2; }
  else {
    try {
      const bundle = JSON.parse(readFileSync(f, 'utf8')) as { payment?: { transaction?: unknown } };
      const policy = args.includes('--rules-from-env') ? policyFromEnv(process.env) : undefined;
      const rpc = args.includes('--no-chain') ? null : opt('--rpc') ?? process.env.X402_RPC_URL ?? 'https://api.mainnet-beta.solana.com';
      const tx = bundle?.payment?.transaction;
      const chainTx: ChainTx | null | undefined = rpc && typeof tx === 'string' ? await rpcReadTx(rpc)(tx).catch(() => undefined) : undefined;
      const signer = opt('--signer');
      const r = await verifyProofBundle(bundle, { ...(policy ? { policy } : {}), ...(chainTx !== undefined ? { chainTx } : {}), ...(signer ? { expectedSigner: signer } : {}) });
      console.log(JSON.stringify(r, null, 2));
      process.exitCode = r.verified ? 0 : 1;
    } catch (e) {
      console.error((e as Error).message);
      process.exitCode = 2;
    }
  }
} else if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(HELP);
} else if (cmd) {
  console.error(`Unknown command: ${cmd}\n\n${HELP}`);
  process.exitCode = 2;
} else {
  // If PREQ is allowed but its mint is empty, stop here with an error (policyFromEnv)
  const policy = policyFromEnv(process.env);
  // If A402 (v1) is enabled explicitly, print the deprecation warning (stderr; stdout is for MCP)
  for (const w of policy.warnings) console.error(`[bondprobe-pay] WARNING: ${w}`);
  // Network settings: unknown names or a preferred network that is not allowed stop the server (nothing starts half-configured)
  const evm = evmConfigFromEnv(process.env);
  if (evm.problems.length) throw new Error(`Network settings: ${evm.problems.join('; ')}`);
  for (const w of evm.warnings) console.error(`[bondprobe-pay] WARNING: ${w}`);
  const wallet: Wallet | null = process.env.X402_KEYPAIR_PATH
    ? await loadWallet(process.env.X402_KEYPAIR_PATH, policy, process.env.X402_RPC_URL).catch((e) => {
      console.error(`[bondprobe-pay] could not load wallet, starting without payments: ${(e as Error).message}`);
      return null;
    })
    : null;
  // Base wallet only when base is allowed and a key file is set; on any error, Base options are refused (Solana is unaffected)
  const evmWallet: Wallet | null = evm.evmNetwork && evm.evmKeyPath
    ? await loadEvmWalletLazy(evm.evmKeyPath, evm.evmNetwork, policy).catch((e) => {
      console.error(`[bondprobe-pay] could not load the Base key, Base payments are refused: ${(e as Error).message}`);
      return null;
    })
    : null;
  const history = jsonlHistory(process.env.X402_HISTORY_PATH ?? DEFAULT_HISTORY, () => policy.mints);
  // Sellers trusted with x402_trust (human-confirmed) are added to the allowlists; X402_TRUST_FILE=off turns this off
  const envAllow = { domains: [...policy.allowedDomains], payTo: [...policy.trustedPayTo] };
  const trustIn = (process.env.X402_TRUST_FILE ?? '').trim();
  const trustPath = trustIn || join(homedir(), '.agent402', 'trusted.json');
  const trust = trustIn.toLowerCase() === 'off' ? undefined : fileTrustStore(trustPath);
  if (trust) { const n = applyTrust(policy, trust); if (n) console.error(`[bondprobe-pay] ${n} seller(s) trusted with x402_trust (${trustPath})`); }
  const rpc = process.env.X402_RPC_URL ?? (policy.network.includes('EtWTRAB') ? 'https://api.devnet.solana.com' : 'https://api.mainnet-beta.solana.com');
  // Opt-in payment journal (X402_PAYMENT_JOURNAL=on): if it cannot be opened safely, Solana payments stay off
  let solanaWallet = wallet;
  let s8: S8Runtime | undefined;
  let journalUnavailable: string | undefined;
  const journalOn = paymentJournalFromEnv(process.env);
  if (journalOn && wallet) {
    const o = await openS8({ rpcUrl: rpc, network: policy.network, tokenProgramOf: (m) => (m && m === policy.mints.USDC ? TOKEN_PROGRAM : m && m === policy.mints.PREQ ? TOKEN_2022_PROGRAM : null), ...(process.env.X402_JOURNAL_DIR ? { dir: process.env.X402_JOURNAL_DIR } : {}), ...(process.env.X402_JOURNAL_STORE_DIR ? { storeDir: process.env.X402_JOURNAL_STORE_DIR } : {}) });
    if ('off' in o) { journalUnavailable = journalReason(o.off); console.error(`[bondprobe-pay] payment journal could not be opened (${journalUnavailable}): Solana payments are off until this is fixed`); solanaWallet = null; }
    else {
      s8 = o;
      // A normal shutdown releases the journal lock, so the next start does not report lock_stale
      let journalClosed = false;
      const closeJournal = () => { if (journalClosed) return; journalClosed = true; try { o.close(); } catch { /* already closed */ } };
      process.once('exit', closeJournal);
      // Exit code 128 + signal number, as a shell reports a signal termination
      const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;
      for (const [sig, n] of Object.entries(SIGNALS)) process.once(sig, () => { closeJournal(); process.exit(128 + n); });
      if (!process.stdin.readableEnded) process.stdin.once('end', () => { closeJournal(); process.exit(0); });
    }
  }
  await createPayServer({ policy, trust, envAllow, wallet: solanaWallet, ...(s8 ? { s8 } : {}), ...(journalOn ? { paymentJournal: { on: true, ...(journalUnavailable ? { unavailable: journalUnavailable } : {}) } } : {}), history, fetch, paidFetch: singleDispatchFetch, accounts: rpcAccounts(rpc), clock: rpcClock(rpc), bondPolicy: bondPolicyFromEnv(process.env), bondRpc: bondRpc(rpc), exposureRpc: exposureRpc(rpc),
    bondDirectoryUrl: directoryUrlFromEnv(process.env.X402_BOND_DIRECTORY_URL), readTx: rpcReadTx(rpc),
    bondV2Program: resolveV2Program(process.env, rpc), bondV2Policy: bondV2PolicyFromEnv(process.env),
    mcpTasks: mcpTasksFromEnv(process.env.X402_MCP_TASKS), evm, evmWallet, allowances: rpcAllowances(rpc),
    attestation: attestationPolicyFromEnv(process.env), pauseAfterRefusals: pauseAfterRefusalsFromEnv(process.env), paymentId: paymentIdFromEnv(process.env), discoveryEcho: discoveryEchoFromEnv(process.env),
    bond402: (() => { const prefer = bondPreferPolicy(process.env); const prog = resolveV2Program(process.env, rpc); return { prefer, check: prefer.prefer && prog && policy.mints.USDC ? { fetch, rpcUrl: rpc, v2Program: prog, usdcMint: policy.mints.USDC } : null }; })() }).connect(new StdioServerTransport());
}
