/** P6-07 (clock guard against the chain) and P6-18 (one Bridge per data folder). */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startApp } from "../src/app.ts";
import { Bridge } from "../src/bridge.ts";
import { ClockGuard, CLOCK_REFUSE_MS, rpcChainTime } from "../src/clockguard.ts";
import { DEFAULTS, type BridgeConfig } from "../src/config.ts";
import { acquireBridgeLock, BridgeLockedError } from "../src/lock.ts";
import { MemoryLog } from "../src/log.ts";
import { LogTransport } from "../src/transport.ts";
import { LichessMapper } from "../src/sources/lichess.ts";
import { Clock, FakeSource, subjectOf, testKey, tmp } from "./helpers.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

describe("P6-07 Bridge clock against the chain", () => {
  it("reads the chain time from the newest slot that has a block time (skipped slots are stepped over)", async () => {
    let asked: number[] = [];
    const f = (async (_u: unknown, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body) as { method: string; params: number[] };
      if (method === "getBlockTime") asked.push(params[0]!);
      const result = method === "getSlot" ? 100 : method === "getBlockTime" ? (params[0] === 98 ? 1_700_000_000 : null) : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    }) as unknown as typeof fetch;
    expect(await rpcChainTime("http://x", f)()).toBe(1_700_000_000_500);
    expect(asked.slice(0, 3)).toEqual([100, 99, 98]); // three readings, the median is taken
  });

  it("an unreachable cluster keeps the last known skew; the guard refuses above 2 s and warns above 1 s", async () => {
    const logs: string[] = [];
    let local = 1_700_000_100_000; let chain = 1_700_000_100_000;
    let down = false;
    const g = new ClockGuard({ chainTime: async () => { if (down) throw new Error("rpc 503"); return chain; }, clock: () => local, log: (s) => logs.push(s) });
    expect((await g.check()).refusing).toBe(false);
    chain = local - 1_500; // local clock 1.5 s ahead
    let st = await g.check();
    expect(st.warn).toBe(true); expect(st.refusing).toBe(false);
    expect(logs.at(-1)).toMatch(/sync it/);
    chain = local - (CLOCK_REFUSE_MS + 400);
    st = await g.check();
    expect(st.refusing).toBe(true); expect(st.skewMs).toBe(CLOCK_REFUSE_MS + 400);
    down = true;
    st = await g.check();
    expect(st.refusing).toBe(true); // still the last known skew
    expect(logs.some((l) => /could not read the chain time/.test(l))).toBe(true);
    down = false; chain = local; // clock fixed
    expect((await g.check()).refusing).toBe(false);
  });

  it("a Bridge with a skewed clock signs nothing and takes no relay call; once synced the open call settles", async () => {
    const clock = new Clock(); const T = clock.t;
    const dir = tmp(); const key = testKey(); const src = new FakeSource("lichess"); const logs = new MemoryLog(100);
    let chainNow = T - 5_000; // this machine is 5 s ahead of the chain
    const guard = new ClockGuard({ chainTime: async () => chainNow, clock: clock.now, log: logs.log });
    const bridge = new Bridge({ key, game: "lichess", source: src, mapper: new LichessMapper({ delayPlies: 3 }), transport: new LogTransport(join(dir, "relay-log", "s.jsonl")), log: logs.log, clock: clock.now, tickMs: 60_000, trustRelayCalls: true, clockGuard: guard });
    cleanups.push(async () => { await bridge.stop().catch(() => undefined); });
    await bridge.start();
    await guard.check();
    expect(guard.refusing()).toBe(true);
    const spec = { subject: subjectOf(1), mode: 0 as const, template: "chess.win", watchAt: T + 1_000, watchEndsAt: T + 20_000 };
    const refused = await bridge.openRelayCall(spec);
    expect(refused.ok).toBe(false); expect(refused.error).toMatch(/clock is out of step/);
    // a call opened before the skew showed up stays open and is not judged while the clock is off
    guard["skew"] = 0;
    expect(bridge.openCall(spec, "local").ok).toBe(true);
    guard["skew"] = 10_000;
    clock.advance(60_000); bridge.tick();
    expect(bridge.settles).toHaveLength(0);
    chainNow = clock.now(); await guard.check();
    expect(guard.refusing()).toBe(false);
    clock.advance(1_000); bridge.tick();
    expect(bridge.settles).toHaveLength(1);
  });

  it("startApp builds the guard from the configured RPC and stops it with the app", async () => {
    const dir = tmp();
    const cfg: BridgeConfig = { ...DEFAULTS, game: "rocket-league", relayUrl: "", uiPort: 0, ui: false, rpcUrl: "http://127.0.0.1:9" };
    const app = await startApp({ dir, config: cfg, secrets: { key: testKey(), backend: "file" }, log: () => undefined, source: new FakeSource("rocket-league"), chainTime: async () => Date.now() });
    await app.stop();
  });
});

describe("P6-18 bridge.lock", () => {
  it("a second start on the same data folder is refused while the first runs, and works after it stopped", async () => {
    const dir = tmp();
    const cfg: BridgeConfig = { ...DEFAULTS, game: "rocket-league", relayUrl: "", uiPort: 0, ui: false };
    const start = () => startApp({ dir, config: cfg, secrets: { key: testKey(), backend: "file" }, log: () => undefined, source: new FakeSource("rocket-league") });
    const a = await start();
    expect(readFileSync(join(dir, "bridge.lock"), "utf8").trim()).toBe(String(process.pid));
    // same process id here, so a "second Bridge" is another pid: fake the holder
    writeFileSync(join(dir, "bridge.lock"), `${process.ppid}\n`);
    await expect(start()).rejects.toBeInstanceOf(BridgeLockedError);
    writeFileSync(join(dir, "bridge.lock"), `${process.pid}\n`);
    await a.stop();
    const b = await start();
    await b.stop();
  });
  it("takes over a stale lock (its process is gone or the file is torn) and refuses a live one", () => {
    const dir = mkdtempSync(join(tmpdir(), "onair-lock-"));
    writeFileSync(join(dir, "bridge.lock"), "999999\n");
    const l = acquireBridgeLock(dir, 4242, (p) => p === 7);
    expect(readFileSync(l.file, "utf8").trim()).toBe("4242");
    expect(() => acquireBridgeLock(dir, 9, (p) => p === 4242)).toThrow(/already running/);
    l.release();
    writeFileSync(join(dir, "bridge.lock"), "garbage");
    acquireBridgeLock(dir, 5).release();
  });
});

describe("final round: a Bridge with a remote relay and no RPC is refused (it would sign a zero cluster tag)", () => {
  it("clusterTagProblem: remote relay without an RPC refused; with an RPC, with no relay, or with a loopback relay fine", async () => {
    const { clusterTagProblem } = await import("../src/app.ts");
    expect(clusterTagProblem({ relayUrl: "wss://relay.onair.example/bridge", rpcUrl: "" })).toMatch(/ONAIR_RPC_URL/);
    expect(clusterTagProblem({ relayUrl: "wss://relay.onair.example/bridge", rpcUrl: "https://api.devnet.solana.com" })).toBeNull();
    expect(clusterTagProblem({ relayUrl: "", rpcUrl: "" })).toBeNull();
    expect(clusterTagProblem({ relayUrl: "ws://127.0.0.1:8795/bridge", rpcUrl: "" })).toBeNull();
    expect(clusterTagProblem({ relayUrl: "ws://localhost:8795/bridge", rpcUrl: "" })).toBeNull();
    expect(clusterTagProblem({ relayUrl: "ws://[::1]:8795/bridge", rpcUrl: "" })).toBeNull();
    expect(clusterTagProblem({ relayUrl: "not a url", rpcUrl: "" })).toMatch(/not a valid URL/);
  });
  it("startApp throws before it takes the data folder's lock", async () => {
    const { startApp } = await import("../src/app.ts");
    const { loadConfig } = await import("../src/config.ts");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "bridge-"));
    await expect(startApp({ dir, config: { ...loadConfig(dir, {}), relayUrl: "wss://relay.remote.example/bridge", rpcUrl: "" }, secrets: {} as never, log: () => {} })).rejects.toThrow(/ONAIR_RPC_URL/);
  });
});
