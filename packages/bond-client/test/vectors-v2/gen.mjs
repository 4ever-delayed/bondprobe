// Regenerates the Bond v2 core test vectors and the file that binds them to their sources.
// Run from the repository root: node packages/bond-client/test/vectors-v2/gen.mjs (needs cargo; CI only checks hashes).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const file = (p) => sha(readFileSync(here(p)));

execFileSync('cargo', ['build', '--release', '--locked', '-q'], { cwd: here('.'), stdio: 'inherit' });
const json = execFileSync(here('./target/release/bond-v2-vectors'), { maxBuffer: 1 << 30 });
JSON.parse(json.toString('utf8')); // must parse
const gz = gzipSync(json, { level: 9 });
writeFileSync(here('./vectors.json.gz'), gz);

const meta = {
  core: {
    'programs-v2/agent402-bond-v2-core/src/lib.rs': file('../../../../programs-v2/agent402-bond-v2-core/src/lib.rs'),
    'programs-v2/agent402-bond-v2-core/src/caps.rs': file('../../../../programs-v2/agent402-bond-v2-core/src/caps.rs'),
    'programs-v2/agent402-bond-v2-core/Cargo.toml': file('../../../../programs-v2/agent402-bond-v2-core/Cargo.toml'),
  },
  generator: {
    'src/main.rs': file('./src/main.rs'),
    'Cargo.toml': file('./Cargo.toml'),
    'Cargo.lock': file('./Cargo.lock'),
    'gen.mjs': file('./gen.mjs'),
  },
  vectors: { 'vectors.json': sha(json), 'vectors.json.gz': sha(gz) },
};
writeFileSync(here('./vectors.meta.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(`vectors: ${json.length} bytes (${gz.length} gzipped)`);
