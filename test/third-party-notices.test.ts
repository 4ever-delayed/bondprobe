// pay-mcp's npm build bundles its dependencies (queue 315, approval 105): the licence notice file must list every bundled
// package with its licence text, and the build must refuse licences outside the permissive list.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { licenseAllowed, packageRootsFromInputs, readBundledPackage, renderNotices, type BundledPackage } from '../scripts/lib/third-party-notices.js';

const dir = mkdtempSync(join(tmpdir(), 'tpn-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const pkg = (o: Partial<BundledPackage>): BundledPackage => ({ name: 'a', version: '1.0.0', license: 'MIT', repository: null, licenseText: 'MIT text', ...o });

describe('third-party notices', () => {
  it('finds package roots from esbuild input paths (scoped, nested, Windows separators), skipping our own files', () => {
    expect(packageRootsFromInputs([
      'out/npm/pay-mcp/dist-tsc/server.js',
      'node_modules/zod/v3/types.js',
      'node_modules/zod/index.js',
      'node_modules\\@solana\\kit\\dist\\index.node.mjs',
      'node_modules/@x402/core/node_modules/zod/lib/a.js',
    ])).toEqual(['node_modules/@solana/kit', 'node_modules/@x402/core/node_modules/zod', 'node_modules/zod']);
  });

  it('allows permissive licences and SPDX OR/AND of them, refuses the rest', () => {
    for (const ok of ['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', '(MIT OR Apache-2.0)', 'MIT AND ISC']) expect(licenseAllowed(ok), ok).toBe(true);
    for (const no of ['', 'GPL-3.0', 'LGPL-2.1', 'MIT OR GPL-2.0', 'UNLICENSED', 'SEE LICENSE IN x']) expect(licenseAllowed(no), no).toBe(false);
  });

  it('reads name, version, licence, repository and the licence file', () => {
    const d = join(dir, 'p1'); mkdirSync(d);
    writeFileSync(join(d, 'package.json'), JSON.stringify({ name: '@x/p', version: '2.0.1', license: 'ISC', repository: { url: 'git+https://github.com/x/p.git' } }));
    writeFileSync(join(d, 'LICENSE.md'), 'ISC licence\r\nline 2\r\n');
    expect(readBundledPackage(d)).toEqual({ name: '@x/p', version: '2.0.1', license: 'ISC', repository: 'git+https://github.com/x/p.git', licenseText: 'ISC licence\nline 2' });
    const d2 = join(dir, 'p2'); mkdirSync(d2);
    writeFileSync(join(d2, 'package.json'), JSON.stringify({ name: 'q', version: '1.0.0', license: 'Apache-2.0' }));
    expect(readBundledPackage(d2).licenseText).toBeNull();
  });

  it('renders one block per package version, sorted, with the text; Apache-2.0 without a file points to LICENSE', () => {
    const t = renderNotices('@bondprobe/pay-mcp', '0.17.0', [
      pkg({ name: 'zod', version: '3.0.0' }), pkg({ name: '@solana-program/token', version: '0.16.1', license: 'Apache-2.0', licenseText: null }), pkg({ name: 'zod', version: '3.0.0' }),
    ]);
    expect(t).toContain('Third-party software notices for @bondprobe/pay-mcp 0.17.0');
    expect(t).toContain('code from the 2 open-source packages below');
    expect(t.indexOf('@solana-program/token 0.16.1')).toBeLessThan(t.indexOf('zod 3.0.0'));
    expect(t.match(/^zod 3\.0\.0$/gm)).toHaveLength(1);
    expect(t).toContain('No licence file in the package. Licence: Apache-2.0 (full text: LICENSE in this package).');
    expect(t).toContain('MIT text');
  });

  it('refuses a non-permissive licence, a missing licence, and a non-Apache licence with no file', () => {
    expect(() => renderNotices('x', '1', [pkg({ license: 'GPL-3.0' })])).toThrow(/not on the permissive list/);
    expect(() => renderNotices('x', '1', [pkg({ license: '' })])).toThrow(/no licence in package.json/);
    expect(() => renderNotices('x', '1', [pkg({ licenseText: null })])).toThrow(/without a licence file/);
  });

  it('prepare-npm bundles pay-mcp, keeps viem and @x402/evm external, ships the notice file and drops dependencies', () => {
    const prep = readFileSync('scripts/prepare-npm.ts', 'utf8');
    expect(prep).toContain('await bundlePayMcp();');
    expect(prep).toMatch(/const EXTERNAL_OK = new Set<string>\(\[\.\.\.EVM_ADDON_DEPS,/);
    expect(prep).toContain("legalComments: 'eof'");
    expect(prep).toContain("pkg.files = [...pkg.files, 'THIRD_PARTY_NOTICES'];");
    expect(prep).toContain('delete pkg.dependencies;');
    expect(prep).toContain('statically reaches');
  });
});
