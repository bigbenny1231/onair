import { describe, expect, it } from "vitest";
import { ChainClock } from "../src/infra.ts";
import { loadConfig } from "../src/config.ts";

describe("ChainClock (HOUSE_CLOCK=chain)", () => {
  it("converges on a lagging validator clock and never goes backwards", async () => {
    let wall = 1_800_000_000_000;
    const lag = 1_700; // the test validator runs 1.7 s behind wall time
    const clock = new ChainClock(async () => { wall += 3; return Math.floor((wall - lag) / 1000); }, () => wall);
    let prev = clock.now();
    for (let i = 0; i < 60; i++) {
      await clock.sample();
      wall += 137; // samples land at different fractions of a second
      const n = clock.now();
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
    expect(Math.abs(clock.offsetMs + lag)).toBeLessThan(400);
  });

  it("slews instead of jumping once calibrated", async () => {
    let wall = 1_800_000_000_000;
    let lag = 1_000;
    const clock = new ChainClock(async () => Math.floor((wall - lag) / 1000), () => wall);
    for (let i = 0; i < 30; i++) { await clock.sample(); wall += 211; }
    const before = clock.offsetMs;
    lag = 0; // the validator catches up
    await clock.sample();
    expect(clock.offsetMs - before).toBeLessThanOrEqual(100);
  });

  it("is only allowed with the local beacon on a Solana validator", () => {
    const base = { HOUSE_CLOCK: "chain", BEACON_MODE: "local", CHAIN_ADAPTER: "solana", SOLANA_RPC_URL: "http://127.0.0.1:8899" };
    expect(loadConfig(base as NodeJS.ProcessEnv).clock).toBe("chain");
    expect(() => loadConfig({ ...base, BEACON_MODE: "drand" } as NodeJS.ProcessEnv)).toThrow(/HOUSE_CLOCK=chain/);
    expect(loadConfig({} as NodeJS.ProcessEnv).clock).toBe("system");
  });
});
