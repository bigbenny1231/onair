/**
 * Tops up devnet service wallets from the deployer. Run on a GitHub runner (the deployer key is decrypted there and never leaves it) by
 * .github/workflows/indexer-deploy.yml after each deploy and by .github/workflows/devnet-topup.yml every 6 hours. Devnet only (genesis hash checked).
 *
 * Partial and in priority order: the wallets are taken in the order given (highest priority first), each is brought UP TO its target as far as
 * the deployer's balance above its reserve allows, so a short deployer still tops the keeper up before anything else, and a re-run sends
 * nothing to a wallet already at its target. A wallet that got less than it needed is reported as "partial", one that got nothing as
 * "skipped"; both print a ::warning:: line, and the run exits 0 (the services keep running on what they have).
 *
 *   SOLANA_RPC_URL=... [EXPECT_DEPLOYER=<address>] node src/devnet/top-up.ts <deployer keypair file> <targets> [reserve SOL, default 3]
 *
 * <targets> is either JSON '{"<label>": ["<address>", <target SOL>], ...}' (key order = priority) or the path of devnet/bootstrap.json, from which
 * the service wallets are taken with DEFAULT_TARGETS (keeper KEEPER_TARGET_SOL, default 10; settler; screening; verdict; the Play fee faucet when
 * FAUCET_ADDRESS is set). Prints only labels, addresses and amounts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LAMPORTS = 1_000_000_000n;
/** No transfer below this (a fresh account must receive at least its rent-exempt minimum, 0.00089 SOL). */
export const MIN_TRANSFER = 1_000_000n;
/** The fee of one transfer (one signature), kept back from the deployer for each send. */
export const TX_FEE = 5_000n;
const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const MAX_TARGET_SOL = 10;

/**
 * The service wallets and their targets, highest priority first: the keeper pays every house window (about 0.011 SOL each), crank, close, claim
 * and the proof worker's frame commits; the settler settles calls; the screening key pays each Studio coin attestation; the verdict key posts the
 * AI verdicts (only while FEEDER_ENABLED=true); the faucet hands Play burners their fees.
 */
export const DEFAULT_TARGETS: { label: string; key: string; sol: number }[] = [
  { label: "keeper", key: "keeper", sol: 10 },
  { label: "settler", key: "settler", sol: 1 },
  { label: "screening", key: "screening", sol: 0.5 },
  { label: "verdict", key: "verdictKey", sol: 0.5 },
  { label: "faucet", key: "", sol: 6 },
];

export interface Target { label: string; address: string; lamports: bigint }
export interface PlannedTransfer extends Target { have: bigint; amount: bigint; status: "ok" | "full" | "partial" | "skipped" }

/** Parses '{"label": ["addr", sol]}' (insertion order = priority) and checks every entry. */
export function parseTargets(json: string): Target[] {
  const raw = JSON.parse(json) as Record<string, [string, number]>;
  return Object.entries(raw).map(([label, v]) => target(label, v?.[0], v?.[1]));
}

function target(label: string, a: unknown, sol: unknown): Target {
  if (typeof a !== "string" || !ADDR.test(a) || typeof sol !== "number" || !(sol > 0 && sol <= MAX_TARGET_SOL)) throw new Error(`bad target for ${label}`);
  return { label, address: a, lamports: BigInt(Math.round(sol * 1e9)) };
}

/** The default targets from devnet/bootstrap.json; `keeperSol` overrides the keeper's; the faucet is left out without an address. */
export function targetsFromBootstrap(bootstrap: Record<string, unknown>, o: { keeperSol?: number; faucet?: string } = {}): Target[] {
  const out: Target[] = [];
  for (const t of DEFAULT_TARGETS) {
    const a = t.label === "faucet" ? o.faucet : bootstrap[t.key];
    if (!a) {
      if (t.label !== "faucet") throw new Error(`devnet/bootstrap.json has no address for ${t.label}`);
      continue;
    }
    out.push(target(t.label, a, t.label === "keeper" && o.keeperSol !== undefined ? o.keeperSol : t.sol));
  }
  return out;
}

/**
 * One entry per address: two roles that share a wallet (e.g. the same key as keeper and settler) are topped up once, to the higher of their
 * targets, at the place of the first (the higher priority), under both labels ("keeper+settler"). Otherwise the order is kept.
 */
export function mergeTargets(targets: Target[]): Target[] {
  const out: Target[] = [];
  const at = new Map<string, number>();
  for (const t of targets) {
    const i = at.get(t.address);
    if (i === undefined) { at.set(t.address, out.length); out.push({ ...t }); continue; }
    const m = out[i]!;
    out[i] = { label: `${m.label}+${t.label}`, address: m.address, lamports: t.lamports > m.lamports ? t.lamports : m.lamports };
  }
  return out;
}

/**
 * Decides what each wallet gets, in order: up to its target, never taking the deployer below `reserve` (one transfer fee is kept back per send).
 * Targets that share an address are merged first (mergeTargets), so no wallet is planned twice from the same stale balance.
 * Pure: `balances` holds every wallet's current lamports and `deployer` the deployer's.
 */
export function planTopUp(targets: Target[], balances: Map<string, bigint>, deployer: bigint, reserve: bigint): PlannedTransfer[] {
  let left = deployer;
  return mergeTargets(targets).map((t) => {
    const have = balances.get(t.address) ?? 0n;
    if (have >= t.lamports) return { ...t, have, amount: 0n, status: "full" as const };
    const want = t.lamports - have;
    const spendable = left - reserve - TX_FEE;
    const amount = spendable > want ? want : spendable;
    if (amount < MIN_TRANSFER) return { ...t, have, amount: 0n, status: "skipped" as const };
    left -= amount + TX_FEE;
    return { ...t, have, amount, status: amount === want ? "ok" as const : "partial" as const };
  });
}

export const sol = (l: bigint) => (Number(l) / 1e9).toFixed(4);

/* ---------------- CLI ---------------- */

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { address, AccountRole } = await import("@solana/kit");
  type Instruction = import("@solana/kit").Instruction;
  const { loadKeypairFile, OnairClient, SYSTEM_PROGRAM, u64le } = await import("../chain/onair-client.ts");
  const { DEVNET_GENESIS } = await import("./bootstrap-devnet.ts");
  const [keyFile, targetsArg, reserveArg] = process.argv.slice(2);
  const rpcUrl = process.env.SOLANA_RPC_URL;
  if (!rpcUrl || !keyFile || !targetsArg) { console.error("usage: SOLANA_RPC_URL=... top-up.ts <deployer keypair> <targets json | devnet/bootstrap.json> [reserve SOL]"); process.exit(2); }
  const keeperEnv = process.env.KEEPER_TARGET_SOL?.trim();
  const keeperSol = keeperEnv ? Number(keeperEnv) : undefined;
  if (keeperSol !== undefined && !(keeperSol > 0 && keeperSol <= MAX_TARGET_SOL)) throw new Error(`KEEPER_TARGET_SOL must be above 0 and at most ${MAX_TARGET_SOL}`);
  const faucet = process.env.FAUCET_ADDRESS?.trim() || undefined;
  const targets = targetsArg.trim().startsWith("{") ? parseTargets(targetsArg) : targetsFromBootstrap(JSON.parse(readFileSync(targetsArg, "utf8")), { keeperSol, faucet });
  if (!targetsArg.trim().startsWith("{") && !faucet) console.log("faucet: no FAUCET_ADDRESS given, not topped up this run");
  const reserveSol = Number(reserveArg ?? 3);
  if (!(reserveSol >= 0)) throw new Error("reserve must be a number of SOL");
  const reserve = BigInt(Math.round(reserveSol * 1e9));
  const client = new OnairClient({ rpcUrl, commitment: "confirmed", pollMs: 1000, rpcRetry: true });
  const genesis = String(await client.rpc.getGenesisHash().send());
  if (genesis !== DEVNET_GENESIS) throw new Error(`top-up runs on devnet only (genesis ${genesis})`);
  const deployer = await loadKeypairFile(keyFile);
  if (process.env.EXPECT_DEPLOYER && deployer.address !== process.env.EXPECT_DEPLOYER) throw new Error("the deployer keypair does not match devnet/pubkeys.json");
  const bal = async (a: string) => BigInt((await client.rpc.getBalance(address(a)).send()).value);
  const start = await bal(deployer.address);
  console.log(`deployer ${deployer.address}: ${sol(start)} SOL (reserve ${sol(reserve)})`);
  const balances = new Map<string, bigint>();
  for (const t of targets) balances.set(t.address, await bal(t.address));
  let short = 0;
  for (const p of planTopUp(targets, balances, start, reserve)) {
    const target = sol(p.lamports);
    if (p.status === "full") { console.log(`${p.label} ${p.address}: ${sol(p.have)} SOL, at or above ${target}`); continue; }
    if (p.status === "skipped") {
      short++;
      console.log(`::warning::${p.label} ${p.address}: has ${sol(p.have)} of ${target} SOL; the deployer is at its reserve, skipped (fund the deployer at https://faucet.solana.com)`);
      continue;
    }
    const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(p.amount), 4);
    const ix = { programAddress: SYSTEM_PROGRAM, accounts: [{ address: deployer.address, role: AccountRole.WRITABLE_SIGNER, signer: deployer }, { address: address(p.address), role: AccountRole.WRITABLE }], data } as Instruction;
    const r = await client.send([ix], { payer: deployer });
    if (p.status === "partial") {
      short++;
      console.log(`::warning::${p.label} ${p.address}: partial, topped up by ${sol(p.amount)} SOL to ${sol(p.have + p.amount)} of ${target} (the deployer reached its reserve) (${r.signature})`);
    } else console.log(`${p.label} ${p.address}: topped up by ${sol(p.amount)} SOL to ${target} (${r.signature})`);
  }
  console.log(`deployer left: ${sol(await bal(deployer.address))} SOL${short ? `; ${short} wallet(s) below target` : ""}`);
}
