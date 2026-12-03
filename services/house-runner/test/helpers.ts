import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalTestBeacon, sha256, signerFromSeed, utf8ToBytes } from "@onair/house-sim";
import { loadConfig, type RunnerConfig } from "../src/config.ts";
import type { FeedEvent } from "../src/channel.ts";
import { LocalBeaconSource, LoggingChainAdapter, ManualClock } from "../src/infra.ts";
import { HouseRunner, type RunnerOverrides } from "../src/runner.ts";

export const seed = (s: string) => sha256(utf8ToBytes(s));
/** 2025-11-24T16:00:00Z, on a quicknet round boundary is irrelevant: lockRound handles any time. */
export const T0 = 1_764_000_000_000;
export const testBeacon = new LocalTestBeacon("house-runner-tests");
export const testSigner = signerFromSeed(seed("house-runner test feed key (test only)"));

export interface TestEnv {
  runner: HouseRunner;
  clock: ManualClock;
  beacon: LocalBeaconSource;
  chain: LoggingChainAdapter;
  events: FeedEvent[];
  dataDir: string;
  /** Advance the manual clock to `until` in `stepMs` steps, letting beacon promises settle. */
  runUntil(until: number, stepMs?: number): Promise<void>;
  of(type: string, channel?: string): FeedEvent[];
}

export async function makeEnv(p: { channels: RunnerConfig["channels"]; dataDir?: string; clockAt?: number; overrides?: RunnerOverrides; cfg?: Partial<RunnerConfig> }): Promise<TestEnv> {
  const dataDir = p.dataDir ?? mkdtempSync(join(tmpdir(), "house-runner-"));
  const clock = new ManualClock(p.clockAt ?? T0);
  const beacon = new LocalBeaconSource(testBeacon, clock);
  const chain = new LoggingChainAdapter();
  const cfg: RunnerConfig = { ...loadConfig({ DATA_DIR: dataDir }), channels: p.channels, port: 0, host: "127.0.0.1", staggerMs: 0, idlePauseMs: 0, ...p.cfg };
  const runner = new HouseRunner(cfg, { clock, beacon, chain, signer: testSigner, gateway: null, log: () => undefined, noServer: true, seed: seed("house-runner tests"), ...p.overrides });
  const events: FeedEvent[] = [];
  runner.onEvent((e) => events.push(e));
  await runner.init();
  const env: TestEnv = {
    runner,
    clock,
    beacon,
    chain,
    events,
    dataDir,
    async runUntil(until, stepMs = 100) {
      while (clock.now() < until) {
        clock.set(Math.min(until, clock.now() + stepMs));
        await runner.advanceAll(clock.now());
        await new Promise((r) => setImmediate(r));
        for (const c of runner.channels) if (c.fatal) throw c.fatal;
      }
    },
    of: (type, channel) => events.filter((e) => e.type === type && (!channel || e.channel === channel)),
  };
  return env;
}
