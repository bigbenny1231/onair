#!/usr/bin/env node
// SOL needed to deploy the 7 programs at a given --max-len headroom (P5-12h), from the .so sizes. Pure arithmetic, no network.
//   node scripts/chain/devnet-budget.mjs [target/deploy] [--headroom 100]
// Rent: 6960 lamports per byte (3480 x 2 years) over (128 + data length). A program owns two accounts: the program (36 bytes) and its
// ProgramData (45 + max_len bytes); the upload buffer (37 + len, refunded) is open at the same time as the biggest one.
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROGRAMS = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"];
const LAMPORTS_PER_BYTE = 6960n;
const SOL = 1_000_000_000n;
export const rent = (dataLen) => (128n + BigInt(dataLen)) * LAMPORTS_PER_BYTE;

/** Headroom is a percentage of the binary size kept free for growth (min 100: no headroom; max 300). */
export function parseHeadroom(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 100 || n > 300) throw new Error(`headroom must be an integer percent between 100 and 300, got ${v}`);
  return n;
}

export function budget(sizes, headroomPct = 100) {
  const pct = BigInt(parseHeadroom(headroomPct));
  const rows = Object.entries(sizes).map(([name, size]) => {
    const maxLen = (BigInt(size) * pct) / 100n;
    return { name, size, maxLen, programData: rent(45n + maxLen), program: rent(36), buffer: rent(37n + BigInt(size)) };
  });
  const permanent = rows.reduce((n, r) => n + r.programData + r.program, 0n);
  const biggestBuffer = rows.reduce((m, r) => (r.buffer > m ? r.buffer : m), 0n);
  return { rows, permanent, biggestBuffer, peak: permanent + biggestBuffer };
}

if (process.argv[1] && join(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const hi = args.indexOf("--headroom");
  const headroom = hi >= 0 ? args.splice(hi, 2)[1] : "100";
  const dir = args[0] ?? join(dirname(fileURLToPath(import.meta.url)), "../../target/deploy");
  const sizes = {};
  for (const p of PROGRAMS) { try { sizes[p] = statSync(join(dir, `${p}.so`)).size; } catch { /* missing */ } }
  if (!Object.keys(sizes).length) { console.error(`no ${dir}/<program>.so files`); process.exit(1); }
  const b = budget(sizes, headroom);
  for (const r of b.rows) console.log(`${r.name.padEnd(14)} ${String(r.size).padStart(8)} B  max-len ${String(r.maxLen).padStart(8)}  rent ${(Number(r.programData + r.program) / 1e9).toFixed(3)} SOL`);
  console.log(`rent that stays locked: ${(Number(b.permanent) / 1e9).toFixed(2)} SOL; peak while the largest upload buffer is open: ${(Number(b.peak) / 1e9).toFixed(2)} SOL (headroom ${headroom}%)`);
  void readdirSync; void SOL;
}
