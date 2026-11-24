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
import { OnairClient } from "../src/chain/onair-client.ts";
import { airdrop } from "../src/dev/local.ts";
import { keypairJson } from "../src/dev/bootstrap.ts";
import { bootstrapDevnet } from "../src/devnet/bootstrap-devnet.ts";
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
  });

  it("the demo creator is added by a later run with the flag", { timeout: 120_000 }, async () => {
    const keys = join(dir, "keys");
    const out = join(dir, "bootstrap3.json");
    run(out, keys, ["--demo-creator"]);
    const c = JSON.parse(readFileSync(out, "utf8"));
    expect(c.accounts.created).toEqual(["core.register_creator(demo)", "calls.create_stream(demo creator)"]);
    expect((await client.fetchRaw(c.demoCreator.stream))?.data.length ?? 0).toBeGreaterThan(0);
  });
});
