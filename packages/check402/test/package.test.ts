// @bondprobe/check402: pay-server's `check` as one file with no dependencies (first-run npx install of pay-server took ~130 s, 12-10 raw-01).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CHECK_HELP } from '../../pay-server/src/check402.js';
import { argsOf, HELP, isHelpWord } from '../src/args.js';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

describe('check402 package', () => {
  it('has no runtime dependencies', () => {
    const pkg = JSON.parse(read('../package.json')) as { dependencies?: Record<string, string>; name: string };
    expect(pkg.name).toBe('@bondprobe/check402');
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);
  });
  it('cli imports only pay-server check402.ts and its own args (no wallet, signing or chain code)', () => {
    for (const f of ['cli.ts', 'args.ts']) {
      const imports = [...read(`../src/${f}`).matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      for (const i of imports) expect(['../../pay-server/src/check402.js', './args.js']).toContain(i);
    }
  });
  it('pay-server check402.ts depends on @x402/core only (keeps the bundle small)', () => {
    const imports = [...read('../../pay-server/src/check402.ts').matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
    expect(imports.filter((i) => !i.startsWith('node:'))).toEqual(['@x402/core/http']);
  });
  it('help names the check402 command and keeps every option', () => {
    expect(HELP).not.toContain('bondprobe-pay-server');
    expect(HELP.startsWith('check402 <url>')).toBe(true);
    for (const o of ['--post', '--json', '--discovery', 'Exit code 0']) expect(HELP).toContain(o);
    expect(HELP.length).toBe(CHECK_HELP.length - 'bondprobe-pay-server check'.length + 'check402'.length);
  });
  it('accepts `check402 check <url>` like pay-server', () => {
    expect(argsOf(['check', 'https://a.example/x'])).toEqual(['https://a.example/x']);
    expect(argsOf(['https://a.example/x', '--json'])).toEqual(['https://a.example/x', '--json']);
  });
  it('`check402 help` is the help, not a URL (no request is sent)', () => {
    expect(isHelpWord(argsOf(['help']))).toBe(true);
    expect(isHelpWord(argsOf(['check', 'help']))).toBe(true);
    expect(isHelpWord(['https://a.example/help'])).toBe(false);
    expect(isHelpWord(['help', '--json'])).toBe(false);
  });
});
