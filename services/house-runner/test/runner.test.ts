import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BEACON_MAX_DELAY_MS,
  BEACON_MIN_DELAY_MS,
  bytesToHex,
  digest,
  encodeCheckpoint,
  hexToBytes,
  lockRound,
  OPEN_MS,
  roundTimeMs,
  secretHash,
  START_GRACE_MS,
  VERDICT_MS,
  verify,
  verifySig,
  WATCH_MS,
  type ReplayBundle,
} from "@onair/house-sim";
import type { FeedEvent } from "../src/channel.ts";
import { makeEnv, T0, testBeacon, testSigner, type TestEnv } from "./helpers.ts";

const verifyOpts = (configRoot: Uint8Array) => ({ chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(configRoot) });
const phase = (events: FeedEvent[], ch: string, ph: string) => events.filter((e) => e.type === "phase" && e.channel === ch && e.phase === ph);
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("house runner: Botball and Higher or Lower on a manual clock", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await makeEnv({ channels: ["botball", "hilo"] });
    await env.runUntil(T0 + 220_000);
  });

  it("keeps window timing: open 20 s, beacon 2 to 5 s after lock, watch 30 s, verdict 4 s", () => {
    for (const ch of ["botball", "hilo"]) {
      const opens = phase(env.events, ch, "open");
      const locks = phase(env.events, ch, "lock");
      const watches = phase(env.events, ch, "watch");
      const verdicts = env.of("verdict", ch);
      expect(verdicts.length).toBeGreaterThanOrEqual(3);
      for (let i = 0; i < 3; i++) {
        const o = opens[i]!, l = locks[i]!, w = watches[i]!, v = verdicts[i]!;
        expect(l.at).toBe((o.openAtMs as number) + OPEN_MS);
        const wait = (w.at as number) - (l.at as number);
        expect(wait).toBeGreaterThanOrEqual(BEACON_MIN_DELAY_MS);
        // The window starts at the tick fixed at open: START_GRACE_MS after the round lands (to within one tick), never at "beacon arrival".
        expect(wait).toBeLessThanOrEqual(BEACON_MAX_DELAY_MS + START_GRACE_MS + 150);
        expect((w.at as number) >= (l.roundAtMs as number) + START_GRACE_MS - 1000).toBe(true);
        expect(w.startTick).toBe(o.startTick);
        expect(Math.abs((v.at as number) - (w.at as number) - WATCH_MS)).toBeLessThanOrEqual(1);
        expect(Math.abs((opens[i + 1]!.openAtMs as number) - (v.at as number) - VERDICT_MS)).toBeLessThanOrEqual(1);
        expect(v.windowId).toBe(o.windowId);
      }
    }
  });

  it("seals the window secret at open and reveals it at verdict", () => {
    for (const v of env.of("verdict")) {
      const o = env.events.find((e) => e.type === "phase" && e.phase === "open" && e.channel === v.channel && e.windowId === v.windowId)!;
      expect(bytesToHex(secretHash(hexToBytes(v.secret as string)))).toBe(o.secretHash);
    }
    const opens = env.chain.calls.filter((c) => c.kind === "openCall");
    const settles = env.chain.calls.filter((c) => c.kind === "settle");
    expect(opens.length).toBeGreaterThanOrEqual(6);
    expect(settles.length).toBeGreaterThanOrEqual(6);
  });

  it("signs a checkpoint every 2 s on one continuous chain that verifies with the feed key", () => {
    for (const ch of ["botball", "hilo"]) {
      const cks = env.of("checkpoint", ch);
      expect(cks.length).toBeGreaterThan(70);
      let prev: Uint8Array = new Uint8Array(32);
      let prevTick = -1;
      for (const c of cks) {
        const msg = encodeCheckpoint({ channel: ch as "botball", windowId: c.windowId as number, tick: c.tick as number, stateHash: hexToBytes(c.stateHash as string), prevDigest: hexToBytes(c.prevDigest as string) });
        expect(verifySig(testSigner.publicKey, msg, c.sig as string)).toBe(true);
        expect(c.prevDigest).toBe(bytesToHex(prev));
        if (prevTick >= 0) expect((c.tick as number) - prevTick).toBeLessThanOrEqual(ch === "botball" ? 120 : 2);
        prev = digest(msg);
        prevTick = c.tick as number;
      }
    }
  });

  it("writes replay bundles to disk that verify() accepts, with outcomes matching the verdicts", async () => {
    for (const v of env.of("verdict").filter((e) => e.outcome !== "VOID")) {
      const path = join(env.dataDir, "bundles", v.channel, `${v.windowId}.json`);
      expect(existsSync(path)).toBe(true);
      const bundle = JSON.parse(readFileSync(path, "utf8")) as ReplayBundle;
      const opts = { ...verifyOpts(env.runner.configRoot), ...(bundle.question.channel === "hilo" ? { expectedPackRoot: bundle.question.packRoot } : {}) };
      const r = await verify(bundle, opts);
      expect(failed(r), `${v.channel} #${v.windowId}`).toEqual([]);
      expect(r.outcome).toBe(v.outcome);
      expect(bundle.checkpoints).toHaveLength(16);
      // The bundle's first checkpoint links into the live chain the viewers saw.
      const live = env.of("checkpoint", v.channel).find((c) => c.tick === bundle.checkpoints[0]!.tick && c.inWindow);
      expect(live?.sig).toBe(bundle.checkpoints[0]!.sig);
    }
  });

  it("Botball inputs are the coaches' cards, recorded at lock as signed inputs; play-by-play and frames flow", () => {
    const inputs = env.of("input", "botball");
    expect(inputs.length).toBe(2 * env.of("verdict", "botball").length + (env.runner.botball!.phase === "beacon" || env.runner.botball!.phase === "watch" ? 2 : 0));
    for (const i of inputs) expect(i.payload).toMatch(/^card:[a-z_]+$/);
    expect(env.of("coach", "botball").length).toBeGreaterThanOrEqual(3);
    expect(env.runner.botball!.frameBuf.length).toBeGreaterThan(0);
  });

  it("Higher or Lower commits its pack before the first question and reveals answers that match", () => {
    const commit = env.chain.calls.find((c) => c.kind === "commitPack")!;
    const firstOpen = env.chain.calls.findIndex((c) => c.kind === "openCall" && c.args.channel === "hilo");
    expect(env.chain.calls.indexOf(commit)).toBeLessThan(firstOpen);
    const vs = env.of("verdict", "hilo");
    expect(vs.map((v) => (v.reveal as { answer: string }).answer.length > 0)).not.toContain(false);
    expect(env.chain.calls[0]!.kind).toBe("commitHouseConfig");
  });
});

describe("house runner: void and resume", () => {
  it("voids the window when the drand round does not arrive within 10 s, then carries on", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    const round = lockRound(testBeacon.chain, T0 + OPEN_MS);
    env.beacon.failRounds.add(round);
    await env.runUntil(T0 + 90_000);
    const vs = env.of("verdict", "hilo");
    expect(vs[0]!.outcome).toBe("VOID");
    // No beacon in hand at the committed start tick: void right there (the window never slides to a later start).
    const roundAt = roundTimeMs(testBeacon.chain, round);
    expect(Math.abs((vs[0]!.at as number) - (roundAt + START_GRACE_MS))).toBeLessThanOrEqual(1000);
    expect(vs[0]!.advisory).toBe(true);
    expect(env.chain.calls.filter((c) => c.kind === "voidCall")).toHaveLength(1);
    expect(existsSync(join(env.dataDir, "bundles", "hilo", "1.json"))).toBe(false);
    const open2 = phase(env.events, "hilo", "open")[1]!;
    expect(open2.windowId).toBe(2);
    expect(open2.openAtMs).toBe((vs[0]!.at as number) + VERDICT_MS);
    expect(vs[1]!.outcome).not.toBe("VOID");
    // The voided question is skipped; its answer is never revealed.
    expect((phase(env.events, "hilo", "open")[1]!.question as { id: number }).id).toBe(1);
  });

  it("resumes from the last committed window after a crash and voids the window that was open", async () => {
    const a = await makeEnv({ channels: ["botball", "hilo"] });
    // Window 1 settles at about T0+56..59 s; window 2 opens 4 s later. Crash a few seconds into window 2's open phase.
    await a.runUntil(T0 + 68_000);
    expect(a.of("verdict", "botball")).toHaveLength(1);
    expect(a.runner.botball!.phase).toBe("open");
    const saved = JSON.parse(readFileSync(join(a.dataDir, "state", "botball.json"), "utf8")) as { checkpointPrev: string; sim: { snapshot: { game: { tick: number } } } };
    const savedTick = saved.sim.snapshot.game.tick;
    const savedCk = saved.checkpointPrev;
    await a.runner.stop();

    const b = await makeEnv({ channels: ["botball", "hilo"], dataDir: a.dataDir, clockAt: T0 + 78_000 });
    const voids = b.chain.calls.filter((c) => c.kind === "voidCall");
    expect(voids.map((v) => [v.args.channel, v.args.windowId])).toEqual([
      ["botball", 2],
      ["hilo", 2],
    ]);
    expect(b.runner.botball!.simTick()).toBe(savedTick);
    expect(b.runner.botball!.nextWindowId).toBe(3);
    await b.runUntil(T0 + 78_000 + 63_000);
    const v3 = b.of("verdict", "botball").find((v) => v.windowId === 3)!;
    expect(v3.outcome === "YES" || v3.outcome === "NO").toBe(true);
    expect(b.of("checkpoint", "botball")[0]!.prevDigest).toBe(savedCk);
    const bundle = JSON.parse(readFileSync(join(b.dataDir, "bundles", "botball", "3.json"), "utf8")) as ReplayBundle;
    expect((await verify(bundle, verifyOpts(b.runner.configRoot))).ok).toBe(true);
    expect(existsSync(join(b.dataDir, "bundles", "botball", "2.json"))).toBe(false);
  });
});
