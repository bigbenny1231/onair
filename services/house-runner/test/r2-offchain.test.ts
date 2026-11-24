// Red team round 2 (off-chain fixer): RT-C-13 /voids route, play-mode headline race, restart void robustness.
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex, UciClient, verify, type ReplayBundle } from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiGateway } from "../src/ai.ts";
import { FeedServer } from "../src/feed-server.ts";
import { DiskStore, LoggingChainAdapter } from "../src/infra.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const engine = new UciClient(nodeStockfishTransport());
afterAll(() => engine.terminate());

describe("RT-C-13: GET /voids/<channel>/<id>.json is served", () => {
  it("serves the written record, 404s unknown ids, and cannot be steered outside voids/", async () => {
    const dir = mkdtempSync(join(tmpdir(), "voids-"));
    const store = new DiskStore(dir);
    store.writeJson("voids/hilo/7.json", { v: 1, channel: "hilo", kind: "post_lock", secret: "ab" });
    mkdirSync(join(dir, "secret"), { recursive: true });
    writeFileSync(join(dir, "secret", "x.json"), JSON.stringify({ leak: true }));
    const fs = new FeedServer({ store, hello: () => ({}), status: () => ({}), log: () => undefined });
    const port = await fs.listen(0, "127.0.0.1");
    const get = async (p: string) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      return { status: r.status, body: await r.text() };
    };
    const ok = await get("/voids/hilo/7.json");
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ kind: "post_lock", secret: "ab" });
    expect((await get("/voids/hilo/8.json")).status).toBe(404);
    expect((await get("/voids/botball/7.json")).status).toBe(404);
    for (const p of ["/voids/../secret/x.json", "/voids/hilo/..%2f..%2fsecret%2fx.json", "/voids/hilo/../../secret/x", "/voids/other/7.json", "/voids/hilo/7.json/x", "/voids/hilo/-1.json", "/voids/hilo/07a.json"]) {
      const r = await get(p);
      expect(r.status === 404 || r.status === 400, p).toBe(true);
      expect(r.body).not.toContain("leak");
    }
    await fs.close();
  });
});

describe("headline hour starting while a Play window is open", () => {
  it("nothing in the sim changes at the hour: pairing happens at a game boundary, every honest window verifies and the announcement still lands", async () => {
    const fetchImpl = async (_u: string, init: { body?: string }) => {
      if (!init.body) return { ok: false, status: 503, json: async () => ({}) };
      const b = JSON.parse(init.body) as { input: { legalMoves: string[] } };
      return { ok: true, status: 200, json: async () => ({ status: "ok", output: { move: b.input.legalMoves[b.input.legalMoves.length - 1] } }) };
    };
    const gateway = new AiGateway({ url: "http://gateway.test", deadlineMs: 2000, fetchImpl });
    // 15:59:20 start; the first window is open when 16:00:00 passes.
    const env = await makeEnv({ channels: ["engine-room"], overrides: { engine, gateway }, cfg: { headlineUtc: "16:00" }, clockAt: T0 - 6_000 });
    const ch = env.runner.engineRoom!;
    const origNow = env.clock.now.bind(env.clock);
    while (origNow() < T0 + 80_000) {
      await env.runUntil(origNow() + 250, 250);
      // P4-11: the pairing is never an operator action on the sim state; nothing queues a game mid-window.
      expect(ch.sim.state.next ?? null).toBeNull();
    }
    const dir = join(env.dataDir, "bundles", "engine-room");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const b = JSON.parse(readFileSync(join(dir, f), "utf8")) as ReplayBundle;
      const r = await verify(b, { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) });
      expect(r.checks.filter((c) => !c.ok), f).toEqual([]);
    }
    expect(ch.headlineDay).not.toBe("");
  }, 180_000);
});

describe("restart void path", () => {
  it("a corrupt inflight bind still voids the call on chain", async () => {
    const env = await makeEnv({ channels: ["botball"] });
    const ch = env.runner.channels[0]!;
    const voided: unknown[] = [];
    (env.chain as LoggingChainAdapter).voidCall = async (a: unknown) => { voided.push(a); };
    env.runner.store.writeJson("inflight/botball.json", {
      windowId: 9, openAtMs: T0 - 60_000, lockAtMs: T0 - 30_000,
      bind: { tick: 5, state: { channel: "hilo", garbage: true }, nonce: "zz" },
    });
    await expect(ch.resume()).resolves.toBeDefined();
    expect(voided).toHaveLength(1);
    expect((voided[0] as { windowId: number }).windowId).toBe(9);
    expect(env.runner.store.readJson("inflight/botball.json")).toBeNull();
    expect(ch.nextWindowId).toBeGreaterThanOrEqual(10);
  });
});

describe("verify(): the bound-world replay length is bounded by the committed window shape", () => {
  it("a bundle whose bind is far before the start tick is refused before any replay", async () => {
    const env = await makeEnv({ channels: ["botball"] });
    await env.runUntil(T0 + 60_000);
    const b = JSON.parse(readFileSync(join(env.dataDir, "bundles", "botball", "1.json"), "utf8")) as ReplayBundle;
    const opts = { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) };
    expect((await verify(b, opts)).ok).toBe(true);
    const far = { ...b, bind: { ...b.bind!, tick: b.startTick - 60 * 3600 * 24 } };
    const t0 = Date.now();
    const r = await verify(far, opts);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => !c.ok)?.name).toBe("bind is within the committed replay bound of the start tick");
    expect(Date.now() - t0).toBeLessThan(5_000);
  }, 120_000);
});
