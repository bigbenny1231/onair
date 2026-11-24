/**
 * Test harness: a solana-test-validator (Agave 3.1.10 in the pinned anchor image) with the seven
 * Onair programs loaded from target/deploy, and a Postgres container. Both use --network host on
 * ports picked per run, and are removed when the suite ends.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createSolanaRpc, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { DEFAULT_PROGRAM_IDS } from "../src/chain/onair-client.ts";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const IMAGE = "solanafoundation/anchor:v1.0.2";
const PG_IMAGE = "postgres:17.6-bookworm";

export async function until(f: () => Promise<boolean> | boolean, timeoutMs: number, everyMs = 300): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await f()) return;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Bootstrap admin of every test chain: the validator loads the Onair programs as upgradeable with this key as authority. */
export const TEST_ADMIN: KeyPairSigner = await generateKeyPairSigner(true);

export interface Validator { name: string; rpcUrl: string; wsUrl: string; stop(): void }

/** Partner programs some suites need at their real addresses (Meteora DBC for onair_coins' init_config). */
export const PARTNER_PROGRAMS: Record<string, string> = {
  dynamic_bonding_curve: "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN",
  pm_amm: "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y",
  mpl_noop: "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
};

export async function startValidator(base: number, o: { partners?: boolean } = {}): Promise<Validator> {
  const programs = Object.entries({ ...DEFAULT_PROGRAM_IDS, ...(o.partners ? PARTNER_PROGRAMS : {}) });
  for (const [p] of programs) if (!existsSync(join(REPO, "target/deploy", `${p}.so`))) throw new Error(`target/deploy/${p}.so missing (copy the prebuilt programs or build them)`);
  const name = `onair-idx-val-${process.pid}-${base}`;
  const args = [
    "solana-test-validator", "--reset", "--quiet", "--ledger", `/tmp/${name}`,
    "--rpc-port", String(base), "--faucet-port", String(base + 2), "--gossip-port", String(base + 3), "--dynamic-port-range", `${base + 10}-${base + 120}`,
    ...programs.flatMap(([p, id]) => [p.startsWith("onair_") || p === "quorum_vaults" ? "--upgradeable-program" : "--bpf-program", id, `target/deploy/${p}.so`, ...(p.startsWith("onair_") || p === "quorum_vaults" ? [TEST_ADMIN.address] : [])]),
  ];
  spawnSync("docker", ["rm", "-f", name]);
  // Agave's accounts-db needs io_uring, which Docker's default seccomp profile blocks.
  execFileSync("docker", ["run", "-d", "--rm", "--name", name, "--security-opt", "seccomp=unconfined", "--network", "host", "-v", `${REPO}:/w`, "-w", "/w", IMAGE, "bash", "-lc", args.join(" ")]);
  const rpcUrl = `http://127.0.0.1:${base}`;
  const rpc = createSolanaRpc(rpcUrl);
  await until(async () => {
    try {
      return (await rpc.getHealth().send()) === "ok" && (await rpc.getBlockHeight().send()) > 2n;
    } catch {
      return false;
    }
  }, 150_000, 500);
  return { name, rpcUrl, wsUrl: `ws://127.0.0.1:${base + 1}`, stop: () => void spawnSync("docker", ["rm", "-f", name]) };
}

export interface Pg { name: string; url: string; stop(): void }

export async function startPostgres(port: number): Promise<Pg> {
  const name = `onair-idx-pg-${process.pid}-${port}`;
  spawnSync("docker", ["rm", "-f", name]);
  execFileSync("docker", ["run", "-d", "--rm", "--name", name, "--network", "host", "-e", "POSTGRES_USER=onair", "-e", "POSTGRES_PASSWORD=onair", "-e", "POSTGRES_DB=onair", PG_IMAGE, "-c", `port=${port}`, "-c", "fsync=off"]);
  await until(() => spawnSync("docker", ["exec", name, "pg_isready", "-U", "onair", "-d", "onair", "-p", String(port), "-h", "127.0.0.1"]).status === 0, 60_000, 500);
  return { name, url: `postgres://onair:onair@127.0.0.1:${port}/onair`, stop: () => void spawnSync("docker", ["rm", "-f", name]) };
}
