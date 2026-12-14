// check402 command-line wording. The check itself is pay-server's check402.ts (same rules, same output).
import { CHECK_HELP } from '../../pay-server/src/check402.js';

export const HELP = CHECK_HELP.replace(/bondprobe-pay-server check/g, 'check402');

/** `check402 <url> ...` and `check402 check <url> ...` both work (the second matches `bondprobe-pay-server check`). */
export function argsOf(argv: string[]): string[] {
  return argv[0] === 'check' ? argv.slice(1) : argv;
}

/** `check402 help` prints the help (exit 0) instead of treating "help" as a URL; --help and -h work as in pay-server. */
export function isHelpWord(args: string[]): boolean {
  return args.length === 1 && args[0] === 'help';
}
