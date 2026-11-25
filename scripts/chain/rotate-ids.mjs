#!/usr/bin/env node
// Rotates the 7 Onair program ids to the ids in a target map (default devnet/pubkeys.json).
//
// Current ids are read from each programs/<p>/src/lib.rs declare_id! and from Anchor.toml
// ([programs.localnet] and [programs.devnet]). Every occurrence of an old id is replaced with the
// new one in all git-tracked text files (programs, Anchor.toml, idls, SDK incl. generated code and
// synced codecs, services, apps, src, scripts, tests, docs). Excluded: devnet/, binaries, *.enc,
// *.so, lockfiles. Partner program ids are never touched: only ids that belong to an Onair
// program are replaced, as whole base58 tokens.
//
// Usage:
//   node scripts/chain/rotate-ids.mjs            apply the rotation
//   node scripts/chain/rotate-ids.mjs --check    list what would change, exit 1 if anything is left
//   node scripts/chain/rotate-ids.mjs --map path/to/pubkeys.json
//   node scripts/chain/rotate-ids.mjs --golden  also refresh the golden vectors the Rust suites derive from program
//                                               ids (dbc_golden.json; damm_migrated.json is a random-mint sample that does not depend on the ids); needs rebuilt programs
//                                               in target/deploy and honours CARGO_TARGET_DIR
// Idempotent: once rotated, a second run changes nothing and --check exits 0.
//
// After applying: rebuild the programs (declare_id! is compiled in, and the LiteSVM tests load the
// .so at the declared id), then run scripts/chain/check-ids.sh and node scripts/sync-chain-codec.mjs --check.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROGRAMS = ['onair_core', 'onair_proof', 'quorum_vaults', 'onair_markets', 'onair_calls', 'onair_perps', 'onair_coins'];
const B58 = '1-9A-HJ-NP-Za-km-z';
const B58_RE = new RegExp(`^[${B58}]{32,44}$`);

const args = process.argv.slice(2);
const check = args.includes('--check');
const golden = args.includes('--golden');
const regenFailed = [];
const mapIdx = args.indexOf('--map');
const mapPath = resolve(ROOT, mapIdx >= 0 ? args[mapIdx + 1] : 'devnet/pubkeys.json');

const target = JSON.parse(readFileSync(mapPath, 'utf8'));
for (const p of PROGRAMS) {
  if (!B58_RE.test(target[p] ?? '')) throw new Error(`${mapPath} has no valid id for ${p}`);
}
if (new Set(PROGRAMS.map((p) => target[p])).size !== PROGRAMS.length) throw new Error('target ids are not unique');

// old id -> new id, for every program, from declare_id! and both Anchor.toml sections.
const toml = readFileSync(join(ROOT, 'Anchor.toml'), 'utf8');
const rotation = new Map();
const remember = (program, old) => {
  if (old && old !== target[program]) {
    const prev = rotation.get(old);
    if (prev && prev !== target[program]) throw new Error(`old id ${old} maps to two programs`);
    rotation.set(old, target[program]);
  }
};
for (const p of PROGRAMS) {
  const lib = readFileSync(join(ROOT, 'programs', p, 'src', 'lib.rs'), 'utf8');
  const m = lib.match(/declare_id!\("([^"]+)"\)/);
  if (!m) throw new Error(`no declare_id! in programs/${p}/src/lib.rs`);
  remember(p, m[1]);
  for (const section of ['localnet', 'devnet']) {
    const sec = toml.match(new RegExp(`^\\[programs\\.${section}\\]\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm'));
    const line = sec?.[1].match(new RegExp(`^${p}\\s*=\\s*"([^"]+)"`, 'm'));
    if (line) remember(p, line[1]);
  }
}

const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 1 << 28 })
  .toString('utf8').split('\0').filter(Boolean);
const SKIP = [/^devnet\//, /\.(enc|so|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|mp4|webm|mp3|wav|zip|gz|tgz|tar|wasm|pdf|bin)$/i,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|bun\.lockb?)$/];

// Ids also appear as 32-number byte arrays (Anchor IDL pda.program const seeds, in idls/*.json and the
// generated services/*/src/chain/idls.ts). Single-line or pretty-printed: numbers are swapped one by one.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const toBytes = (id) => {
  let n = 0n;
  for (const c of id) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  return [...Buffer.from(n.toString(16).padStart(64, '0'), 'hex')];
};
const toHex = (id) => Buffer.from(toBytes(id)).toString('hex');
const arrayRe = new Map(); // old bytes (joined) -> { re, next bytes }
for (const [o, n] of rotation) {
  const ob = toBytes(o);
  arrayRe.set(o, { re: new RegExp(`\\[\\s*${ob.join('\\s*,\\s*')}\\s*\\]`, 'g'), next: toBytes(n) });
}
const swapArray = (text, counter) => {
  for (const { re, next } of arrayRe.values()) {
    text = text.replace(re, (m) => { counter.n++; let i = 0; return m.replace(/\d+/g, () => String(next[i++])); });
  }
  return text;
};

const report = [];
let occurrences = 0;
if (rotation.size > 0) {
  const re = new RegExp(`(?<![${B58}])(${[...rotation.keys()].join('|')})(?![${B58}])`, 'g');
  for (const f of files) {
    if (SKIP.some((s) => s.test(f))) continue;
    let buf;
    try { buf = readFileSync(join(ROOT, f)); } catch { continue; }
    if (buf.includes(0)) continue; // binary
    const text = buf.toString('utf8');
    const counter = { n: 0 };
    const out = swapArray(text.replace(re, (id) => { counter.n++; return rotation.get(id); }), counter);
    const n = counter.n;
    if (n === 0) continue;
    report.push({ file: f, n });
    occurrences += n;
    if (!check) writeFileSync(join(ROOT, f), out);
  }
}

// Ids also appear as raw bytes (hex) inside signed fixtures, which a text replace cannot fix:
// tests/litesvm/fixtures/bridge_vectors.json holds ed25519-signed settle messages that embed the proof
// program id. They are regenerated with their own generator (apps/bridge `npm run vectors`), which
// needs apps/bridge/node_modules. Anything else still holding old-id bytes is reported and fails.
const oldHex = [...rotation.keys()].map(toHex);
const hexLeft = () => {
  const hits = [];
  for (const f of files) {
    if (SKIP.some((s) => s.test(f))) continue;
    let buf;
    try { buf = readFileSync(join(ROOT, f)); } catch { continue; }
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8').toLowerCase();
    if (oldHex.some((h) => text.includes(h)) || [...arrayRe.values()].some(({ re }) => new RegExp(re.source).test(buf.toString('utf8')))) hits.push(f);
  }
  return hits;
};
// Fixtures whose bytes derive from program ids (signed settle messages, PDAs) are regenerated with
// their own generators after the text replace; each needs its workspace's node_modules.
const GENERATORS = [
  { name: 'service chain codecs', cwd: '.', cmd: ['node', 'scripts/sync-chain-codec.mjs'], needs: 'scripts/sync-chain-codec.mjs' },
  { name: 'bridge settle vectors', cwd: 'apps/bridge', cmd: ['node', 'scripts/write-vectors.ts'], needs: 'apps/bridge/scripts/write-vectors.ts' },
  { name: 'proof-worker frame vectors', cwd: 'services/proof-worker', cmd: ['npx', 'tsx', 'src/tools/vectors.ts'], needs: 'services/proof-worker/src/tools/vectors.ts',
    copyTo: [['services/proof-worker/test/vectors/frame_merkle.json', 'packages/onair-sdk/test/vectors/frame_merkle.json']] },
];
// dbc_golden.json is written by the LiteSVM fin_dbc suite (it runs the real DBC program against PDAs of the
// onair programs, so it changes with the ids; damm_migrated.json uses random mints and does not). The suites fail on a stale file, so the check is the
// test itself: run scripts/chain/test-all.sh. --golden rewrites them from the freshly built programs.
if (golden && !check) {
  try {
    execFileSync('cargo', ['test', '-q', '-p', 'onair-litesvm-tests', '--test', 'fin_dbc'],
      { cwd: ROOT, stdio: 'inherit', env: { ...process.env, UPDATE_GOLDEN: '1' } });
    console.log('regenerated dbc_golden.json');
  } catch (e) {
    console.error(`could not regenerate golden vectors (are the rotated programs built in target/deploy?): ${e.message}`);
    regenFailed.push('golden vectors');
  }
}
let stale = hexLeft();
if (!check && rotation.size > 0) {
  for (const g of GENERATORS) {
    if (!existsSync(join(ROOT, g.needs))) continue;
    try {
      execFileSync(g.cmd[0], g.cmd.slice(1), { cwd: join(ROOT, g.cwd), stdio: 'inherit' });
      for (const [from, to] of g.copyTo ?? []) writeFileSync(join(ROOT, to), readFileSync(join(ROOT, from)));
      console.log(`regenerated ${g.name}`);
    } catch (e) {
      regenFailed.push(g.name);
      console.error(`could not regenerate ${g.name} (does ${g.cwd} have node_modules?): ${e.message}`);
    }
  }
  stale = hexLeft();
}
for (const f of stale) console.log(`${check ? 'would need' : 'STALE'} regeneration: ${f} embeds an old program id as raw bytes`);

for (const [o, n] of rotation) console.log(`${check ? 'would rotate' : 'rotate'} ${o} -> ${n}`);
for (const r of report) console.log(`${check ? 'would change' : 'changed'} ${r.file} (${r.n})`);
console.log(`${report.length} files, ${occurrences} occurrences ${check ? 'left to rotate' : 'rotated'}`);
if (!check && occurrences > 0) console.log('Now rebuild the programs (declare_id! is compiled in) before running the LiteSVM tests.');
process.exit((check && occurrences > 0) || stale.length > 0 || regenFailed.length > 0 ? 1 : 0);
