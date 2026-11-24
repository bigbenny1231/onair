/**
 * solana-test-validator (Agave 3.1.10 in the pinned Docker image) with every Onair program, pm-AMM, the
 * Metaplex no-op stand-in and Meteora DBC loaded at their real addresses. Ports are offset so this can run
 * next to other agents' validators. Needs the .so files in target/deploy (copy or build them first).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSolanaRpc, lamports, type Address, type KeyPairSigner, generateKeyPairSigner } from "@solana/kit";
import { PROGRAM_IDS } from "../src/constants";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = Number(process.env.ONAIR_SDK_RPC_PORT ?? 38899);
export const RPC = `http://127.0.0.1:${PORT}`;
const NAME = `onair-sdk-e2e-${process.pid}`;
/** The seven Onair programs load as UPGRADEABLE with ADMIN as upgrade authority: the init gates accept only that wallet. */
const ONAIR: [Address, string][] = [
  [PROGRAM_IDS.core, "onair_core"], [PROGRAM_IDS.calls, "onair_calls"], [PROGRAM_IDS.proof, "onair_proof"], [PROGRAM_IDS.markets, "onair_markets"],
  [PROGRAM_IDS.perps, "onair_perps"], [PROGRAM_IDS.coins, "onair_coins"], [PROGRAM_IDS.vaults, "quorum_vaults"],
];
const PARTNERS: [Address, string][] = [[PROGRAM_IDS.pmAmm, "pm_amm"], [PROGRAM_IDS.tokenMetadata, "mpl_noop"], [PROGRAM_IDS.dbc, "dynamic_bonding_curve"]];
const PROGRAMS = [...ONAIR, ...PARTNERS];
/** The bootstrap admin (and upgrade authority) of this run; tests fund it with `fundAdmin`. */
export const ADMIN: KeyPairSigner = await generateKeyPairSigner();

export async function until<T>(f: () => Promise<T | false | null | undefined>, ms: number, step = 400): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await f(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, step));
  }
}

export function startValidator() {
  for (const [, so] of PROGRAMS) if (!existsSync(join(REPO, "target/deploy", `${so}.so`))) throw new Error(`target/deploy/${so}.so missing: copy the prebuilt programs or run scripts/chain/build.sh`);
  const args = [
    "solana-test-validator", "--reset", "--quiet", "--ledger", `/tmp/${NAME}`, "--rpc-port", String(PORT), "--faucet-port", String(PORT + 1001),
    "--gossip-port", String(PORT - 889), "--dynamic-port-range", `${PORT - 879}-${PORT - 779}`,
    ...ONAIR.flatMap(([id, so]) => ["--upgradeable-program", id, `target/deploy/${so}.so`, ADMIN.address]),
    ...PARTNERS.flatMap(([id, so]) => ["--bpf-program", id, `target/deploy/${so}.so`]),
  ];
  // Agave's accounts-db asserts io_uring support, which Docker's default seccomp profile blocks.
  execFileSync("docker", ["run", "-d", "--rm", "--name", NAME, "--security-opt", "seccomp=unconfined", "--network", "host", "-v", `${REPO}:/w`, "-w", "/w", "solanafoundation/anchor:v1.0.2", "bash", "-lc", args.join(" ")]);
  return NAME;
}
export function stopValidator() { spawnSync("docker", ["rm", "-f", NAME]); }

export async function waitHealthy() {
  const rpc = createSolanaRpc(RPC);
  await until(async () => (await rpc.getHealth().send()) === "ok" && (await rpc.getBlockHeight().send()) > 2n, 150_000, 500);
}

export async function funded(sol = 100): Promise<KeyPairSigner> {
  const rpc = createSolanaRpc(RPC);
  const k = await generateKeyPairSigner();
  await rpc.requestAirdrop(k.address, lamports(BigInt(sol) * 1_000_000_000n)).send();
  await until(async () => (await rpc.getBalance(k.address).send()).value > 0n, 30_000, 300);
  return k;
}

export async function fundAdmin(sol = 100): Promise<KeyPairSigner> {
  const rpc = createSolanaRpc(RPC);
  await rpc.requestAirdrop(ADMIN.address, lamports(BigInt(sol) * 1_000_000_000n)).send();
  await until(async () => (await rpc.getBalance(ADMIN.address).send()).value > 0n, 30_000, 300);
  return ADMIN;
}
