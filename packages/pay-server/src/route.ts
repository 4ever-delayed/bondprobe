// @bondprobe/pay-server/route — sell one piece of work per request over x402, with checks around the payment gate.
// Order: check the input (400, no payment asked) → 402 → verify → your work → settle. If the work fails, nothing is settled.
// Use it beside a Bond seller (/quote, /open, /deliver) to sell the same work per request, or on its own. USDC only.
// Networks: Solana (payTo), Base (base.payTo), or both. With both, the 402 lists the Solana option first, then Base;
// a payment is sent to the gate of the network it chose. Each network keeps its own checks; nothing is shared but the ledger.
import { createPaymentGate, KNOWN_FACILITATORS, SOLANA_MAINNET, USDC_MAINNET, type FacilitatorSpec, type GateConfig, type PaymentGate } from './gate.js';
import { ledgerClaim, type LedgerEntry, type X402Ledger } from './x402.js';
import { rpcChain, type ChainReader } from './chain.js';
import type { DiscoveryConfig } from './discovery.js';
import type { BondExtensionConfig } from './bond-ext.js';
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentRequiredHeader } from '@x402/core/http';
import { BASE_MAINNET, BASE_SEPOLIA, BASE_USDC, createEvmPaymentGate, type BaseNetwork, type EvmChainReader, type EvmFacilitatorSpec, type EvmPaymentGate, type EvmGateConfig } from './evm.js';
import { readBodyCapped } from './body.js';

/** Throw from `run` when a request cannot be done (answered 422; the payment is not settled). */
export class RequestRefused extends Error {
  constructor(message: string) { super(message); this.name = 'RequestRefused'; }
}

/** What you sell at one path. */
export interface PaidRoute {
  /** Path, e.g. /x402/receipts */
  path: string;
  /** Price per request in USD (paid in USDC) */
  priceUsd: number;
  /** Shown in the 402 response */
  description: string;
  /** Input from a GET query string, or null when the query carries no input. Omit to accept POST bodies only. */
  fromQuery?(params: URLSearchParams): string | null;
  /** Refuse malformed input before a payment is asked for: a message, or null when the input is fine */
  check(input: string): string | null;
  /** The work. Throw RequestRefused when it cannot be done; any other error is answered 502. Neither is settled. */
  run(input: string): Promise<unknown>;
  /** Optional x402 Bazaar discovery metadata (see @bondprobe/pay-server/discovery). Unset = 402 unchanged */
  discovery?: DiscoveryConfig;
  /** Optional `extensions.bond` in the 402 (see @bondprobe/pay-server/bond-ext). Unset = 402 unchanged */
  bond?: BondExtensionConfig;
  /** Optional OpenAPI document, for serving at GET /openapi.json (origin = your public origin) */
  openapi?(origin: string): unknown;
  /**
   * Optional: add a plain-language `message` to the body of the unpaid 402 (price, USDC, networks), for clients that
   * cannot pay and only show the error text. Off when unset: the 402 stays byte-for-byte the same.
   * The PAYMENT-REQUIRED header, the price and every payment check are never changed.
   */
  plainPriceMessage?: boolean;
}

/** Key-value storage for the payment ledger (a Durable Object, a database row store, or a Map in tests). */
export interface LedgerStorage {
  get(key: string): Promise<LedgerEntry | undefined>;
  put(key: string, e: LedgerEntry): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Strongly recommended: read, apply ledgerClaim(entry, nowMs), write and return its result in ONE atomic step
   * (for example a single Durable Object method). Without it two requests carrying the same payment can both pass
   * the check between the read and the write.
   */
  claim?(key: string, nowMs: number): Promise<ReturnType<typeof ledgerClaim>['result']>;
}

/**
 * X402Ledger over a key-value storage, so a payment cannot be used twice across instances.
 * Use one storage with consistent reads (for example a single Durable Object). The default in-memory ledger only protects one process.
 */
export function storageLedger(s: LedgerStorage): X402Ledger {
  const k = (key: string) => `x402:${key}`;
  return {
    async claim(key, now) {
      if (s.claim) return s.claim(k(key), now);
      const r = ledgerClaim(await s.get(k(key)), now); await s.put(k(key), r.next); return r.result;
    },
    async markSettleUnknown(key, now, tx) { await s.put(k(key), { state: 'settle_unknown', at: now, ...(tx ? { tx } : {}) }); },
    async fulfill(key, now) { await s.put(k(key), { state: 'fulfilled', at: now }); },
    async release(key) { const e = await s.get(k(key)); if (e?.state === 'in_progress') await s.delete(k(key)); },
  };
}

export interface PaidRouteOptions {
  /** Your Solana receiving address (public key). No key is ever needed. It must already have a USDC token account. Omit to sell on Base only. */
  payTo?: string;
  /** Also (or only) accept USDC on Base. Off when unset: the 402 and every Solana check stay the same */
  base?: {
    /** Your receiving 0x address. No key is ever needed */
    payTo: string;
    /** Default Base mainnet (eip155:8453). eip155:84532 = Base Sepolia (testnet) */
    network?: BaseNetwork;
    /** Required for Base mainnet. Base Sepolia defaults to the x402.org testnet facilitator */
    facilitators?: EvmFacilitatorSpec[];
    /** Base JSON-RPC for the on-chain recheck (read only). Or pass chain */
    rpcUrl?: string;
    chain?: EvmChainReader;
    /** Optional: record what each Base settlement reported for discovery (see EvmGateConfig.onSettled) */
    onSettled?: EvmGateConfig['onSettled'];
  };
  /** Solana mainnet RPC (on-chain checks after settlement). Or pass `chain`. */
  rpcUrl?: string;
  chain?: ChainReader;
  /** Use storageLedger() over shared storage in production */
  ledger?: X402Ledger;
  /** Default: PayAI, then Dexter */
  facilitators?: FacilitatorSpec[];
  serviceName?: string;
  /** Other gate settings (for example handlerTimeoutMs, or a clock in tests) */
  gate?: Partial<GateConfig>;
}

const MAX_BODY = 100_000;
const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/**
 * Fetch-style handler for one paid route: returns a Response for `route.path`, or null for other paths.
 * Options are read on the first request (pass a function so per-request resources are created lazily).
 */
export function paidRouteHandler(route: PaidRoute, options: () => PaidRouteOptions) {
  let gates: { sol: PaymentGate | null; evm: EvmPaymentGate | null } | null = null;
  const gatesFor = () => {
    if (gates) return gates;
    const o = options();
    if (!o.payTo && !o.base) throw new Error('paidRouteHandler: pass payTo (Solana), base (Base), or both');
    if (o.payTo && !o.chain && !o.rpcUrl) throw new Error('paidRouteHandler: pass rpcUrl or chain');
    const sol = !o.payTo ? null : createPaymentGate({
      network: SOLANA_MAINNET, payTo: o.payTo, priceUsd: route.priceUsd, usdc: USDC_MAINNET,
      facilitators: o.facilitators ?? [KNOWN_FACILITATORS.payai, KNOWN_FACILITATORS.dexter],
      chain: o.chain ?? rpcChain(o.rpcUrl!), ledger: o.ledger,
      resource: { description: route.description, mimeType: 'application/json', ...(o.serviceName ? { serviceName: o.serviceName } : {}) },
      ...(route.discovery ? { discovery: route.discovery } : {}),
      ...(route.bond ? { bond: route.bond } : {}),
      ...o.gate,
    });
    const evm = !o.base ? null : createEvmPaymentGate({
      network: o.base.network ?? BASE_MAINNET, payTo: o.base.payTo, priceUsd: route.priceUsd,
      facilitators: o.base.facilitators, rpcUrl: o.base.rpcUrl, chain: o.base.chain, ledger: o.ledger,
      resource: { description: route.description, mimeType: 'application/json', ...(o.serviceName ? { serviceName: o.serviceName } : {}) },
      ...(route.discovery ? { discovery: route.discovery } : {}),
      ...(route.bond ? { bond: route.bond } : {}),
      ...(o.gate?.handlerTimeoutMs !== undefined ? { handlerTimeoutMs: o.gate.handlerTimeoutMs } : {}),
      ...(o.gate?.supportedTimeoutMs !== undefined ? { supportedTimeoutMs: o.gate.supportedTimeoutMs } : {}),
      ...(o.gate?.confirmDelaysMs !== undefined ? { confirmDelaysMs: o.gate.confirmDelaysMs } : {}),
      ...(o.gate?.now ? { now: o.gate.now } : {}),
      ...(o.base.onSettled ? { onSettled: o.base.onSettled } : {}),
    });
    gates = { sol, evm };
    return gates;
  };
  return async (req: Request): Promise<Response | null> => {
    const url = new URL(req.url);
    if (url.pathname !== route.path) return null;
    let input: string | null;
    let body: string | undefined;
    if (req.method === 'GET') input = route.fromQuery ? route.fromQuery(url.searchParams) : null;
    else if (req.method === 'POST') {
      try { body = await readBodyCapped(req, MAX_BODY * 4); } catch { return json(413, { error: 'too_large' }); }
      if (body.length > MAX_BODY) return json(413, { error: 'too_large' });
      input = body.trim() ? body : null;
    } else return json(405, { error: 'method_not_allowed', allow: route.fromQuery ? 'GET, POST' : 'POST' });
    // No input and no payment: answer with the 402, so clients and directories can read the price. The work never runs without input.
    if (input !== null) {
      const problem = route.check(input);
      if (problem) return json(400, { error: 'bad_request', message: problem, note: 'No payment was requested.' });
    } else if (req.headers.get('payment-signature')) {
      return json(400, { error: 'bad_request', message: 'No input. Nothing was charged.' });
    }
    // The body was read above: pass the same method and body on, so a signed receipt binds what the buyer actually sent.
    const forward = () => new Request(req.url, { method: req.method, headers: req.headers, ...(body !== undefined ? { body } : {}) });
    const work = async () => {
      try {
        return Response.json(await route.run(input!));
      } catch (e) {
        if (e instanceof RequestRefused) return json(422, { error: 'cannot_be_done', message: e.message });
        throw e; // the gate answers 502 and does not settle
      }
    };
    const g = gatesFor();
    const sig = req.headers.get('payment-signature');
    const unpaid = (r: Response) => (!sig && route.plainPriceMessage ? withPlainPriceMessage(r, route.priceUsd) : r);
    if (!g.evm) return unpaid(await g.sol!.withPayment(work)(forward()));
    if (!g.sol) return unpaid(await g.evm.withPayment(work)(forward()));
    // A payment goes only to the gate of the network it chose (eip155:* → Base, anything else → Solana)
    if (sig) return (chosenNetwork(sig)?.startsWith('eip155:') ? g.evm.withPayment(work) : g.sol.withPayment(work))(forward());
    // No payment: both gates answer 402 without running the work; list both
    const [a, b] = await Promise.all([g.sol.withPayment(work)(forward()), g.evm.withPayment(work)(forward())]);
    return unpaid(await merge402(a, b));
  };
}

const USDC_ADDRESSES = new Set([USDC_MAINNET.mint, ...Object.values(BASE_USDC).map((u) => u.address.toLowerCase())]);

function networkName(n: string): string {
  if (n === BASE_MAINNET) return 'Base';
  if (n === BASE_SEPOLIA) return 'Base Sepolia (testnet)';
  if (n === SOLANA_MAINNET) return 'Solana';
  if (n.startsWith('solana:')) return `Solana (${n})`;
  return n;
}

/** The sentence `plainPriceMessage` adds: price in USD, paid in USDC, and the networks listed in `accepts` (in their order) */
export function plainPriceText(priceUsd: number, accepts: { network?: unknown; asset?: unknown }[]): string {
  const nets = [...new Set(accepts.map((a) => (typeof a.network === 'string' ? networkName(a.network) : '')).filter(Boolean))];
  const other = accepts.some((a) => typeof a.asset === 'string' && !USDC_ADDRESSES.has(a.asset) && !USDC_ADDRESSES.has(a.asset.toLowerCase()));
  const where = nets.length ? ` on ${nets.length > 1 ? `${nets.slice(0, -1).join(', ')} or ${nets[nets.length - 1]}` : nets[0]}` : '';
  return `Payment required: ${Number(priceUsd.toFixed(6))} USD per request, paid in USDC${where}${other ? ' (other assets are listed in accepts)' : ''}. ` +
    'This endpoint uses x402 (HTTP 402); an x402-capable client or wallet can pay it. Nothing was charged.';
}

/** Adds `message` (plainPriceText) to an unpaid 402 body that has none. Any other response is returned unchanged; headers are kept */
export async function withPlainPriceMessage(r: Response, priceUsd: number): Promise<Response> {
  if (r.status !== 402 || !r.headers.get('payment-required')) return r;
  const body = await r.clone().json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body) || 'message' in body || !Array.isArray(body.accepts)) return r;
  const h = new Headers(r.headers);
  h.delete('content-length');
  return new Response(JSON.stringify({ ...body, message: plainPriceText(priceUsd, body.accepts as { network?: unknown; asset?: unknown }[]) }, null, 2), { status: 402, headers: h });
}

/** Network a PAYMENT-SIGNATURE chose (accepted.network), or null when it cannot be read */
function chosenNetwork(header: string): string | null {
  try { const n = decodePaymentSignatureHeader(header).accepted?.network; return typeof n === 'string' ? n : null; } catch { return null; }
}

/** One 402 listing the options of both (first's first). If only one is a 402, that one; if neither, the first response */
export async function merge402(a: Response, b: Response): Promise<Response> {
  if (a.status !== 402 || !a.headers.get('payment-required')) return b.status === 402 ? b : a;
  if (b.status !== 402 || !b.headers.get('payment-required')) return a;
  const pa = decodePaymentRequiredHeader(a.headers.get('payment-required')!);
  const pb = decodePaymentRequiredHeader(b.headers.get('payment-required')!);
  const pr = { ...pa, accepts: [...pa.accepts, ...pb.accepts] };
  const body = { ...(await a.json().catch(() => ({}))) as Record<string, unknown>, accepts: pr.accepts };
  const h = new Headers(a.headers);
  h.set('payment-required', encodePaymentRequiredHeader(pr));
  return new Response(JSON.stringify(body, null, 2), { status: 402, headers: h });
}
