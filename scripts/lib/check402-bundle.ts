// Build @bondprobe/check402 into an npm folder: pay-server's `check` command as ONE file with NO runtime dependencies,
// so `npx -y @bondprobe/check402 <url>` does not install pay-server's Solana/Base libraries (first run ~130 s on a home PC, 12-10).
// Used by scripts/prepare-npm.ts (release workflow) and scripts/build-check402.ts. Does not publish.
import { builtinModules } from 'node:module';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { packageRootsFromInputs, readBundledPackage, renderNotices } from './third-party-notices.js';

/** Code the bundle must never contain (wallets, signing, chain clients) */
export const CHECK402_FORBIDDEN = ['@solana/', 'viem', '@x402/evm', '@x402/svm', 'bond-client'] as const;

export async function buildCheck402(outDir: string, src = 'packages/check402'): Promise<{ out: string; bytes: number; thirdParty: number }> {
  const out = resolve(outDir);
  const own = JSON.parse(readFileSync(`${src}/package.json`, 'utf8')) as { name: string; version: string; description: string; license: string };
  if (existsSync(out)) rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'dist'), { recursive: true });
  const res = await build({
    entryPoints: [`${src}/src/cli.ts`], absWorkingDir: resolve('.'),
    bundle: true, format: 'esm', platform: 'node', target: 'node20', outfile: join(out, 'dist', 'cli.js'),
    metafile: true, logLevel: 'error', legalComments: 'eof',
  });
  // the single output may import node builtins only (anything else would need a dependency)
  const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
  for (const o of Object.values(res.metafile.outputs)) {
    for (const i of o.imports) if (!builtins.has(i.path)) throw new Error(`check402 bundle imports ${i.path}, which is not a node builtin`);
  }
  const inputs = Object.keys(res.metafile.inputs);
  for (const forbidden of CHECK402_FORBIDDEN) {
    if (inputs.some((p) => p.includes(forbidden))) throw new Error(`check402 bundle pulled in ${forbidden}`);
  }
  const roots = packageRootsFromInputs(inputs);
  writeFileSync(join(out, 'THIRD_PARTY_NOTICES'), renderNotices(own.name, own.version, roots.map((r) => readBundledPackage(resolve(r)))));
  cpSync(`${src}/README.md`, join(out, 'README.md'));
  cpSync(existsSync('docs/legal/LICENSE-Apache-2.0.txt') ? 'docs/legal/LICENSE-Apache-2.0.txt' : 'LICENSE', join(out, 'LICENSE'));
  cpSync(existsSync('docs/legal/NOTICE') ? 'docs/legal/NOTICE' : 'NOTICE', join(out, 'NOTICE'));
  const pkg = {
    name: own.name, version: own.version, description: own.description, license: own.license,
    author: 'BondProbe', type: 'module', engines: { node: '>=20' },
    bin: { check402: 'dist/cli.js' },
    files: ['dist', 'README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES'],
    keywords: ['x402', '402', 'payment-required', 'check', 'cli'],
    repository: { type: 'git', url: 'git+https://github.com/bondprobe/bondprobe.git', directory: 'packages/check402' },
    homepage: 'https://github.com/bondprobe/bondprobe/tree/main/packages/check402#readme',
    bugs: { url: 'https://github.com/bondprobe/bondprobe/issues' },
    publishConfig: { access: 'public' },
  };
  writeFileSync(join(out, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  return { out, bytes: readFileSync(join(out, 'dist', 'cli.js')).length, thirdParty: roots.length };
}
