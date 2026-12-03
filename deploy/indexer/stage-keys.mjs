#!/usr/bin/env node
// Lays out the devnet service keys for the indexer box, from the decrypted devnet/ops-keys.enc (run by indexer-deploy on the
// runner; the plaintext never touches the repo). Every key is checked against the public address devnet/bootstrap.json recorded
// for it, so a wrong or stale archive stops the deploy before anything reaches the box.
//
//   node deploy/indexer/stage-keys.mjs <decrypted ops dir> <devnet/bootstrap.json> <out dir>
//
// Out (the box mounts these directories read-only into one service each, see deploy/docker-compose.yml):
//   house/house-keeper.json  house/house-feed.hex   house runner (keeper pays its transactions; the feed key signs the house windows)
//   keeper/keeper.json                              keeper
//   settler/settler.json                            settler
//   agents/screening.json  agents/verdict.json      agents (Studio coin screening attests with the screening key)
//   proof/payer.json                                proof worker (the keeper pays FrameRoot rent; its feed key is made on the box)
//   gateway/                                        empty (the AI gateway's attestation key directory must exist)
//   env/anthropic                                   only when ANTHROPIC_API_KEY is set: the key for the AI gateway
// Prints only file names and public addresses.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [opsDir, bootstrapFile, outDir] = process.argv.slice(2);
if (!opsDir || !bootstrapFile || !outDir) {
  console.error("usage: stage-keys.mjs <ops dir> <bootstrap.json> <out dir>");
  process.exit(2);
}

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}

const bootstrap = JSON.parse(readFileSync(bootstrapFile, "utf8"));
/** A Solana CLI keypair file (64 numbers: seed then public key), checked against the address bootstrap.json gives for it. */
function keypair(file, expected, label) {
  let arr;
  try { arr = JSON.parse(readFileSync(join(opsDir, file), "utf8")); } catch { throw new Error(`${file} is missing from the ops key archive`); }
  if (!Array.isArray(arr) || arr.length !== 64 || arr.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) throw new Error(`${file} is not a 64-byte Solana keypair`);
  const addr = base58(arr.slice(32));
  if (typeof expected !== "string" || !expected) throw new Error(`devnet/bootstrap.json has no address for ${label}`);
  if (addr !== expected) throw new Error(`${file} is ${addr}, but devnet/bootstrap.json records ${label} as ${expected}`);
  console.log(`${label}: ${addr}`);
  return arr;
}

const keeper = keypair("keeper.json", bootstrap.keeper, "keeper");
const settler = keypair("settler.json", bootstrap.settler, "settler");
const feed = keypair("houseFeed.json", bootstrap.houseFeed, "house feed key");
const screening = keypair("screening.json", bootstrap.screening, "screening key");
const verdict = keypair("verdict.json", bootstrap.verdictKey, "verdict key");
// The house authority signs nothing here; its address is HOUSE_AUTHORITY. Checked so a mismatched archive is caught all the same.
keypair("house.json", bootstrap.house, "house authority");

const put = (rel, text) => {
  const p = join(outDir, rel);
  mkdirSync(join(p, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(p, text, { mode: 0o600 });
};
mkdirSync(outDir, { recursive: true, mode: 0o700 });
put("house/house-keeper.json", JSON.stringify(keeper));
put("house/house-feed.hex", Buffer.from(feed.slice(0, 32)).toString("hex"));
put("keeper/keeper.json", JSON.stringify(keeper));
put("proof/payer.json", JSON.stringify(keeper));
put("settler/settler.json", JSON.stringify(settler));
put("agents/screening.json", JSON.stringify(screening));
put("agents/verdict.json", JSON.stringify(verdict));
mkdirSync(join(outDir, "gateway"), { recursive: true, mode: 0o700 });
const anthropic = (process.env.ANTHROPIC_API_KEY ?? "").trim();
if (anthropic) {
  if (!/^[A-Za-z0-9_\-]{20,300}$/.test(anthropic)) throw new Error("ANTHROPIC_API_KEY does not look like an API key (letters, digits, - and _ only)");
  put("env/anthropic", anthropic);
  console.log("AI gateway key: staged (coin screening on)");
} else {
  console.log("AI gateway key: not set (coin screening stays off)");
}
console.log("staged: house, keeper, settler, agents, proof" + (anthropic ? ", env" : ""));
