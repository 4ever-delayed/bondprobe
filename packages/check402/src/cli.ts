#!/usr/bin/env node
// check402: read a URL's 402 Payment Required answer the way an x402 buyer's agent does. One request, no payment header, nothing signed or paid, no key read.
// Same rules and output as `bondprobe-pay-server check` (the code is pay-server's check402.ts, bundled into one file by scripts/build-check402.ts), without pay-server's Solana/Base dependencies.
import { check402UrlWithPrices, checkDiscoveryUrl, errorJson, findingsJson, formatFindings, parseCheckArgs, requestFailedMessage, wantsCheckHelp } from '../../pay-server/src/check402.js';

import { argsOf, HELP, isHelpWord } from './args.js';

async function main(argv: string[]): Promise<number> {
  const args = argsOf(argv);
  if (args.length === 0) { console.log(HELP); return 2; }
  if (wantsCheckHelp(args) || isHelpWord(args)) { console.log(HELP); return 0; }
  const a = parseCheckArgs(args);
  if ('error' in a) { console.error(a.error); console.log(HELP); return 2; }
  try {
    const r = await check402UrlWithPrices(a.url, a.method === 'POST' ? { method: 'POST', body: a.body } : a.discovery ? { bazaarInput: true } : {});
    const list = r.findings;
    if (a.discovery) list.push(...(await checkDiscoveryUrl(a.url, { paid: { method: a.method, usdcAmounts: r.usdcAmounts } })));
    console.log(a.json ? findingsJson(a.url, list) : formatFindings(list, a.discovery ? { method: a.method, url: a.url, discovery: true } : { method: a.method, url: a.url }));
    return list.some((x) => x.level === 'fix') ? 1 : 0;
  } catch (e) {
    const m = requestFailedMessage(e);
    if (a.json) console.log(errorJson(a.url, m)); else console.error(m);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
