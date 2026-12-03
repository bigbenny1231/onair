import { describe, expect, it } from "vitest";
import { IDLS } from "../src/chain/idls.ts";
import { stopDrainMs } from "../src/config.ts";
import { LoggingChainAdapter } from "../src/infra.ts";
import { chainErrorName } from "../src/rpc-stats.ts";
import { makeEnv, T0 } from "./helpers.ts";

/** Sleeps by advancing the manual clock, so a drain waits in fake time. */
const sleepIn = (env: Awaited<ReturnType<typeof makeEnv>>) => (ms: number) => env.runUntil(env.clock.now() + ms);

describe("graceful stop: the open windows settle, no new window opens", () => {
  it("no window opens after the stop; the window already open runs to its verdict before the stop resolves", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    await env.runUntil(T0 + 1_000);
    expect(env.runner.hilo!.phase).toBe("open");
    const result = await env.runner.drainAndStop(120_000, sleepIn(env));
    expect(result).toBe("drained");
    const verdicts = env.of("verdict", "hilo");
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.outcome).not.toBe("VOID");
    expect(env.of("phase", "hilo").filter((e) => e.phase === "open")).toHaveLength(1);
    expect(env.runner.stopped).toBe(true);
    expect(env.clock.now()).toBeLessThan(T0 + 60_000);
  });

  it("a stop with nothing open resolves at once and opens nothing", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    const result = await env.runner.drainAndStop(75_000, sleepIn(env));
    expect(result).toBe("drained");
    expect(env.clock.now()).toBe(T0);
    expect(env.of("phase", "hilo")).toHaveLength(0);
  });

  it("the cap is respected: a window still open when it passes is left, and the runner stops", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    await env.runUntil(T0 + 1_000);
    const started = env.clock.now();
    const result = await env.runner.drainAndStop(1_000, sleepIn(env));
    expect(result).toBe("capped");
    expect(env.clock.now() - started).toBeGreaterThanOrEqual(1_000);
    expect(env.clock.now() - started).toBeLessThan(1_300);
    expect(env.runner.stopped).toBe(true);
    expect(env.of("verdict", "hilo")).toHaveLength(0);
  });

  it("the status shows the drain", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    expect(env.runner.hello().draining).toBe(false);
    const pending = env.runner.drainAndStop(75_000, sleepIn(env));
    expect((env.runner.hilo!.status() as { draining: boolean }).draining).toBe(true);
    expect(env.runner.hello().draining).toBe(true);
    await pending;
  });

  it("STOP_DRAIN_MS defaults to 110 s, is capped at 120 s and must be a sane number of milliseconds", () => {
    expect(stopDrainMs(undefined)).toBe(110_000);
    expect(stopDrainMs("60000")).toBe(60_000);
    expect(stopDrainMs("120000")).toBe(120_000);
    expect(() => stopDrainMs("130000")).toThrow(/STOP_DRAIN_MS/);
    expect(() => stopDrainMs("soon")).toThrow(/STOP_DRAIN_MS/);
  });
});

/** An open_call the chain refuses with the void-rate limit (HouseVoidRate, 0x17a2 = 6050 in onair_calls). */
class VoidRateChain extends LoggingChainAdapter {
  private readonly voidRec: { voidBits: number; lastVoidAt: number } | null;
  constructor(voidRec: { voidBits: number; lastVoidAt: number } | null) {
    super();
    this.voidRec = voidRec;
  }
  openCall(): Promise<void> {
    return Promise.reject(new Error(`Solana error #-32002; Transaction simulation failed.\nProgram ${IDLS.onair_calls.address} failed: custom program error: 0x17a2`));
  }
  voidRecord(): Promise<{ voidBits: number; lastVoidAt: number } | null> {
    return Promise.resolve(this.voidRec);
  }
}

describe("chain void limit: decoded, and opening pauses instead of voiding every few seconds", () => {
  it("names the chain's error, and decodes it from the program's custom error number", () => {
    expect(chainErrorName("Error Code: HouseVoidRate. Error Number: 6050")).toBe("HouseVoidRate");
    expect(chainErrorName(`Program ${IDLS.onair_calls.address} failed: custom program error: 0x17a2`)).toBe("HouseVoidRate");
    // another program's custom error is not read against the house's IDL
    expect(chainErrorName("Program 7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79 failed: custom program error: 0x17a2")).toBeNull();
    expect(chainErrorName("fetch failed: ECONNRESET")).toBeNull();
  });

  it("reads the stream's void record before the first open: at its limit, nothing opens and nothing is voided", async () => {
    const lastVoidAt = T0 / 1000 + 10;
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain: new VoidRateChain({ voidBits: 0b111, lastVoidAt }) } });
    await env.runUntil(T0 + 120_000);
    expect(env.of("verdict", "hilo")).toHaveLength(0);
    expect(env.of("phase", "hilo")).toHaveLength(0);
    expect(env.runner.hilo!.status()).toMatchObject({ paused: { reason: "chain void limit", until: lastVoidAt * 1000 + 3_600_000 } });
  });

  it("pauses until the stream's cooloff ends (last void + 3600 s), with one void for the refused window and none during the pause", async () => {
    const lastVoidAt = T0 / 1000 + 10;
    // The record is unreadable at the pre-check and shows the limit when the refusal asks for it.
    const chain = new VoidRateChain({ voidBits: 0b111, lastVoidAt });
    let reads = 0;
    chain.voidRecord = () => Promise.resolve(++reads === 1 ? null : { voidBits: 0b111, lastVoidAt });
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain } });
    await env.runUntil(T0 + 120_000);
    const voids = env.of("verdict", "hilo");
    expect(voids).toHaveLength(1);
    expect(voids[0]!.reason).toMatch(/open_call failed: HouseVoidRate/);
    expect(env.of("phase", "hilo")).toHaveLength(0);
    expect(env.runner.hilo!.status()).toMatchObject({ paused: { reason: "chain void limit", until: lastVoidAt * 1000 + 3_600_000 } });
  });

  it("without a readable void record, retries every 5 minutes", async () => {
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain: new VoidRateChain(null) } });
    await env.runUntil(T0 + 250_000);
    expect(env.of("verdict", "hilo")).toHaveLength(1);
    await env.runUntil(T0 + 330_000);
    const voids = env.of("verdict", "hilo");
    expect(voids).toHaveLength(2);
    expect(voids.every((v) => /HouseVoidRate/.test(v.reason as string))).toBe(true);
  });
});
