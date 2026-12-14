// @bondprobe/pay-server/check402 — look at an x402 402 answer the way a buyer's agent will, without a wallet.
// Read only: one HTTP request to the URL you give (GET by default), nothing is signed or paid, no key is read.
// Each finding is one line: "fix" (a buyer will stop here), "note" (works, but worth a look) or "ok".
import { decodePaymentRequiredHeader } from '@x402/core/http';

export type Level = 'ok' | 'note' | 'fix';
export interface Finding { level: Level; code: string; message: string }

export interface Answer {
  status: number;
  header: (name: string) => string | null;
  body: string;
}

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const KNOWN_USDC: Record<string, { label: string; usdc: string }> = {
  [SOLANA_MAINNET]: { label: 'Solana mainnet', usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  [SOLANA_DEVNET]: { label: 'Solana devnet', usdc: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' },
  'eip155:8453': { label: 'Base', usdc: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
  'eip155:84532': { label: 'Base Sepolia', usdc: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' },
};
const OLD_NAMES: Record<string, string> = { solana: SOLANA_MAINNET, 'solana-devnet': SOLANA_DEVNET, base: 'eip155:8453', 'base-sepolia': 'eip155:84532' };
// Names seen in the field that are neither x402 v1 names nor CAIP-2 ids; buyers that match CAIP-2 skip them
const LOOKALIKE: Record<string, string> = { 'solana-mainnet': SOLANA_MAINNET, 'solana-mainnet-beta': SOLANA_MAINNET, 'mainnet-beta': SOLANA_MAINNET, 'base-mainnet': 'eip155:8453' };
const DESCRIPTION_MAX = 500;
// Node.js fetch (undici) refuses a response whose headers together pass 16 KB (UND_ERR_HEADERS_OVERFLOW) before the 402 can be read
const NODE_HEADERS_MAX = 16 * 1024;
// Python aiohttp refuses a header line over 8190 bytes by default (name included); 8000 leaves a margin (queue 359).
const AIOHTTP_LINE_MAX = 8190;
const HEADER_LARGE = 8000;
const ICON_FORMATS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);

// Hosting platforms answer 402 themselves when a deployment is blocked (billing, plan or resource limit). Seen in the
// 12-04 Index run: Vercel (`x-vercel-error` header, body {"error":{"code":"402"}}) and Appwrite (`router_limit_exceeded`).
function hostingBlock(a: Answer, body: Record<string, unknown> | null): string | null {
  const v = a.header('x-vercel-error');
  if (v) return `Vercel x-vercel-error: ${v.slice(0, 60)}`;
  if (body && body.type === 'router_limit_exceeded') return 'Appwrite router_limit_exceeded';
  return null;
}
// fixes inside one option that make the official 2.31 scheme client throw after the option was selected (queue 426)
const FIRST_OPTION_BLOCKING = new Set(['fee_payer', 'eip712_domain', 'upto_facilitator', 'upto_svm_extra']);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
// Messages are capped (a seller's values end up in them, and agents read them); seller values inside are quoted and cut with q()
// Control characters are replaced too: the CLI prints messages to a terminal or CI log
const f = (level: Level, code: string, message: string): Finding => {
  const m = message.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
  return { level, code, message: m.length > 600 ? `${m.slice(0, 600)}…` : m };
};
/** A value taken from the seller's answer, as quoted text of at most 80 characters */
const q = (v: unknown): string => {
  const cut = (s: string) => (s.length > 80 ? `${s.slice(0, 80)}…` : s);
  return typeof v === 'string' ? JSON.stringify(cut(v)) : cut(JSON.stringify(v ?? null) ?? 'null');
};
/** Reads at most `max` bytes of a body as text and cancels the rest (a hostile server cannot fill memory, compressed or not) */
async function readTextCapped(res: Response, max: number): Promise<string> {
  try {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = max - total;
      chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
      total += Math.min(value.byteLength, room);
      if (total >= max) { await reader.cancel().catch(() => undefined); break; }
    }
    const out = new Uint8Array(total); let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return new TextDecoder().decode(out);
  } catch { return ''; }
}

function usdcText(amount: string): string {
  const n = BigInt(amount);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''} USDC`;
}

function checkOption(r: Record<string, unknown>, i: number, v1 = false): Finding[] {
  const out: Finding[] = [];
  const p = `accepts[${i}]`;
  const rawNetwork = typeof r.network === 'string' ? r.network : '';
  // inside an x402 v1 object a v1 name ("base", "solana") is right: check the rest as its CAIP-2 network
  const network = v1 && OLD_NAMES[rawNetwork] ? OLD_NAMES[rawNetwork]! : rawNetwork;
  // "upto" (pay up to amount, settle what was used) has official clients in @x402/evm and @x402/svm 2.31 (UptoEvmScheme,
  // UptoSvmScheme): a note, not a fix (queue 405). Other scheme names stay a fix.
  const upto = r.scheme === 'upto' && (network.startsWith('eip155:') || network.startsWith('solana:'));
  if (upto) out.push(f('note', 'scheme_upto', `${p}: scheme "upto" (the buyer authorizes up to amount; the seller settles what was used). The official @x402/evm and @x402/svm clients (2.31) pay it; buyers that pay only "exact" skip this option.`));
  else if (r.scheme !== 'exact') out.push(f('fix', 'scheme', `${p}: scheme is ${q(r.scheme ?? null)}; buyer tools pay the "exact" scheme.`));
  if (OLD_NAMES[network]) out.push(f('fix', 'network_name', `${p}: network "${network}" is a v1 name; x402 v2 uses CAIP-2 ("${OLD_NAMES[network]}").`));
  else if (LOOKALIKE[network]) out.push(f('fix', 'network_name', `${p}: network "${network}" is not an x402 network id; buyers that match CAIP-2 skip this option. For ${KNOWN_USDC[LOOKALIKE[network]]?.label ?? 'this network'} use "${LOOKALIKE[network]}".`));
  const known = KNOWN_USDC[network];
  if (!network) out.push(f('fix', 'network_missing', `${p}: network is missing.`));
  else if (!known && !OLD_NAMES[network] && !LOOKALIKE[network]) out.push(f('note', 'network_other', `${p}: network ${String(network).slice(0, 80)} is not Solana or Base; buyers limited to those skip this option.`));
  const asset = typeof r.asset === 'string' ? r.asset : '';
  const isUsdc = known && (network.startsWith('eip155:') ? asset.toLowerCase() === known.usdc : asset === known.usdc);
  if (!asset) out.push(f('fix', 'asset_missing', `${p}: asset is missing.`));
  else if (known && !isUsdc) out.push(f('note', 'asset_not_usdc', `${p}: asset is not USDC on ${known.label}; most buyers allow only USDC by default.`));
  const amount = typeof r.amount === 'string' ? r.amount : typeof r.maxAmountRequired === 'string' ? r.maxAmountRequired : '';
  if (!v1 && typeof r.amount !== 'string' && typeof r.maxAmountRequired === 'string') out.push(f('fix', 'amount_field', `${p}: price is in maxAmountRequired (v1); x402 v2 uses "amount".`));
  if (!/^\d+$/.test(amount)) out.push(f('fix', 'amount_format', `${p}: amount must be a whole number string in the smallest unit (1 USDC = "1000000").`));
  else if (BigInt(amount) === 0n) out.push(f('fix', 'amount_zero', `${p}: amount is 0; buyers refuse a zero price.`));
  else if (isUsdc) out.push(f('ok', 'price', `${p}: ${known!.label}, ${usdcText(amount)} (amount "${amount}").`));
  const payTo = typeof r.payTo === 'string' ? r.payTo : '';
  if (!payTo) out.push(f('fix', 'payto_missing', `${p}: payTo is missing.`));
  else if (network.startsWith('eip155:') && !/^0x[0-9a-fA-F]{40}$/.test(payTo)) out.push(f('fix', 'payto_format', `${p}: payTo is not a 0x address.`));
  else if (network.startsWith('solana:') && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo)) out.push(f('fix', 'payto_format', `${p}: payTo is not a Solana address.`));
  if (typeof r.maxTimeoutSeconds !== 'number' || r.maxTimeoutSeconds <= 0) out.push(f('note', 'timeout', `${p}: maxTimeoutSeconds is missing or not positive.`));
  const extra = isObj(r.extra) ? r.extra : {};
  if (network.startsWith('solana:') && typeof extra.feePayer !== 'string') out.push(f('fix', 'fee_payer', `${p}: extra.feePayer is missing; Solana "exact" buyers need the facilitator's fee payer address.`));
  if (network.startsWith('solana:') && Array.isArray(extra.transactionVersions) && extra.transactionVersions.includes(1)) out.push(f('note', 'tx_version_1', `${p}: extra.transactionVersions includes 1, so buyers may settle this option as a version-1 Solana transaction. Code that reads your settlements with getTransaction must pass maxSupportedTransactionVersion: 1 (with 0 the RPC answers error -32015).`));
  // Permit2 (exact with assetTransferMethod "permit2", and every EVM "upto" option) signs the Permit2 domain, not the token's:
  // @x402/evm 2.31 needs extra.name/version only for EIP-3009 (exact without permit2). Without them it only skips the optional
  // EIP-2612 gas-sponsoring permit (queue 405).
  const permit2Path = upto || extra.assetTransferMethod === 'permit2';
  if (upto && network.startsWith('eip155:') && typeof extra.facilitatorAddress !== 'string') out.push(f('fix', 'upto_facilitator', `${p}: "upto" option without extra.facilitatorAddress; the official @x402/evm upto client (2.31) refuses it ("upto scheme requires facilitatorAddress").`));
  if (upto && network.startsWith('solana:') && (typeof extra.receiverAuthorizer !== 'string' || !extra.receiverAuthorizer || typeof extra.withdrawDelay !== 'number' || !Number.isInteger(extra.withdrawDelay) || extra.withdrawDelay <= 0)) out.push(f('fix', 'upto_svm_extra', `${p}: Solana "upto" option needs extra.receiverAuthorizer and a positive whole extra.withdrawDelay; the official @x402/svm upto client (2.31) refuses it without them.`));
  if (network.startsWith('eip155:') && !permit2Path && (typeof extra.name !== 'string' || typeof extra.version !== 'string')) out.push(f('fix', 'eip712_domain', `${p}: extra.name and extra.version (the token's EIP-712 domain, "USD Coin" / "2" for Base USDC) are missing.`));
  if (network.startsWith('eip155:') && extra.assetTransferMethod === 'permit2') out.push(f('note', 'permit2', `${p}: asks for Permit2 (extra.assetTransferMethod "permit2"). Buyers that sign only EIP-3009 transferWithAuthorization skip this option; USDC on Base supports EIP-3009.`));
  return out;
}

/** All findings for one answer. Pure */
export function inspect402(a: Answer, requestUrl: string): Finding[] {
  const out: Finding[] = [];
  if (a.status !== 402) {
    out.push(f('fix', 'status', `Answered HTTP ${a.status}, not 402. Check the URL, the method, and that the route asks for payment before it checks other input.`));
    return out;
  }
  const header = a.header('payment-required');
  let bodyJson: Record<string, unknown> | null = null;
  try { const j = JSON.parse(a.body); if (isObj(j)) bodyJson = j; } catch { /* not JSON */ }
  if (!header) {
    if (bodyJson && bodyJson.x402Version === 1 && Array.isArray(bodyJson.accepts)) out.push(f('note', 'v1_body_only', 'The payment details are only in the JSON body (x402 v1, no PAYMENT-REQUIRED header). The official @x402/core client (2.31) still reads this body; buyers that read only the v2 header do not. Add a PAYMENT-REQUIRED header only together with accepting the v2 PAYMENT-SIGNATURE header: with the header present, v2 clients pay in v2 form.'));
    else if (/^\s*payment\b/i.test(a.header('www-authenticate') ?? '')) out.push(f('note', 'mpp', 'This 402 uses WWW-Authenticate: Payment (Machine Payments Protocol), not x402. x402 buyers need a PAYMENT-REQUIRED header.'));
    else if (bodyJson && bodyJson.x402Version === 2 && Array.isArray(bodyJson.accepts)) out.push(f('fix', 'v2_body_only', 'x402 v2 payment details are only in the JSON body. v2 clients read the PAYMENT-REQUIRED header (base64 of the same JSON); the official @x402/core client (2.31) refuses this answer with "Invalid payment required response". Send the same object in the PAYMENT-REQUIRED header.'));
    else if (hostingBlock(a, bodyJson)) out.push(f('fix', 'host_platform_402', `This 402 comes from the hosting platform, not from an x402 server (${hostingBlock(a, bodyJson)}). The route is not running until the hosting account or plan allows it again; no buyer can pay it.`));
    else out.push(f('fix', 'header_missing', 'HTTP 402 without a PAYMENT-REQUIRED header.'));
    return out;
  }
  let pr: Record<string, unknown>;
  try { pr = decodePaymentRequiredHeader(header) as unknown as Record<string, unknown>; } catch {
    out.push(f('fix', 'header_undecodable', 'PAYMENT-REQUIRED is not base64 JSON that @x402/core can decode.'));
    return out;
  }
  out.push(f('ok', 'header', 'PAYMENT-REQUIRED header decodes.'));
  if (header.length > HEADER_LARGE) {
    const line = 'PAYMENT-REQUIRED: '.length + header.length;
    const over = line > AIOHTTP_LINE_MAX ? ` This header line is ${line} bytes, over that limit.` : '';
    out.push(f('note', 'header_large', `PAYMENT-REQUIRED header is ${header.length} bytes. Python aiohttp refuses a header line over ${AIOHTTP_LINE_MAX} bytes (name included) by default, and Node.js fetch refuses responses whose headers add up to more than ${NODE_HEADERS_MAX} bytes (UND_ERR_HEADERS_OVERFLOW), so buyers on those clients can fail before they read the 402.${over} Fewer accepts options or a shorter description and extensions keep it small.`));
  }
  // An x402 v1 object in the PAYMENT-REQUIRED header: the official @x402/core client (2.31) decodes it, pays in v1 form
  // (X-PAYMENT header), so v1 field names are right here — a note, not fixes (queue 404, same reasoning as v1_body_only)
  const v1 = pr.x402Version === 1;
  if (v1) out.push(f('note', 'v1_header', 'PAYMENT-REQUIRED carries an x402 v1 object (x402Version 1, maxAmountRequired, v1 network names). The official @x402/core client (2.31) reads it and pays in v1 form with the X-PAYMENT header; buyers that pay only x402 v2 skip it. Move to the v2 object only together with accepting the v2 PAYMENT-SIGNATURE header.'));
  else if (pr.x402Version !== 2) out.push(f('fix', 'version', `x402Version is ${q(pr.x402Version ?? null)}; the header format is x402 v2.`));
  const accepts = Array.isArray(pr.accepts) ? (pr.accepts as unknown[]).filter(isObj) : [];
  if (!accepts.length) out.push(f('fix', 'accepts_empty', 'accepts is empty: there is nothing a buyer can pay.'));
  const perOption = accepts.map((r, i) => checkOption(r, i, v1));
  perOption.forEach((list) => out.push(...list));
  // The official @x402/core x402Client (2.31) takes, by default, the FIRST option among those it has a scheme registered
  // for, then builds the payload; it does not fall back to the next option when that throws. So a refusal in accepts[0]
  // also stops a buyer that registered both networks, even when a later option is payable (2026-12-05 reproduction,
  // scripts/x402-client-repro.ts REPRO_FULL). A note only: buyers that registered just the later network still pay.
  const firstBlock = (perOption[0] ?? []).find((x) => x.level === 'fix' && FIRST_OPTION_BLOCKING.has(x.code));
  const payableLater = perOption.findIndex((list, i) => i > 0 && !list.some((x) => x.level === 'fix'));
  if (firstBlock && payableLater > 0) out.push(f('note', 'first_option_blocks', `accepts[0] has ${firstBlock.code}, and the official @x402/core x402Client (2.31) picks the first option it supports by default without trying the next one: a buyer with both networks registered stops there, although accepts[${payableLater}] is payable. Fix accepts[0] or list a payable option first.`));
  // A $0 option next to a sign-in-with-x challenge is a wallet sign-in gate (a free route that asks who you are), not a price
  if (isObj(pr.extensions) && isObj(pr.extensions['sign-in-with-x'])) {
    for (let k = 0; k < out.length; k++) {
      const x = out[k]!;
      if (x.code !== 'amount_zero') continue;
      const p = x.message.split(':')[0];
      out[k] = f('note', 'amount_zero_siwx', `${p}: amount is 0 with a sign-in-with-x challenge: a wallet sign-in gate, not a price. Buyers that only pay (no SIWX sign-in) stop here; list a paid route if you want them to reach it.`);
    }
  }
  // x402 payment-identifier extension (idempotency, x402-foundation docs/extensions/payment-identifier): read only, never a fix
  if (isObj(pr.extensions) && pr.extensions['payment-identifier'] !== undefined) {
    const pid = pr.extensions['payment-identifier'];
    const info = isObj(pid) && isObj(pid.info) ? pid.info : null;
    if (!info || typeof info.required !== 'boolean') out.push(f('note', 'payment_identifier_shape', 'extensions["payment-identifier"] has no boolean info.required; buyers that follow the x402 payment-identifier extension may ignore it.'));
    else if (info.required) out.push(f('note', 'payment_identifier_required', 'Requires a payment id (extensions["payment-identifier"] info.required is true): buyers that do not send one get an error instead of a paid response.'));
    else out.push(f('ok', 'payment_identifier', 'Declares the optional payment-identifier extension: a buyer can send a payment id so a retry is not processed twice (when your server caches by id).'));
  }
  // resource
  const res = isObj(pr.resource) ? pr.resource : null;
  const url = res && typeof res.url === 'string' ? res.url : '';
  if (!url) out.push(f('note', 'resource_url_missing', 'resource.url is missing.'));
  else {
    let abs: URL | null = null;
    try { abs = new URL(url); } catch { /* relative */ }
    const req = new URL(requestUrl);
    if (!abs) out.push(f('fix', 'resource_url_relative', 'resource.url is a relative path. Some buyers check it against their domain allowlist and refuse; send the full https URL.'));
    else {
      if (abs.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(abs.hostname)) out.push(f('fix', 'resource_url_http', 'resource.url uses http. Behind a TLS proxy, let the server see the public https URL (Express with @x402/express: app.set(\'trust proxy\', 1)) or build it from the public https URL; some buyers refuse non-https resource URLs.'));
      if (abs.hostname !== req.hostname) out.push(f('note', 'resource_url_host', `resource.url is on another host (${abs.hostname.slice(0, 80)}); buyers must allow that host too.`));
    }
  }
  const desc = res && typeof res.description === 'string' ? res.description.trim() : '';
  if (!desc) out.push(f('note', 'description_missing', 'resource.description is empty; discovery catalogs and agents use it to decide.'));
  else if ([...desc].length > DESCRIPTION_MAX) out.push(f('fix', 'description_too_long', `resource.description is ${[...desc].length} characters (Unicode code points). Payments for resources with longer descriptions than about ${DESCRIPTION_MAX} have been refused by the CDP facilitator without a clear error (x402 issue #2993); keep it at ${DESCRIPTION_MAX} or fewer.`));
  if (res && typeof res.mimeType !== 'string') out.push(f('note', 'mime_missing', 'resource.mimeType is missing.'));
  if (res && typeof res.iconUrl === 'string') {
    try {
      const u = new URL(res.iconUrl);
      const ext = (u.pathname.split('.').pop() ?? '').toLowerCase();
      if (u.protocol !== 'https:') out.push(f('fix', 'icon_http', 'resource.iconUrl is not https.'));
      if (!ICON_FORMATS.has(ext)) out.push(f('note', 'icon_format', `resource.iconUrl format "${ext}" may not be accepted (PNG, JPG, JPEG, WebP or GIF; not SVG).`));
    } catch { out.push(f('fix', 'icon_url', 'resource.iconUrl is not a valid URL.')); }
  }
  // discovery
  const bz = isObj(pr.extensions) && isObj(pr.extensions.bazaar) ? pr.extensions.bazaar : null;
  if (!bz) out.push(f('note', 'discovery_missing', 'No extensions.bazaar: discovery catalogs cannot show an input example (optional).'));
  else {
    const info = isObj(bz.info) ? bz.info : null;
    const input = info && isObj(info.input) ? info.input : null;
    if (!input) out.push(f('note', 'discovery_input', 'extensions.bazaar has no info.input example.'));
    else if (input.method !== 'GET' && input.method !== 'POST') out.push(f('note', 'discovery_method', 'extensions.bazaar info.input.method is not GET or POST.'));
    if (!isObj(bz.schema)) out.push(f('note', 'discovery_schema', 'extensions.bazaar has no schema.'));
    if (input && (input.method === 'GET' || input.method === 'POST')) out.push(f('ok', 'discovery', `Discovery metadata present (input ${input.method}).`));
  }
  return out;
}

/** USDC amounts (smallest unit) of the well-formed USDC options in a 402 answer; [] when there are none. Pure (queue 260) */
export function paidUsdc402(a: Answer): string[] {
  if (a.status !== 402) return [];
  const header = a.header('payment-required');
  if (!header) return [];
  let pr: Record<string, unknown>;
  try { pr = decodePaymentRequiredHeader(header) as unknown as Record<string, unknown>; } catch { return []; }
  const accepts = Array.isArray(pr.accepts) ? (pr.accepts as unknown[]).filter(isObj) : [];
  const out: string[] = [];
  for (const r of accepts) {
    const network = typeof r.network === 'string' ? r.network : '';
    const known = KNOWN_USDC[network];
    const asset = typeof r.asset === 'string' ? r.asset : '';
    if (!known || !(network.startsWith('eip155:') ? asset.toLowerCase() === known.usdc : asset === known.usdc)) continue;
    if (typeof r.amount === 'string' && /^\d+$/.test(r.amount) && BigInt(r.amount) > 0n) out.push(r.amount);
  }
  return out;
}

export interface CheckOptions { method?: 'GET' | 'POST'; body?: string; timeoutMs?: number; bazaarInput?: boolean }

/** The request a 402's extensions.bazaar info.input asks catalogs and agents to send (PC-1205-b; x402 #3104). A GET input with query parameters
 *  becomes the checked URL with those parameters set (same origin and path); a POST input is reported without a request; anything else is null. Pure */
export function bazaarInputRequest(url: string, header: string | null): { method: 'GET'; url: string } | { method: 'POST' } | null {
  if (!header) return null;
  let pr: Record<string, unknown>;
  try { pr = decodePaymentRequiredHeader(header) as unknown as Record<string, unknown>; } catch { return null; }
  const bz = isObj(pr.extensions) && isObj(pr.extensions.bazaar) ? pr.extensions.bazaar : null;
  const info = bz && isObj(bz.info) ? bz.info : null;
  const input = info && isObj(info.input) ? info.input : null;
  if (!input) return null;
  if (input.method === 'POST') return { method: 'POST' };
  if (input.method !== 'GET' || !isObj(input.queryParams)) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const before = u.href;
  for (const [k, v] of Object.entries(input.queryParams)) if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') u.searchParams.set(k, String(v));
  return u.href === before ? null : { method: 'GET', url: u.href };
}

/** Required query inputs the 402's own extensions.bazaar schema declares (schema.properties.input.properties.queryParams.required)
 *  that the checked URL does not carry. Real buyer runs (12-11) found sellers that answer 402 to such a request, take a signed payment,
 *  then reject the paid retry with 400 — the 402 alone does not tell the buyer the input is missing. Pure, no request */
export function missingRequiredInput(url: string, header: string | null): string[] {
  if (!header) return [];
  let pr: Record<string, unknown>;
  try { pr = decodePaymentRequiredHeader(header) as unknown as Record<string, unknown>; } catch { return []; }
  const bz = isObj(pr.extensions) && isObj(pr.extensions.bazaar) ? pr.extensions.bazaar : null;
  const sch = bz && isObj(bz.schema) && isObj(bz.schema.properties) && isObj(bz.schema.properties.input) && isObj(bz.schema.properties.input.properties)
    && isObj(bz.schema.properties.input.properties.queryParams) ? bz.schema.properties.input.properties.queryParams : null;
  const required = sch && Array.isArray(sch.required) ? sch.required.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 64) : [];
  let u: URL;
  try { u = new URL(url); } catch { return []; }
  return [...new Set(required)].filter((k) => !u.searchParams.has(k)).slice(0, 10);
}

/** With --discovery: send the GET in extensions.bazaar info.input once (no payment header, redirects not followed) and say whether it reaches the 402 */
export async function bazaarInputCheck(url: string, header: string | null, timeoutMs: number, fetchImpl: typeof fetch = fetch): Promise<Finding[]> {
  const r = bazaarInputRequest(url, header);
  if (!r) return [];
  if (r.method === 'POST') return [f('note', 'bazaar_input_post', 'extensions.bazaar info.input declares POST, while this check and catalogs that list the URL use GET. Run the check again with --post \'<example input>\' to see the answer buyers that follow info.input get.')];
  const q = new URL(r.url).search.slice(0, 120);
  let status: number;
  try {
    const res = await fetchImpl(r.url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    status = res.status;
    await res.body?.cancel().catch(() => undefined);
  } catch { return [f('note', 'bazaar_input_unreadable', `GET with the query parameters in extensions.bazaar info.input (${q}) failed (network error or timeout).`)]; }
  if (status === 402) return [f('ok', 'bazaar_input_402', `The GET in extensions.bazaar info.input (${q}) also answers 402.`)];
  return [f('note', 'bazaar_input_not_402', `The GET in extensions.bazaar info.input (${q}) answered HTTP ${status}, not 402. Catalogs and agents send that example input; make it reach the 402 too.`)];
}

/** One request to the URL (redirects not followed), then inspect402. Never sends a payment header */
export async function check402Url(url: string, o: CheckOptions = {}, fetchImpl: typeof fetch = fetch): Promise<Finding[]> {
  return (await check402UrlWithPrices(url, o, fetchImpl)).findings;
}

/** check402Url plus the USDC amounts the 402 asks for (used by --discovery to compare with the listed price). Same single request */
export async function check402UrlWithPrices(url: string, o: CheckOptions = {}, fetchImpl: typeof fetch = fetch): Promise<{ findings: Finding[]; usdcAmounts: string[] }> {
  const none = (x: Finding[]) => ({ findings: x, usdcAmounts: [] as string[] });
  let u: URL;
  try { u = new URL(url); } catch { return none([f('fix', 'url', 'Not a valid URL.')]); }
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(u.hostname)) return none([f('fix', 'url_http', 'Use the public https URL.')]);
  const method = o.method ?? 'GET';
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method,
      redirect: 'manual',
      headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
      body: method === 'POST' ? (o.body ?? '{}') : undefined,
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
  } catch (e) {
    // Oversized response headers are the seller's to fix: Node-based buyers hit the same error. Other request errors are thrown as before
    const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
    if (cause && cause.code === 'UND_ERR_HEADERS_OVERFLOW') return none([f('fix', 'headers_too_large', `The response headers are larger than Node.js fetch accepts (${NODE_HEADERS_MAX} bytes in total, UND_ERR_HEADERS_OVERFLOW). Node-based buyers fail here before they can read the 402; make the PAYMENT-REQUIRED header and the other headers smaller.`)]);
    throw e;
  }
  if ([301, 302, 303, 307, 308].includes(res.status)) return none([f('fix', 'redirect', `Answered HTTP ${res.status} (redirect to ${q(res.headers.get('location') ?? '?')}). Buyers check the domain on each hop; list the final URL.`)]);
  const body = await readTextCapped(res, 20_000);
  const a: Answer = { status: res.status, header: (n) => res.headers.get(n), body };
  const list = inspect402(a, url);
  // A zero price on a request with no input is often a price that depends on the input: say how to look again
  if (method === 'GET' && list.some((x) => x.code === 'amount_zero')) list.push(f('note', 'amount_zero_no_input', 'This request sent no input. If the price depends on the input, run the check again with --post \'<example input>\' (or query parameters) to see the price buyers will get.'));
  if (method === 'GET' && res.status === 402) {
    const missing = missingRequiredInput(url, res.headers.get('payment-required'));
    if (missing.length) list.push(f('note', 'input_required_missing', `This request has no ${missing.map((k) => q(k)).join(', ')}, which the 402's own input schema marks as required, yet it answered 402. A buyer paying this exact request may sign a payment and get an error for the missing input instead of the data (careful sellers refuse it without settling). Buyers: add the input before paying. Sellers: a bare 402 for directories is fine; make sure a paid request without the input is refused before it settles.`));
  }
  if (o.bazaarInput && method === 'GET' && res.status === 402) list.push(...(await bazaarInputCheck(url, res.headers.get('payment-required'), o.timeoutMs ?? 15_000, fetchImpl)));
  return { findings: list, usdcAmounts: paidUsdc402(a) };
}

/** Text report: one line per finding, "fix" first */
export function formatFindings(list: Finding[], checked?: { method: 'GET' | 'POST'; url: string; discovery?: boolean }): string {
  const order: Level[] = ['fix', 'note', 'ok'];
  const lines = [...list].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level)).map((x) => `${x.level.padEnd(4)} ${x.message}`);
  if (checked?.discovery) lines.unshift(`Also read ${new URL(checked.url).origin}/openapi.json and /.well-known/x402 (GET, no payment header).`);
  if (checked) lines.unshift(`Checked ${checked.method} ${checked.url} without a payment header.`);
  const fixes = list.filter((x) => x.level === 'fix').length;
  lines.push(fixes ? `${fixes} thing(s) to fix before buyers' agents can pay.` : 'Nothing to fix found. Nothing was signed or paid.');
  return lines.join('\n');
}

/** JSON report for scripts and CI: the same findings, "fix" first, and the number of fixes */
export function findingsJson(url: string, list: Finding[]): string {
  const order: Level[] = ['fix', 'note', 'ok'];
  const findings = [...list].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
  return JSON.stringify({ url, fixes: list.filter((x) => x.level === 'fix').length, findings, signedOrPaid: false }, null, 2);
}

/** JSON report when the request itself failed (network error, timeout): no findings, fixes null */
/** Network failure causes a seller should see instead of a bare "fetch failed" (same codes as pay-mcp request_failed) */
const REQUEST_FAILED_HINTS: Record<string, string> = {
  ENOTFOUND: 'host not found (DNS)',
  EAI_AGAIN: 'DNS lookup failed temporarily',
  ECONNREFUSED: 'the server refused the connection',
  ECONNRESET: 'the connection was reset',
  ETIMEDOUT: 'the connection timed out',
  UND_ERR_CONNECT_TIMEOUT: 'connecting timed out',
  UND_ERR_SOCKET: 'the connection closed',
  UND_ERR_HEADERS_OVERFLOW: 'response headers are larger than this HTTP client accepts',
  CERT_HAS_EXPIRED: 'the TLS certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'the TLS certificate is self-signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'the TLS certificate chain contains a self-signed certificate',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'the TLS certificate chain is incomplete (missing intermediate certificate)',
  ERR_TLS_CERT_ALTNAME_INVALID: 'the TLS certificate does not cover this host name',
  TimeoutError: 'no answer before the deadline',
};
/** "Request failed: <code> (<what it means>)" from a fetch exception; the cause code comes from undici's error.cause */
export function requestFailedMessage(e: unknown): string {
  const err = (e && typeof e === 'object' ? e : {}) as { name?: unknown; message?: unknown; code?: unknown; cause?: { code?: unknown; message?: unknown } | null };
  const cause = err.cause && typeof err.cause === 'object' ? err.cause : null;
  const code = typeof cause?.code === 'string' ? cause.code
    : typeof err.code === 'string' ? err.code
    : err.name === 'TimeoutError' || err.name === 'AbortError' ? String(err.name)
    : null;
  const raw = String(typeof cause?.message === 'string' ? cause.message : typeof err.message === 'string' ? err.message : String(e)).replace(/\s+/g, ' ').slice(0, 160);
  if (!code) return `Request failed: ${raw}`;
  return `Request failed: ${code} (${REQUEST_FAILED_HINTS[code] ?? raw})`;
}

export function errorJson(url: string, message: string): string {
  return JSON.stringify({ url, fixes: null, error: message, findings: [], signedOrPaid: false }, null, 2);
}

// --- discovery documents (queue 240) ---
// x402scan reads /openapi.json first (an `x-payment-info` on each paid operation), then GET /.well-known/x402
// (version 1, absolute resource URLs); the 402 itself stays authoritative (Merit-Systems/x402scan docs/DISCOVERY.md, read 2026-11-29).
// Read only: two GET requests to the same origin, no payment header, nothing signed or paid.

/** One discovery document answer; null when the request itself failed */
export interface DocAnswer { status: number; body: string; location?: string | null }
export interface DiscoveryAnswers { openapi: DocAnswer | null; wellKnown: DocAnswer | null }

const DECIMAL = /^\d+(\.\d+)?$/;
const OP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];
const isLocal = (h: string) => ['127.0.0.1', 'localhost'].includes(h);

function readDoc(a: DocAnswer | null, path: string, code: string, out: Finding[]): Record<string, unknown> | null {
  if (!a) { out.push(f('note', `${code}_unreadable`, `GET ${path} failed (network error or timeout).`)); return null; }
  if ([301, 302, 303, 307, 308].includes(a.status)) { out.push(f('note', `${code}_redirect`, `GET ${path} answered HTTP ${a.status} (redirect to ${q(a.location ?? '?')}); serve it on this origin.`)); return null; }
  if (a.status !== 200) { out.push(f('note', `${code}_missing`, `GET ${path} answered HTTP ${a.status}.`)); return null; }
  let j: unknown;
  try { j = JSON.parse(a.body); } catch { j = undefined; }
  if (!isObj(j)) {
    // A 200 page that is not JSON is usually a catch-all (HTML) page: treat it as missing, not as a broken document
    if (/^\s*</.test(a.body)) { out.push(f('note', `${code}_missing`, `GET ${path} answered 200 with a page that is not JSON (often a catch-all page).`)); return null; }
    out.push(f('fix', `${code}_json`, `GET ${path} answered 200 but the body is not a JSON object.`)); return null;
  }
  return j;
}

function priceText(p: Record<string, unknown>): string | null {
  if (p.currency !== 'USD') return null;
  if (p.mode === 'fixed') return typeof p.amount === 'string' && DECIMAL.test(p.amount) && Number(p.amount) > 0 ? `fixed ${p.amount} USD` : null;
  if (p.mode === 'dynamic') {
    const ok = typeof p.min === 'string' && typeof p.max === 'string' && DECIMAL.test(p.min) && DECIMAL.test(p.max) && Number(p.min) <= Number(p.max) && Number(p.max) > 0;
    return ok ? `dynamic ${p.min}–${p.max} USD` : null;
  }
  return null;
}

/** OpenAPI paths are relative to a server URL (servers[].url may carry a base path such as /api/v1) and may hold
 *  templates such as /v1/vwap/{pair}, which match one path segment each. Reads the paid paths that way and returns the matching paths key (exact matches first) or null. Exported for tests */
export function openapiMatchPath(doc: Record<string, unknown>, paid: string[], reqPath: string): string | null {
  const bases = new Set<string>(['']);
  if (Array.isArray(doc.servers)) for (const sv of doc.servers) {
    if (!isObj(sv) || typeof sv.url !== 'string' || sv.url.includes('{')) continue;
    let path: string;
    try { path = new URL(sv.url, 'https://base.invalid').pathname; } catch { continue; }
    bases.add(path.replace(/\/+$/, ''));
  }
  const full = (base: string, p: string) => base + (p.startsWith('/') ? p : '/' + p);
  for (const base of bases) for (const p of paid) if (full(base, p) === reqPath) return p;
  // Segment by segment (no regex over the whole template: a hostile document cannot make matching slow).
  // A segment that is exactly {name} matches any one segment; a segment with text and parameters matches literally around them.
  const segMatch = (t: string, s: string) => {
    if (/^\{[^/{}]+\}$/.test(t)) return s.length > 0;
    if (!t.includes('{')) return t === s;
    const parts = t.split(/\{[^/{}]+\}/);
    if (parts.length > 4) return false;
    if (!s.startsWith(parts[0]) || !s.endsWith(parts[parts.length - 1])) return false;
    let at = parts[0].length;
    for (const mid of parts.slice(1, -1)) { const i = s.indexOf(mid, at + 1); if (i < 0) return false; at = i + mid.length; }
    return s.length - parts[parts.length - 1].length > at;
  };
  const reqSegs = reqPath.split('/');
  for (const base of bases) for (const p of paid) {
    if (!p.includes('{')) continue;
    const tSegs = full(base, p).split('/');
    if (tSegs.length === reqSegs.length && tSegs.every((t, i) => segMatch(t, reqSegs[i]))) return p;
  }
  return null;
}

function inspectOpenapi(doc: Record<string, unknown>, reqPath: string): Finding[] {
  const out: Finding[] = [];
  const info = isObj(doc.info) ? doc.info : {};
  const missing = [typeof doc.openapi !== 'string' && 'openapi', typeof info.title !== 'string' && 'info.title', typeof info.version !== 'string' && 'info.version', !isObj(doc.paths) && 'paths'].filter(Boolean);
  if (missing.length) out.push(f('fix', 'openapi_fields', `openapi.json is missing ${missing.join(', ')}.`));
  const paths = isObj(doc.paths) ? doc.paths : {};
  const paidPaths = new Set<string>();
  for (const [path, ops] of Object.entries(paths)) {
    if (!isObj(ops)) continue;
    for (const m of OP_METHODS) {
      const op = ops[m];
      if (!isObj(op) || !('x-payment-info' in op)) continue;
      paidPaths.add(path);
      const label = `${m.toUpperCase()} ${path}`;
      const pi = isObj(op['x-payment-info']) ? op['x-payment-info'] : {};
      // Seen in the field (2026-11-29 sweep): ["x402"] and [{"x402": {...}}, {"mpp": {...}}]; both name the protocols
      const protocols = Array.isArray(pi.protocols) ? pi.protocols.flatMap((x): string[] => typeof x === 'string' && x.length > 0 ? [x] : isObj(x) && Object.keys(x).length === 1 ? Object.keys(x) : []) : [];
      if (!protocols.length) out.push(f('fix', 'payment_info_protocols', `${label}: x-payment-info.protocols is missing or empty (for example [{"x402": {}}]).`));
      // Compared with @agentcash/discovery 1.7.5 (x402scan's discovery runtime) on 2026-11-30: with a structured price, string
      // protocol entries fail its schema and the price is dropped from the listing. Objects ([{"x402": {}}]) keep it.
      else if (isObj(pi.price) && (pi.protocols as unknown[]).some((x) => typeof x === 'string')) out.push(f('fix', 'payment_info_protocols_strings', `${label}: x-payment-info.protocols lists strings; with a structured price write them as objects ([{"x402": {}}]) or OpenAPI-first discovery tools drop the price.`));
      else if (!protocols.includes('x402')) out.push(f('note', 'payment_info_not_x402', `${label}: x-payment-info.protocols does not list "x402".`));
      const price = isObj(pi.price) ? pi.price : null;
      const text = price ? priceText(price) : null;
      if (price && price.mode === 'fixed' && price.currency === 'USD' && typeof price.amount === 'string' && DECIMAL.test(price.amount) && Number(price.amount) === 0) out.push(f('note', 'payment_info_price_zero', `${label}: x-payment-info price is 0 USD (a free or sign-in route); payment-only buyers will not call it as a paid route.`));
      else if (!price && (typeof pi.price === 'string' && pi.price.length > 0 || typeof pi.pricingMode === 'string' || typeof pi.minPrice === 'string')) out.push(f('note', 'payment_info_price_legacy', `${label}: x-payment-info uses the legacy flat price fields; discovery tools still parse them, but the structured shape {price: {mode, currency, amount}} is the current one.`));
      else if (!text) out.push(f('fix', 'payment_info_price', `${label}: x-payment-info.price must be {mode: "fixed", currency: "USD", amount: "0.05"} or {mode: "dynamic", currency: "USD", min: "0.01", max: "1.00"} (dollars as decimal strings).`));
      else if (price!.mode === 'fixed' && /^\d+$/.test(String(price!.amount)) && Number(price!.amount) >= 1000) out.push(f('note', 'payment_info_amount_units', `${label}: x-payment-info.price.amount is ${price!.amount} USD; this price is in dollars, not token units (the 402 amount is the one in token units).`));
      const responses = isObj(op.responses) ? op.responses : {};
      if (!('402' in responses)) out.push(f('fix', 'payment_info_no_402', `${label}: has x-payment-info but no "402" response in responses.`));
      if (text && protocols.length) out.push(f('ok', 'payment_info', `${label}: x-payment-info ${protocols.join(', ')}, ${text}.`));
    }
  }
  if (!paidPaths.size) out.push(f('note', 'openapi_no_payment_info', 'openapi.json has no operation with x-payment-info; discovery tools that read OpenAPI first will not see a paid route.'));
  else if (openapiMatchPath(doc, [...paidPaths], reqPath) === null) out.push(f('note', 'openapi_url_not_listed', `openapi.json does not mark ${reqPath} as paid (paid: ${[...paidPaths].join(', ')}).`));
  return out;
}

function inspectWellKnown(doc: Record<string, unknown>, req: URL): Finding[] {
  const out: Finding[] = [];
  if (doc.version !== 1) out.push(f('fix', 'well_known_version', `/.well-known/x402 version is ${q(doc.version ?? null)}; expected 1.`));
  const list = Array.isArray(doc.resources) ? doc.resources : null;
  if (!list || !list.length) { out.push(f('fix', 'well_known_resources', '/.well-known/x402 resources must be a non-empty list of URLs.')); return out; }
  let listed = false;
  for (const item of list as unknown[]) {
    // The spec lists plain URL strings; objects with a url (seen in the field) are read but noted
    const r = typeof item === 'string' ? item : isObj(item) && typeof item.url === 'string' ? item.url : null;
    if (typeof item !== 'string') out.push(f('note', 'well_known_resource_object', '/.well-known/x402 lists a resource as an object; the x402scan spec lists plain URL strings.'));
    if (r === null) continue;
    let u: URL | null = null;
    try { u = new URL(r); } catch { /* relative or "METHOD /path" */ }
    if (!u) {
      out.push(f('note', 'well_known_resource_relative', `/.well-known/x402 resource "${r.slice(0, 80)}" is not a full URL; the x402scan spec lists full https URLs.`));
      // A relative entry ("/path" or "METHOD /path", seen in the field) still lists the route on this origin
      const path = r.trim().replace(/^[A-Z]+\s+/, '').split(/[?#]/)[0];
      if (path.startsWith('/') && path === req.pathname) listed = true;
      continue;
    }
    if (u.protocol !== 'https:' && !isLocal(u.hostname)) out.push(f('fix', 'well_known_resource_url', `/.well-known/x402 resource ${r} is not https.`));
    if (u.hostname !== req.hostname) out.push(f('note', 'well_known_resource_host', `/.well-known/x402 resource ${r} is on another host.`));
    if (u.origin === req.origin && u.pathname === req.pathname) listed = true;
  }
  out.push(f('ok', 'well_known', `/.well-known/x402 lists ${list.length} resource(s).`));
  if (!listed) out.push(f('note', 'well_known_url_not_listed', `/.well-known/x402 does not list ${req.origin}${req.pathname}.`));
  return out;
}

/** Dollars as a decimal string -> USDC smallest units (6 decimals); null if it has more than 6 decimals */
function usdMicros(s: string): bigint | null {
  const [w, fr = ''] = s.split('.');
  if (fr.length > 6) return fr.slice(6).replace(/0+$/, '') ? null : BigInt(w! + fr.slice(0, 6));
  return BigInt(w! + fr.padEnd(6, '0'));
}

/** What the 402 of the checked request asks for, to compare with the listed x-payment-info price (queue 260) */
export interface PaidAnswer { method: 'GET' | 'POST'; usdcAmounts: string[] }

// Buyer agents and catalogs budget from the listed price and then pay the 402 amount: say when the two disagree. Notes only
function comparePrice(doc: Record<string, unknown>, reqPath: string, paid: PaidAnswer): Finding[] {
  if (!paid.usdcAmounts.length) return [];
  const m = paid.method.toLowerCase();
  const keys = isObj(doc.paths) ? Object.entries(doc.paths).filter(([, v]) => isObj(v) && isObj(v[m]) && 'x-payment-info' in (v[m] as Record<string, unknown>)).map(([k]) => k) : [];
  const key = openapiMatchPath(doc, keys, reqPath);
  const ops = key !== null && isObj(doc.paths) && isObj(doc.paths[key]) ? doc.paths[key] as Record<string, unknown> : null;
  const op = ops && isObj(ops[paid.method.toLowerCase()]) ? ops[paid.method.toLowerCase()] as Record<string, unknown> : null;
  const pi = op && isObj(op['x-payment-info']) ? op['x-payment-info'] : null;
  const price = pi && isObj(pi.price) ? pi.price : null;
  const text = price ? priceText(price) : null;
  if (!price || !text) return [];
  const label = `${paid.method} ${reqPath}`;
  const asked = paid.usdcAmounts.map((x) => usdcText(x));
  const bad = paid.usdcAmounts.filter((x) => {
    const n = BigInt(x);
    if (price.mode === 'fixed') return usdMicros(String(price.amount)) !== n;
    const lo = usdMicros(String(price.min)), hi = usdMicros(String(price.max));
    return lo === null || hi === null || n < lo || n > hi;
  });
  if (bad.length) return [f('note', 'payment_info_price_mismatch', `${label}: openapi.json lists ${text} but the 402 asks ${[...new Set(bad.map((x) => usdcText(x)))].join(', ')}. Buyers budget from the listed price and pay the 402 amount; make them agree.`)];
  return [f('ok', 'payment_info_price_match', `${label}: the 402 amount (${[...new Set(asked)].join(', ')}) matches the listed ${text}.`)];
}

/** Findings for the two discovery documents of the paid URL's origin. Pure. With `paid`, also compares the listed price with the 402 amount */
export function inspectDiscovery(d: DiscoveryAnswers, requestUrl: string, paid?: PaidAnswer): Finding[] {
  const req = new URL(requestUrl);
  const out: Finding[] = [];
  const oa = readDoc(d.openapi, '/openapi.json', 'openapi', out);
  if (oa) out.push(...inspectOpenapi(oa, req.pathname));
  if (oa && paid) out.push(...comparePrice(oa, req.pathname, paid));
  const wk = readDoc(d.wellKnown, '/.well-known/x402', 'well_known', out);
  if (wk) out.push(...inspectWellKnown(wk, req));
  if (!oa && !wk) out.push(f('note', 'discovery_docs_missing', 'Neither /openapi.json nor /.well-known/x402 could be read. Discovery tools such as x402scan can still register this one URL from its 402 (with an input schema in extensions.bazaar).'));
  return out;
}

/** GET /openapi.json and /.well-known/x402 on the paid URL's origin (redirects not followed, no payment header), then inspectDiscovery */
export async function checkDiscoveryUrl(url: string, o: { timeoutMs?: number; paid?: PaidAnswer } = {}, fetchImpl: typeof fetch = fetch): Promise<Finding[]> {
  let u: URL;
  try { u = new URL(url); } catch { return [f('fix', 'url', 'Not a valid URL.')]; }
  if (u.protocol !== 'https:' && !isLocal(u.hostname)) return [f('fix', 'url_http', 'Use the public https URL.')];
  const get = async (path: string): Promise<DocAnswer | null> => {
    try {
      const res = await fetchImpl(new URL(path, u.origin).toString(), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) });
      return { status: res.status, body: await readTextCapped(res, 5_000_000), location: res.headers.get('location') };
    } catch { return null; }
  };
  const [openapi, wellKnown] = [await get('/openapi.json'), await get('/.well-known/x402')];
  return inspectDiscovery({ openapi, wellKnown }, url, o.paid);
}

export interface CheckArgs { url: string; method: 'GET' | 'POST'; body?: string; json: boolean; discovery?: true }

/** `check --help` / `check -h` (not when it is the --post body): print the help and exit 0, nothing is sent. Pure (tested) */
export function wantsCheckHelp(args: string[]): boolean {
  return args.some((a, k) => (a === '--help' || a === '-h') && args[k - 1] !== '--post');
}

/** Parse the `check` arguments. A usage error comes back as { error } and no request is sent (exit 2) */
export function parseCheckArgs(args: string[]): CheckArgs | { error: string } {
  const i = args.indexOf('--post');
  if (i >= 0 && args[i + 1] === undefined) return { error: '--post needs a JSON body.' };
  const unknown = args.filter((a, k) => a.startsWith('--') && a !== '--post' && a !== '--json' && a !== '--discovery' && !(i >= 0 && k === i + 1));
  if (unknown.length) return { error: `Unknown option ${unknown[0]}. Options: --post '<json body>', --json, --discovery.` };
  const rest = args.filter((a, k) => !a.startsWith('--') && !(i >= 0 && k === i + 1));
  if (!rest.length) return { error: 'Give the paid URL to check.' };
  if (rest.length > 1) return { error: 'Give one URL per check.' };
  let body: string | undefined;
  if (i >= 0) {
    body = args[i + 1]!;
    let v: unknown;
    try { v = JSON.parse(body); } catch { v = undefined; }
    if (v === null || typeof v !== 'object') return { error: `--post body is not a JSON object or array. Quote it for the shell, for example --post '{"wallet":"..."}'.` };
  }
  return { url: rest[0]!, method: i >= 0 ? 'POST' : 'GET', body, json: args.includes('--json'), ...(args.includes('--discovery') ? { discovery: true as const } : {}) };
}

export const CHECK_HELP = `bondprobe-pay-server check <url> [--post '<json body>'] [--json] [--discovery]
  Sends one request to your paid URL (GET, or POST with --post) without any payment header,
  and reads the 402 answer the way an x402 buyer's agent will. Nothing is signed or paid; no key is read.
  --json prints the findings as JSON (for scripts and CI) instead of text.
  --post takes a JSON object or array (the input buyers will send); anything else is a usage error and nothing is sent.
  --discovery also reads /openapi.json and /.well-known/x402 on the same origin (GET, no payment header)
    the way discovery tools such as x402scan do: x-payment-info on paid operations, a 402 response, version 1 and full resource URLs,
    and whether the listed price matches the USDC amount the 402 asks for (a note when they differ).
    When the 402's extensions.bazaar info.input is a GET with query parameters, that GET is sent once too (a note when it is not a 402).
  If the request itself fails, --json prints {"error": ..., "fixes": null}.
  Exit code 0 = nothing to fix, 1 = something to fix or the request failed, 2 = usage error.`;
