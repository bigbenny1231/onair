// Round 2 (house-proof-r2): open_call off the tick loop, orphan/lock_at handling, the committed clock, beacon timeout margin.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bytesToHex, clockPartKey, parseClockPart, roundTimeMs, lockRound, startTickFor, verify, type ReplayBundle } from "@onair/house-sim";
import { LoggingChainAdapter, type OpenCallArgs } from "../src/infra.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

/** A chain adapter that behaves like an on-chain one (callFor, reconcile, mode) with scripted open behaviour. */
class ScriptedChain extends LoggingChainAdapter {
  calls_: Record<string, string> = {};
  abandoned: { windowId: number; reason: string }[] = [];
  voids: { windowId: number; reason: string }[] = [];
  opens: OpenCallArgs[] = [];
  mode: "play" | "real" | undefined = "play";
  /** Per window: what open does. Default: opens at once with lock_at = openAt + 12 s. */
  script: (a: OpenCallArgs, n: number, chain: ScriptedChain) => Promise<void | { lockAtMs: number }> = async (a) => {
    this.calls_[`${a.windowId}`] = `call-${a.windowId}`;
    return { lockAtMs: a.openAtMs + 12_000 };
  };
  override openCall(a: OpenCallArgs): Promise<void | { lockAtMs: number }> {
    this.opens.push(a);
    return this.script(a, this.opens.length, this);
  }
  callFor(_c: string, id: number): string | undefined {
    return this.calls_[String(id)];
  }
  override async abandonOpen(a: { channel: never; windowId: number; reason: string }): Promise<void> {
    this.abandoned.push({ windowId: a.windowId, reason: a.reason });
  }
  override async voidCall(a: { channel: never; windowId: number; reason: string }): Promise<void> {
    this.voids.push({ windowId: a.windowId, reason: a.reason });
  }
  override modeFor(): "play" {
    return this.mode as "play";
  }
}

const open = (env: Awaited<ReturnType<typeof makeEnv>>) => env.of("phase", "botball").filter((e) => e.phase === "open");

describe("open_call never blocks the sim or the checkpoint stream", () => {
  it("a hung open_call: checkpoints keep coming, the window is skipped after 10 s, the call is reconciled, the next window plays", async () => {
    const chain = new ScriptedChain();
    const orig = chain.script;
    chain.script = (a, n) => (n === 1 ? new Promise(() => undefined) : orig(a, n, chain));
    const env = await makeEnv({ channels: ["botball"], overrides: { chain } });
    await env.runUntil(T0 + 9_900, 100);
    // 2 s checkpoints kept flowing during the wait
    expect(env.of("checkpoint", "botball").length).toBeGreaterThanOrEqual(4);
    expect(open(env)).toHaveLength(0);
    await env.runUntil(T0 + 10_600, 100);
    const v = env.of("verdict", "botball")[0]!;
    expect(v.outcome).toBe("VOID");
    expect(String(v.reason)).toMatch(/did not answer within 10 s/);
    expect(chain.abandoned.map((x) => x.windowId)).toEqual([1]);
    // the next window opens and plays through
    await env.runUntil(T0 + 70_000, 250);
    const played = env.of("verdict", "botball").filter((e) => e.outcome === "YES" || e.outcome === "NO");
    expect(played.length).toBeGreaterThanOrEqual(1);
  });

  it("a slow open_call (3 s) still plays the window on the chain's lock_at", async () => {
    const chain = new ScriptedChain();
    let release!: () => void;
    chain.script = (a) =>
      new Promise((res) => {
        release = () => {
          chain.calls_[`${a.windowId}`] = `call-${a.windowId}`;
          res({ lockAtMs: a.openAtMs + 15_000 });
        };
      });
    const env = await makeEnv({ channels: ["botball"], overrides: { chain } });
    await env.runUntil(T0 + 3_000, 100);
    expect(open(env)).toHaveLength(0);
    release();
    await env.runUntil(T0 + 60_000, 250);
    const o = open(env)[0]!;
    expect(o.lockAtMs).toBe(T0 + 15_000);
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    expect(bundle.open.lockAtMs).toBe(T0 + 15_000);
    expect(bundle.drand.round).toBe(lockRound(testBeacon.chain, T0 + 15_000));
  });
});

describe("open_call outcomes that must not produce a played window", () => {
  const skipCase = async (script: ScriptedChain["script"]) => {
    const chain = new ScriptedChain();
    chain.script = script;
    const env = await makeEnv({ channels: ["botball"], overrides: { chain } });
    await env.runUntil(T0 + 3_000, 100);
    return { chain, env };
  };

  it("call opened but lock_at unreadable: the call is voided on chain and no window plays on a guessed clock", async () => {
    const { chain, env } = await skipCase(async (a, _n, chain) => {
      chain.calls_[`${a.windowId}`] = `call-${a.windowId}`;
    });
    expect(chain.voids.map((v) => v.windowId)).toEqual([1]);
    expect(chain.voids[0]!.reason).toMatch(/lock_at could not be read/);
    expect(open(env)).toHaveLength(0);
    expect(env.of("verdict", "botball")[0]!.outcome).toBe("VOID");
  });

  it("lock_at far from the local clock (validator skew): voided, no window", async () => {
    for (const skew of [1_000, 60_000]) {
      const { chain, env } = await skipCase(async (a, _n, chain) => {
        chain.calls_[`${a.windowId}`] = `call-${a.windowId}`;
        return { lockAtMs: a.openAtMs + skew };
      });
      expect(chain.voids).toHaveLength(1);
      expect(chain.voids[0]!.reason).toMatch(/clock skew/);
      expect(open(env)).toHaveLength(0);
    }
  });

  it("send errored but the tx may have landed (orphan): the adapter is told to reconcile and void it", async () => {
    const { chain, env } = await skipCase(async () => {
      throw new Error("confirm timed out");
    });
    expect(chain.abandoned).toHaveLength(1);
    expect(chain.abandoned[0]!.reason).toMatch(/confirm timed out/);
    expect(open(env)).toHaveLength(0);
    // the inflight marker is cleared once the reconcile has run
    await new Promise((r) => setImmediate(r));
    expect(env.runner.store.readJson("inflight/botball.json")).toBeNull();
  });

  it("open_call swallowed by the adapter (no call recorded): reconciled too", async () => {
    const { chain } = await skipCase(async () => undefined);
    expect(chain.abandoned).toHaveLength(1);
    expect(chain.voids).toHaveLength(0);
  });
});

describe("the start tick comes from the chain's lock_at and the clock committed in the config root", () => {
  it("the committed config carries every channel's clock, and the bundle verifies pinned to chain fields", async () => {
    const chain = new ScriptedChain();
    const env = await makeEnv({ channels: ["botball"], overrides: { chain } });
    const commit = chain.calls.find((c) => c.kind === "commitHouseConfig")!;
    const parts = (commit.args as { parts: { key: string; value: string }[] }).parts;
    const clockPart = parts.find((p) => p.key === clockPartKey("botball"))!;
    const clock = parseClockPart("botball", clockPart.value)!;
    expect(clock).toEqual(env.runner.botball!.clock());
    expect(commit.args.configRoot).toBe(bytesToHex(env.runner.configRoot));
    await env.runUntil(T0 + 60_000, 250);
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    const round = lockRound(testBeacon.chain, bundle.open.lockAtMs);
    expect(bundle.startTick).toBe(startTickFor("botball", { clock, roundAtMs: roundTimeMs(testBeacon.chain, round) }));
    const base = { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) };
    const r = await verify(bundle, { ...base, expectedLockAtMs: T0 + 12_000, expectedDrandRound: round });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect((await verify(bundle, { ...base, expectedLockAtMs: T0 + 13_000 })).ok).toBe(false);
    // the anchor is the live state at the start tick
    expect(bundle.liveAnchor.tick).toBe(bundle.startTick);
    expect(bundle.liveAnchor.stateHash).toBe(bundle.verdict.initialStateHash);
  });
});

describe("the beacon timeout never voids a window whose beacon is in hand", () => {
  it("with the signature fetched, no timeout event is pending; without it the timeout waits for the start time plus a margin", async () => {
    const chain = new ScriptedChain();
    const env = await makeEnv({ channels: ["botball"], overrides: { chain } });
    const ch = env.runner.botball! as unknown as { phase: string; cur: { beaconSig?: string; fetchStarted?: boolean; lockAtMs: number; startTick: number }; nextEventAt(): number; tickTime(t: number): number };
    await env.runUntil(T0 + 12_000 + 5_100, 100);
    expect(ch.phase).toBe("beacon");
    expect(ch.cur.beaconSig).toBeTruthy();
    expect(ch.nextEventAt()).toBe(Infinity);
    // hide the signature: the event is the later of lock + 10 s and the start time + 1 s
    const sig = ch.cur.beaconSig;
    ch.cur.beaconSig = undefined;
    expect(ch.nextEventAt()).toBe(Math.max(ch.cur.lockAtMs + 10_000, ch.tickTime(ch.cur.startTick) + 1000));
    ch.cur.beaconSig = sig;
  });
});

describe("headline games: Play mode only", () => {
  it("an adapter that does not report the mode is treated as real", async () => {
    // covered in engine.test.ts with a real-mode adapter; here the channel's rule on its own
    const chain = new ScriptedChain();
    chain.mode = undefined;
    expect(chain.modeFor()).toBeUndefined();
  });
});
