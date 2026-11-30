#!/usr/bin/env node
/**
 * Devnet preflight (read only, no key): are the accounts the programs depend on there, and are they what the programs expect?
 *
 * onair_coins `bind_damm_vault` (R3-6) derives the migrated DAMM v2 pool of a graduated coin from `DAMM_V2_MIGRATION_CONFIGS[migration_fee_option]`,
 * Meteora's published config addresses. Those accounts live on the cluster the coins graduate on; if devnet's copy of the DAMM v2 deployment uses other
 * ones, every bind is refused (and DBC's own migration would fail its content checks). This script says so BEFORE any write:
 *
 *   - the DBC and DAMM v2 programs are deployed and executable on the cluster;
 *   - every address of DAMM_V2_MIGRATION_CONFIGS (read from programs/onair_coins/src/lib.rs, the source of truth, and equal to the SDK's and the
 *     keeper's copies) exists, is owned by the DAMM v2 program and is a `Config` account (discriminator, 320 bytes of data);
 *   - the config(s) the Onair DBC configs migrate to (scripts/chain/dbc-config.json migration_fee_option) have the content DBC's migration checks:
 *     creatable only by DBC's pool authority, no vault, static config, timestamp activation, the fee mode the Onair DBC configs map to, the full price range and, for the
 *     fixed-fee options, the flat fee of that option (a linear scheduler with no periods). A config that is there but not like this fails too.
 *
 * Usage: node scripts/chain/devnet-preflight.mjs [--rpc <url>] [--allow-any-cluster]
 *   --rpc defaults to $RPC, then https://api.devnet.solana.com. Refuses mainnet's genesis hash unless --allow-any-cluster; exit 0 = all good, 1 = a check failed
 *   (every failure is printed with what to do), 2 = usage or the RPC could not be read.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); if (i < 0) return undefined; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const rpc = opt("--rpc") ?? process.env.RPC ?? "https://api.devnet.solana.com";
const anyCluster = argv.includes("--allow-any-cluster");

const DAMM_V2_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const CONFIG_DISCRIMINATOR = "9b0caae01efacc82"; // sha256("account:Config")[..8], pinned by tests/litesvm/tests/fin_damm.rs
const CONFIG_BYTES = 8 + 320;
const MIN_SQRT = 4_295_048_016n, MAX_SQRT = 79_226_673_521_066_979_257_578_248_091n;
/** DBC `MigrationFeeOption` -> the flat fee its DAMM config must carry, in 1e-9 (1% = 10_000_000); null = not a fixed fee (Customizable). */
const FEE_NUMERATOR = [2_500_000n, 3_000_000n, 10_000_000n, 20_000_000n, 40_000_000n, 60_000_000n, null];
const OPTION_NAMES = ["FixedBps25", "FixedBps30", "FixedBps100", "FixedBps200", "FixedBps400", "FixedBps600", "Customizable"];

/* ---------------- sources of truth ---------------- */
const lib = readFileSync(join(root, "programs/onair_coins/src/lib.rs"), "utf8");
const block = /DAMM_V2_MIGRATION_CONFIGS: \[Pubkey; 7\] = \[([\s\S]*?)\];/.exec(lib);
if (!block) { console.error("preflight: cannot find DAMM_V2_MIGRATION_CONFIGS in programs/onair_coins/src/lib.rs"); process.exit(2); }
const table = [...block[1].matchAll(/pubkey!\("([1-9A-HJ-NP-Za-km-z]{32,44})"\)/g)].map((m) => m[1]);
const dbcCfg = JSON.parse(readFileSync(join(root, "scripts/chain/dbc-config.json"), "utf8"));
const dbcIdl = JSON.parse(readFileSync(join(root, "idls/dbc.json"), "utf8"));
const dbcPoolAuthority = dbcIdl.instructions.flatMap((i) => i.accounts).find((a) => a.name === "pool_authority" && a.address)?.address;
const required = [...new Set([dbcCfg.pool.migration_fee_option])];
/** The DAMM v2 collect_fee_mode the migrated pool gets from the DBC config's collect_fee_mode (Meteora docs, DBC config key): DBC QuoteToken (0) maps
 *  to DAMM v2 OnlyB (1, quote token only), DBC OutputToken (1) to DAMM v2 BothToken (0). Meteora's FixedBps configs on devnet are OnlyB. */
const DAMM_MODE_NAMES = ["BothToken", "OnlyB"];
const wantDammMode = { 0: 1, 1: 0 }[dbcCfg.pool.collect_fee_mode];
if (wantDammMode === undefined) { console.error(`preflight: scripts/chain/dbc-config.json collect_fee_mode ${dbcCfg.pool.collect_fee_mode} has no fixed DAMM v2 mode`); process.exit(2); }

/* ---------------- tiny helpers ---------------- */
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b === 0) s = "1" + s; else break; }
  return s;
}
async function call(method, params) {
  let res;
  // A busy public RPC answers 429 (or a 5xx): wait and ask again, up to 6 times, before giving up.
  for (let i = 1; ; i++) {
    try { res = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); }
    catch (e) { if (i < 6) { await new Promise((r) => setTimeout(r, 1000 * 2 ** (i - 1))); continue; } console.error(`preflight: cannot reach the RPC ${rpc}: ${e.message}`); process.exit(2); }
    if (![429, 500, 502, 503, 504].includes(res.status) || i >= 6) break;
    await new Promise((r) => setTimeout(r, 1000 * 2 ** (i - 1)));
  }
  const j = await res.json().catch(() => ({}));
  if (j.error || !("result" in j)) { console.error(`preflight: RPC ${method} failed: ${JSON.stringify(j.error ?? j).slice(0, 300)}`); process.exit(2); }
  return j.result;
}
const accounts = async (addrs) => (await call("getMultipleAccounts", [addrs, { encoding: "base64", commitment: "confirmed" }])).value;
const dataOf = (a) => Buffer.from(a.data[0], "base64");

let failed = 0;
const ok = (m) => console.log(`ok    ${m}`);
const warn = (m) => console.log(`warn  ${m}`);
const fail = (m, fix) => { failed += 1; console.log(`FAIL  ${m}${fix ? `\n      -> ${fix}` : ""}`); };

/* ---------------- cluster ---------------- */
const genesis = await call("getGenesisHash", []);
if (genesis === MAINNET_GENESIS && !anyCluster) { console.error("preflight: this RPC is Solana mainnet; refusing (pass --allow-any-cluster to look at it anyway)"); process.exit(2); }
console.log(`cluster genesis ${genesis}${genesis === MAINNET_GENESIS ? " (MAINNET)" : ""}, RPC ${rpc.replace(/\/\/[^/@]*@/, "//")}`);
if (table.length !== 7) fail(`DAMM_V2_MIGRATION_CONFIGS in onair_coins has ${table.length} entries, expected 7`, "fix programs/onair_coins/src/lib.rs");

/* ---------------- programs ---------------- */
const programs = { "Meteora DAMM v2": DAMM_V2_PROGRAM, "Meteora DBC": dbcCfg.dbc_program };
const progAccts = await accounts(Object.values(programs));
Object.keys(programs).forEach((name, i) => {
  const a = progAccts[i];
  if (!a) fail(`${name} (${programs[name]}) is not on this cluster`, `the coins flow cannot graduate here; deploy it (or point at a cluster that has it) before bootstrap`);
  else if (!a.executable) fail(`${name} (${programs[name]}) exists but is not executable`, "wrong address for this cluster");
  else ok(`${name} (${programs[name]}) is deployed`);
});

/* ---------------- DAMM v2 config accounts ---------------- */
const cfgAccts = await accounts(table);
table.forEach((addr, option) => {
  const label = `DAMM v2 config ${option} (${OPTION_NAMES[option]}) ${addr}`;
  const need = required.includes(option);
  const bad = (msg, fix) => (need ? fail(`${label}: ${msg}`, fix) : warn(`${label}: ${msg} (not used by the Onair DBC configs)`));
  const a = cfgAccts[option];
  const fixTable = `if this cluster's DAMM v2 uses another config for migration_fee_option ${option}, update DAMM_V2_MIGRATION_CONFIGS in programs/onair_coins/src/lib.rs (and packages/onair-sdk/src/damm.ts, services/indexer/src/keeper/damm.ts) before deploying`;
  if (!a) return bad("does not exist on this cluster", `${fixTable}; otherwise bind_damm_vault will refuse every graduated coin and DBC cannot migrate into it`);
  if (a.owner !== DAMM_V2_PROGRAM) return bad(`is owned by ${a.owner}, not the DAMM v2 program`, fixTable);
  const d = dataOf(a);
  if (d.length !== CONFIG_BYTES) return bad(`has ${d.length} bytes, a Config account has ${CONFIG_BYTES}`, "this cluster's DAMM v2 is another version than the one the layout was pinned from");
  if (d.subarray(0, 8).toString("hex") !== CONFIG_DISCRIMINATOR) return bad("is not a Config account (discriminator)", fixTable);
  if (!need) return ok(`${label} exists and is a Config account`);
  // the content DBC's migration reads (offsets after the 8 byte discriminator; see tests/litesvm/tests/fin_damm.rs damm_config_bytes)
  const b = d.subarray(8);
  const problems = [];
  if (!b.subarray(0, 32).every((x) => x === 0)) problems.push("vault_config_key is set (DBC needs none)");
  if (b58(b.subarray(32, 64)) !== dbcPoolAuthority) problems.push(`pool_creator_authority is ${b58(b.subarray(32, 64))}, DBC's pool authority is ${dbcPoolAuthority}`);
  const cliff = b.readBigUInt64LE(64), mode = b[72], periods = b.readUInt16LE(78);
  if (FEE_NUMERATOR[option] !== null && cliff !== FEE_NUMERATOR[option]) problems.push(`flat fee is ${cliff} (1e-9), ${OPTION_NAMES[option]} is ${FEE_NUMERATOR[option]}`);
  if (FEE_NUMERATOR[option] !== null && (mode !== 0 || periods !== 0)) problems.push(`fee scheduler is mode ${mode} with ${periods} periods, a flat fee is mode 0 with none`);
  if (b[192] !== 1) problems.push(`activation_type ${b[192]} (timestamp is 1)`);
  if (b[193] !== wantDammMode) problems.push(`collect_fee_mode ${b[193]}, the Onair DBC configs (collect_fee_mode ${dbcCfg.pool.collect_fee_mode}) migrate to ${wantDammMode} (${DAMM_MODE_NAMES[wantDammMode]})`);
  if (b[194] !== 0) problems.push(`config_type ${b[194]} (static is 0)`);
  const lo = b.readBigUInt64LE(208) | (b.readBigUInt64LE(216) << 64n), hi = b.readBigUInt64LE(224) | (b.readBigUInt64LE(232) << 64n);
  if (lo !== MIN_SQRT || hi !== MAX_SQRT) problems.push("the price range is not the full range");
  if (problems.length) return fail(`${label} is there but is not what DBC migrates into: ${problems.join("; ")}`, fixTable);
  ok(`${label} exists, is owned by DAMM v2 and has the content DBC's migration checks (flat fee ${cliff / 100_000n} bps)`);
});

if (failed) { console.log(`\npreflight: ${failed} check(s) failed. Nothing was written.`); process.exit(1); }
console.log("\npreflight: ok");
