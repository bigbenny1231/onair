// Audit verify-house: OFF-HOUSE-KEEPERS-4 / -9 / -10 / -14. Asserts CORRECT behaviour (fails today).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bytesToHex, lockRound, verify } from "@onair/house-sim";
import { loadConfig } from "../src/config.ts";
import { LoggingChainAdapter, loadFeedSigner } from "../src/infra.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const repo = resolve(import.meta.dirname, "../../..");
const compose = readFileSync(resolve(repo, "deploy/docker-compose.yml"), "utf8");
const block = (name: string) => {
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|\\n# |$)`).exec(compose);
  return m?.[1] ?? "";
};

describe("OFF-HOUSE-KEEPERS-10", () => {
  it("BEACON_MODE=local with a mainnet RPC is refused", () => {
    expect(() => loadConfig({ BEACON_MODE: "local", CHAIN_ADAPTER: "solana", SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" })).toThrow(/LOCAL TEST BEACON/);
  });
  it("BEACON_MODE=local is accepted on a loopback validator, or when the cluster is declared localnet", () => {
    expect(loadConfig({ BEACON_MODE: "local", CHAIN_ADAPTER: "solana", SOLANA_RPC_URL: "http://127.0.0.1:8899" }).beaconMode).toBe("local");
    expect(loadConfig({ BEACON_MODE: "local", CHAIN_ADAPTER: "solana", SOLANA_RPC_URL: "http://validator:8899", ONAIR_CLUSTER: "localnet" }).beaconMode).toBe("local");
    expect(() => loadConfig({ BEACON_MODE: "local", CHAIN_ADAPTER: "solana", SOLANA_RPC_URL: "http://validator:8899" })).toThrow();
    expect(loadConfig({ BEACON_MODE: "local" }).beaconMode).toBe("local"); // offline logging run
  });
  it("the Solana adapter refuses an in-memory feed key", () => {
    expect(() => loadFeedSigner({ CHAIN_ADAPTER: "solana" }, () => undefined)).toThrow(/HOUSE_FEED_KEY_FILE/);
  });
});

describe("OFF-HOUSE-KEEPERS-9", () => {
  const hr = block("house-runner");
  it("house-runner block is found", () => expect(hr.length).toBeGreaterThan(200));
  it("house-runner has a Dockerfile (compose builds ../services/house-runner)", () => {
    expect(existsSync(resolve(repo, "services/house-runner/Dockerfile"))).toBe(true);
  });
  it("compose passes the gateway env names the runner reads", () => {
    expect(hr).toMatch(/AI_GATEWAY_URL/);
    expect(hr).toMatch(/AI_GATEWAY_TOKEN/);
  });
  it("compose sets PUBLIC_BASE_URL", () => expect(hr).toMatch(/PUBLIC_BASE_URL/));
  it("compose persists DATA_DIR on a volume", () => expect(hr).toMatch(/DATA_DIR|\/data/));
  it("Caddy strips /live so the runner's root routes resolve", () => {
    const caddy = readFileSync(resolve(repo, "deploy/Caddyfile"), "utf8");
    expect(caddy).toMatch(/handle_path \/live\/\*/);
  });
});

describe("OFF-HOUSE-KEEPERS-14", () => {
  it("keeper block is found", () => expect(block("keeper").length).toBeGreaterThan(50));
  it("keeper service does not mount the whole keys directory", () => {
    expect(block("keeper")).not.toMatch(/\.\/keys:\/keys/);
  });
});

describe("OFF-HOUSE-KEEPERS-4", () => {
  it("the drand round (and so the window) comes from the chain's lock_at, whatever lag the open tx had: no mismatch in any window", async () => {
    // A chain whose open_call lands 0.4-2.0 s after the runner's clock and takes lock_at from whole-second block time.
    let n = 0;
    const lags = [400, 800, 1200, 1600, 2000];
    const chain = new LoggingChainAdapter();
    const openLog: { lockAtMs: number }[] = [];
    const wrapped = Object.create(chain) as LoggingChainAdapter;
    wrapped.openCall = async (a) => {
      await chain.openCall(a);
      const lag = lags[n++ % lags.length]!;
      const res = { lockAtMs: (Math.floor((a.openAtMs + lag) / 1000) + 12) * 1000 };
      openLog.push(res);
      return res;
    };
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain: wrapped } });
    await env.runUntil(T0 + 200_000);
    const locks = env.events.filter((e) => e.type === "phase" && e.phase === "lock");
    expect(locks.length).toBeGreaterThanOrEqual(4);
    locks.forEach((l, i) => {
      expect(l.lockAtMs).toBe(openLog[i]!.lockAtMs);
      expect(l.drandRound).toBe(lockRound(testBeacon.chain, openLog[i]!.lockAtMs));
    });
    // Every played window's bundle verifies against that round.
    const verdicts = env.of("verdict", "hilo").filter((v) => v.outcome !== "VOID");
    expect(verdicts.length).toBeGreaterThanOrEqual(3);
    for (const v of verdicts) {
      const b = JSON.parse(readFileSync(resolve(env.dataDir, "bundles", "hilo", `${v.windowId}.json`), "utf8"));
      expect(b.open.lockAtMs).toBe(openLog[(v.windowId as number) - 1]!.lockAtMs);
      const r = await verify(b, { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey) });
      expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    }
  }, 120_000);
});
