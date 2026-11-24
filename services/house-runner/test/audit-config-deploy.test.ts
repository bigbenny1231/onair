// Audit verify-house: OFF-HOUSE-KEEPERS-4 / -9 / -10 / -14. Asserts CORRECT behaviour (fails today).
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { QUICKNET, lockRound, OPEN_MS } from "@onair/house-sim";
import { loadConfig } from "../src/config.ts";

const repo = resolve(import.meta.dirname, "../../..");
const compose = readFileSync(resolve(repo, "deploy/docker-compose.yml"), "utf8");
const block = (name: string) => {
  const m = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z-]+:\\n|\\n# |$)`).exec(compose);
  return m?.[1] ?? "";
};

describe("OFF-HOUSE-KEEPERS-10", () => {
  it("BEACON_MODE=local with a mainnet RPC is refused", () => {
    expect(() => loadConfig({ BEACON_MODE: "local", CHAIN_ADAPTER: "solana", SOLANA_RPC_URL: "https://api.mainnet-beta.solana.com" })).toThrow();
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
  it("system-clock runner: a 0.4-2.0 s open-tx confirmation lag must not change the drand round for more than 5% of windows", () => {
    let diff = 0, n = 0;
    for (let ms = 0; ms < 3000; ms += 25) for (const lag of [400, 800, 1200, 1600, 2000]) {
      const openAt = 1_764_000_000_000 + ms;
      const runnerRound = lockRound(QUICKNET, openAt + OPEN_MS);
      const chainLockAt = (Math.floor((openAt + lag) / 1000) + 12) * 1000; // open_call: block time (whole s) + OPEN_SECS
      if (lockRound(QUICKNET, chainLockAt) !== runnerRound) diff++;
      n++;
    }
    console.log(`round mismatch ${((100 * diff) / n).toFixed(1)}%`);
    expect(diff / n).toBeLessThan(0.05);
  });
});
