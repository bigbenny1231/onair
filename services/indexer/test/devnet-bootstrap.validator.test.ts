/**
 * The devnet bootstrap (src/devnet/bootstrap-devnet.ts) against solana-test-validator, with the seven Onair programs
 * loaded as upgradeable and TEST_ADMIN standing in for the devnet deployer. Covers: the devnet guard (refuses a
 * non-devnet RPC, and the test override works only with the flag), the upgrade-authority check, a full run through the
 * CLI, a second run that creates nothing (idempotent), private keys written mode 600 and absent from the public JSON,
 * and the optional demo creator.
 * Run: npm run test:e2e:devnet (INDEXER_E2E=1). Needs Docker and target/deploy/*.so.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChainError, OnairClient } from "../src/chain/onair-client.ts";
import { airdrop } from "../src/dev/local.ts";
import { keypairJson } from "../src/dev/bootstrap.ts";
import { bootstrapDevnet, type DevnetBootstrapResult } from "../src/devnet/bootstrap-devnet.ts";
import { startValidator, TEST_ADMIN, type Validator } from "./harness.ts";

const E2E = process.env.INDEXER_E2E === "1";

describe.skipIf(!E2E)("e2e: devnet bootstrap on a local validator", () => {
  let val: Validator;
  let client: OnairClient;
  let dir: string;
  const run = (outJson: string, keys: string, extra: string[] = []) =>
    execFileSync("node", ["src/devnet/bootstrap-devnet.ts", "--allow-local-test", ...extra], {
      cwd: join(import.meta.dirname, ".."), encoding: "utf8",
      env: { PATH: process.env.PATH!, DEVNET_RPC_URL: val.rpcUrl, DEVNET_DEPLOYER_KEYPAIR: join(dir, "deployer.json"), BOOTSTRAP_KEYS_DIR: keys, BOOTSTRAP_OUT_JSON: outJson },
    });

  beforeAll(async () => {
    val = await startValidator(18_950, { partners: true });
    client = new OnairClient({ rpcUrl: val.rpcUrl });
    dir = mkdtempSync(join(tmpdir(), "onair-devnet-bootstrap-"));
    writeFileSync(join(dir, "deployer.json"), JSON.stringify(await keypairJson(TEST_ADMIN)), { mode: 0o600 });
    await airdrop(client, TEST_ADMIN.address, 100n * 1_000_000_000n);
  }, 200_000);
  afterAll(() => { val?.stop(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("refuses a non-devnet RPC unless the test flag is set, and the flag does not work on devnet", async () => {
    await expect(bootstrapDevnet(client, { admin: TEST_ADMIN, keysDir: join(dir, "nope"), rpcUrl: val.rpcUrl })).rejects.toThrow(/not devnet/);
    await expect(bootstrapDevnet(client, { admin: TEST_ADMIN, keysDir: join(dir, "nope"), rpcUrl: "https://example.com", allowLocalTest: true })).rejects.toThrow(/not devnet/);
  });

  it("refuses a wallet that is not the programs' upgrade authority", async () => {
    const other = await generateKeyPairSigner(true);
    await airdrop(client, other.address);
    await expect(bootstrapDevnet(client, { admin: other, keysDir: join(dir, "nope2"), rpcUrl: val.rpcUrl, allowLocalTest: true })).rejects.toThrow(/upgrade authority/);
  });

  it("initializes the protocol, then a second run creates nothing", { timeout: 300_000 }, async () => {
    const keys = join(dir, "keys");
    const out1 = join(dir, "bootstrap1.json");
    const out2 = join(dir, "bootstrap2.json");
    run(out1, keys);
    const a = JSON.parse(readFileSync(out1, "utf8"));
    expect(a.accounts.created.length).toBeGreaterThanOrEqual(24);
    expect(a.accounts.skipped).toEqual([]);
    expect(Object.keys(a.houseStreams).sort()).toEqual(["botball", "engine-room", "hilo"]);
    for (const addr of [...Object.values(a.houseStreams), ...Object.values(a.vaults), a.houseCreator, ...Object.values(a.accounts.config)] as string[]) {
      expect((await client.fetchRaw(addr))?.data.length ?? 0).toBeGreaterThan(0);
    }
    expect(Object.keys(a.vaults)).toEqual(["sentinel", "oracle", "tempo", "herald"]);

    const before = readdirSync(keys).sort();
    run(out2, keys);
    const b = JSON.parse(readFileSync(out2, "utf8"));
    expect(b.accounts.created).toEqual([]);
    expect(b.accounts.skipped.length).toBe(a.accounts.created.length);
    expect(readdirSync(keys).sort()).toEqual(before);
    expect({ ...b, accounts: undefined }).toEqual({ ...a, accounts: undefined }); // same keys, same addresses

    // Keys: mode 600, and nothing private in the public JSON.
    for (const f of readdirSync(keys)) expect(statSync(join(keys, f)).mode & 0o777).toBe(0o600);
    const pub = readFileSync(out1, "utf8");
    for (const f of readdirSync(keys)) {
      const bytes = JSON.parse(readFileSync(join(keys, f), "utf8")) as number[];
      expect(pub.includes(JSON.stringify(bytes))).toBe(false);
    }
    // The operational keys are funded, and the config names them.
    expect((await client.rpc.getBalance(a.keeper).send()).value).toBeGreaterThan(1_000_000_000n);
    const cfg = await client.account<{ keeper: string }>("onair_calls", a.accounts.config.calls);
    expect(cfg?.keeper).toBe(a.keeper);
    // P5-12d: the coins screening key is its own key, not the keeper's, and it is the one on chain
    const coins = await client.account<{ screening_key: string; keeper: string }>("onair_coins", a.accounts.config.coins, "CoinsConfig");
    expect(a.screening).not.toBe(a.keeper);
    expect(coins?.screening_key).toBe(a.screening);
    expect(coins?.keeper).toBe(a.keeper);
  });

  it("the demo creator is added by a later run with the flag", { timeout: 120_000 }, async () => {
    const keys = join(dir, "keys");
    const out = join(dir, "bootstrap3.json");
    run(out, keys, ["--demo-creator"]);
    const c = JSON.parse(readFileSync(out, "utf8"));
    expect(c.accounts.created).toEqual(["core.register_creator(demo)", "core.claim_daily(demo)", "core.post_bond(demo)", "calls.create_stream(demo creator)"]);
    expect((await client.fetchRaw(c.demoCreator.stream))?.data.length ?? 0).toBeGreaterThan(0);
  });

  it("P5-12 idempotence: a run that fails after any number of sends is finished by the next runs, with no duplicate step", { timeout: 900_000 }, async () => {
    // Every run is cut off after 1 to 8 new transactions (cycling), so failures land after every send of the whole bootstrap in turn,
    // inside the steps that take several sends (allowances, DBC configs) and between claim_daily, post_bond and create_stream of the
    // demo creator. The next run must pick up from what exists, never repeat a one-off instruction and never fail on its leftovers.
    const fresh = await startValidator(19_150, { partners: true });
    try {
      const c2 = new OnairClient({ rpcUrl: fresh.rpcUrl });
      await airdrop(c2, TEST_ADMIN.address, 100n * 1_000_000_000n);
      const keys = join(dir, "keys-fault");
      // A client whose Nth send (counted per attempt) fails permanently, as a program refusal would.
      class Flaky extends OnairClient {
        budget = Infinity; sent = 0;
        override async send(...a: Parameters<OnairClient["send"]>) {
          if (this.sent >= this.budget) throw new ChainError("injected failure", { code: 6000, errorName: "Injected" });
          this.sent++;
          return super.send(...a);
        }
      }
      const flaky = new Flaky({ rpcUrl: fresh.rpcUrl });
      let result: DevnetBootstrapResult | undefined;
      let runs = 0;
      let budget = 1;
      let lastLabel = "";
      const failedAt: string[] = [];
      for (let i = 0; i < 400 && !result; i++) {
        flaky.budget = budget; flaky.sent = 0; runs++;
        try {
          result = await bootstrapDevnet(flaky, { admin: TEST_ADMIN, keysDir: keys, rpcUrl: fresh.rpcUrl, allowLocalTest: true, demoCreator: true });
        } catch (e) {
          const msg = (e as Error).message;
          expect(msg, `run ${runs}`).toMatch(/injected failure/);
          // A step of several sends gets one more send each time it is cut off at the same place; anything else is cut off after one.
          const label = msg.replace(/: .*$/s, "");
          budget = label === lastLabel ? budget + 1 : 1;
          lastLabel = label;
          failedAt.push(label);
        }
      }
      expect(result, "the bootstrap finished within 400 runs").toBeDefined();
      // every step ran to completion on some run, and the final state is the clean one: another run creates nothing
      const again = await bootstrapDevnet(new OnairClient({ rpcUrl: fresh.rpcUrl }), { admin: TEST_ADMIN, keysDir: keys, rpcUrl: fresh.rpcUrl, allowLocalTest: true, demoCreator: true });
      expect(again.accounts.created).toEqual([]);
      expect(again.demoCreator).toBeDefined();
      // it was cut off after (nearly) every send, including inside the demo creator's three steps and the multi-send allowance steps
      expect(runs).toBeGreaterThan(25);
      for (const step of ["core.claim_daily(demo)", "calls.create_stream(demo creator)", "vaults.set_allowance(oracle -> onair_markets)", "coins.init_config"]) expect(failedAt.some((l) => l.includes(step)), `cut off in ${step}; cut at: ${[...new Set(failedAt)].join(" | ")}`).toBe(true);
    } finally { fresh.stop(); }
  });

  it("--real-pool (off by default) stakes the Real resolver pool with generated keys and posts the house's Real bond; a re-run adds nothing", { timeout: 300_000 }, async () => {
    const keys = join(dir, "keys"); // the same ops key directory the first run filled
    const out = join(dir, "bootstrap-real.json");
    // two resolvers keep the test small (the CLI default is ten); the option object is the same one the flag fills
    const r = await bootstrapDevnet(client, { admin: TEST_ADMIN, keysDir: keys, rpcUrl: val.rpcUrl, allowLocalTest: true, realPool: { resolvers: 2, houseBondSol: 1 } });
    writeFileSync(out, JSON.stringify(r));
    expect(Object.keys(r.realPool!)).toEqual(["resolver-real-0", "resolver-real-1"]);
    const reg = await client.account<{ entries: { wallet: string; weight: bigint }[]; total_stake: bigint }>("onair_proof", await client.pdas.proof.registryReal(), "ResolverRegistry");
    expect(reg!.entries).toHaveLength(2);
    expect(BigInt(reg!.total_stake)).toBe(1_000_000_000n);
    const c = await client.account<{ bond: (string | bigint)[] }>("onair_core", r.houseCreator, "Creator");
    expect(BigInt(c!.bond[1]!)).toBe(1_000_000_000n);
    for (const f of readdirSync(keys).filter((n) => n.startsWith("resolver-real-"))) expect(statSync(join(keys, f)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(r)).not.toMatch(/secret|\[\d+,\d+,\d+/);
    const again = await bootstrapDevnet(client, { admin: TEST_ADMIN, keysDir: keys, rpcUrl: val.rpcUrl, allowLocalTest: true, realPool: { resolvers: 2, houseBondSol: 1 } });
    expect(again.accounts.created).toEqual([]);
  });

  it("--seed-markets (off by default) fills the Oracle and Tempo vaults, opens the house market and perp and stakes three Play resolvers; a re-run creates nothing", { timeout: 600_000 }, async () => {
    const keys = join(dir, "keys");
    const r = await bootstrapDevnet(client, { admin: TEST_ADMIN, keysDir: keys, rpcUrl: val.rpcUrl, allowLocalTest: true, seedMarkets: true });
    expect(r.seeded!.skipped).toEqual([]);
    expect(r.seeded!.vaultDepositDone).toEqual({ oracle: r.vaults.oracle, tempo: r.vaults.tempo });
    for (const [vid, cap] of [["oracle", 2_000n], ["tempo", 1_500n]] as const) {
      const v = await client.account<{ free: bigint; reserved: bigint; outstanding: bigint; deployed: bigint }>("quorum_vaults", r.vaults[vid]!, "Vault");
      expect(BigInt(v!.free) + BigInt(v!.reserved) + BigInt(v!.outstanding) + BigInt(v!.deployed)).toBeGreaterThanOrEqual(cap * 1_000_000n);
    }
    const link = await client.account<{ stream: string; is_house: boolean }>("onair_markets", r.seeded!.market!.link, "MarketLink");
    expect(link!.stream).toBe(r.houseStreams.botball);
    expect(await client.fetchRaw(r.seeded!.perp!.address)).not.toBeNull();
    const reg = await client.account<{ entries: { wallet: string }[] }>("onair_proof", await client.pdas.proof.registry(), "ResolverRegistry");
    expect(reg!.entries.map((e) => e.wallet).sort()).toEqual(Object.values(r.seeded!.resolvers!).sort());
    for (const f of readdirSync(keys).filter((n) => n.startsWith("resolver-play-"))) expect(statSync(join(keys, f)).mode & 0o777).toBe(0o600);
    const again = await bootstrapDevnet(client, { admin: TEST_ADMIN, keysDir: keys, rpcUrl: val.rpcUrl, allowLocalTest: true, seedMarkets: true });
    expect(again.accounts.created).toEqual([]);
    expect(again.seeded!.market!.link).toBe(r.seeded!.market!.link);
  });

});
