import { describe, expect, it } from "vitest";
import { BEACON_MIN_DELAY_MS, lockRound, OPEN_MS, QUICKNET } from "@onair/house-sim";
import { alignOpenToRound, ChainClock } from "../src/infra.ts";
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

  it("aligns an open so a lock taken a little earlier or later in whole seconds still fixes the same round", () => {
    for (let at = 1_800_000_000_000; at < 1_800_000_000_000 + 6_000; at += 97) {
      const t = alignOpenToRound(QUICKNET, at);
      expect(t).toBeGreaterThanOrEqual(at);
      expect(t - at).toBeLessThan(QUICKNET.period * 1000);
      expect(alignOpenToRound(QUICKNET, t)).toBe(t); // stable once reached
      const lock = t + OPEN_MS;
      const round = lockRound(QUICKNET, lock);
      // the chain takes lock_at from its whole-second clock when open_call lands: the runner's clock runs up to
      // 0.2 s ahead of the chain's, and the transaction lands up to 1.2 s after the open
      for (const e of [-200, 0, 400, 800, 1_200]) expect(lockRound(QUICKNET, Math.floor((lock + e) / 1000) * 1000)).toBe(round);
      expect(BEACON_MIN_DELAY_MS).toBe(2_000);
    }
  });
});
