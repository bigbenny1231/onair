import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventFeeder, type ChainReader, type Fetch } from "../src/feeder.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ROOT = "ab".repeat(32);

interface Opts { questions?: Record<string, string>; hashes?: Record<string, string>; house?: boolean; failFrames?: Set<string>; verdictExists?: Set<string> }
function setup(subjects: { s: string; slot: number }[], o: Opts = {}) {
  const events = subjects.map((x, i) => ({ signature: `sig${i}`, seq: i, slot: x.slot, data: { subject: x.s, root: ROOT, frame_count: 2 } }));
  const urls: string[] = [];
  const frameHash = (s: string, i: number) => sha(`${s}-${i}`);
  const fetch: Fetch = async (url) => {
    urls.push(url);
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, arrayBuffer: async () => new ArrayBuffer(4) });
    if (path.startsWith("/v1/events")) return ok(events);
    let m = /^\/v1\/calls\/([^/]+)$/.exec(path);
    if (m) return ok({ streamId: "St", question: o.questions?.[decodeURIComponent(m[1]!)] ?? "Q?", status: "x" });
    if (path === "/v1/streams/St") return ok({ grade: "M", kind: "creator" });
    m = /^\/calls\/([^/]+)\/frames$/.exec(path);
    if (m) {
      const s = decodeURIComponent(m[1]!);
      if (o.failFrames?.has(s)) return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
      return ok({ frameCount: 2, root: { hash: ROOT }, frames: [0, 1].map((i) => ({ index: i, hash: frameHash(s, i) })) });
    }
    if (/^\/frames\//.test(path)) return ok({});
    if (/^\/calls\/[^/]+\/proof\//.test(path)) return ok({ index: 0, frameCount: 2, path: [] });
    return { ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const chain = {
    slot: async () => 100_000,
    callFacts: async (s: string) => ({ questionHash: o.hashes?.[s] ?? sha(o.questions?.[s] ?? "Q?"), isHouse: o.house ?? false, watchEndsAtMs: 0 }),
    verdictExists: async (s: string) => o.verdictExists?.has(s) ?? false,
  } as unknown as ChainReader;
  return { fetch, chain, urls };
}
const cfg = { indexerUrl: "http://idx", proofUrl: "http://proof", requireWatchEnded: false, retryBaseMs: 1000, bootWindowSlots: -1 };

describe("feeder: durable state, per-event isolation (OFFAI-9)", () => {
  it("a restart does not replay events already handled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feeder-"));
    const w = setup([{ s: "A", slot: 10 }, { s: "B", slot: 11 }]);
    const got: any[] = [];
    const f1 = new EventFeeder({ ...cfg, stateDir: dir }, { handle: async (e) => void got.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f1.tickVerdicts()).toBe(2);
    const f2 = new EventFeeder({ ...cfg, stateDir: dir }, { handle: async (e) => void got.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f2.tickVerdicts()).toBe(0);
    expect(got).toHaveLength(2);
    expect(JSON.parse(readFileSync(join(dir, "feeder-state.json"), "utf8")).cursorSlot).toBe(11);
  });

  it("one failing event does not block later ones; it is retried with backoff and dead-lettered after N tries", async () => {
    let t = 1_000_000;
    const w = setup([{ s: "BAD", slot: 10 }, { s: "GOOD", slot: 11 }], { failFrames: new Set(["BAD"]) });
    const got: any[] = [];
    const f = new EventFeeder({ ...cfg, maxAttempts: 3 }, { handle: async (e) => void got.push(e), fetch: w.fetch, chain: w.chain, now: () => t });
    expect(await f.tickVerdicts()).toBe(1);
    expect(got.map((e) => e.subject)).toEqual(["GOOD"]);
    // Within the backoff window BAD is not retried.
    const before = w.urls.filter((u) => u.includes("/calls/BAD/frames")).length;
    await f.tickVerdicts();
    expect(w.urls.filter((u) => u.includes("/calls/BAD/frames")).length).toBe(before);
    t += 1500;
    await f.tickVerdicts();
    t += 5000;
    await f.tickVerdicts();
    expect(f.deadLetters.map((d) => d.subject)).toEqual(["BAD"]);
    const n = w.urls.length;
    t += 600_000;
    await f.tickVerdicts();
    expect(w.urls.filter((u) => u.includes("/calls/BAD/frames")).length).toBe(3);
    expect(got).toHaveLength(1);
    expect(n).toBeGreaterThan(0);
  });

  it("the cursor stays behind a pending event so it is read again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "feeder-"));
    const w = setup([{ s: "BAD", slot: 10 }, { s: "GOOD", slot: 20 }], { failFrames: new Set(["BAD"]) });
    const f = new EventFeeder({ ...cfg, stateDir: dir }, { handle: async () => undefined, fetch: w.fetch, chain: w.chain });
    await f.tickVerdicts();
    expect(JSON.parse(readFileSync(join(dir, "feeder-state.json"), "utf8")).cursorSlot).toBeLessThan(10);
  });

  it("first start with no state begins near the chain head, not at slot 0", async () => {
    const w = setup([]);
    const f = new EventFeeder({ ...cfg, bootWindowSlots: 500 }, { handle: async () => undefined, fetch: w.fetch, chain: w.chain });
    await f.tickVerdicts();
    expect(w.urls.find((u) => u.includes("/v1/events"))).toContain("sinceSlot=99500");
  });

  it("does not pay for a call that already has a verdict", async () => {
    const w = setup([{ s: "DONE", slot: 10 }], { verdictExists: new Set(["DONE"]) });
    const got: any[] = [];
    const f = new EventFeeder(cfg, { handle: async (e) => void got.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f.tickVerdicts()).toBe(0);
    expect(got).toHaveLength(0);
  });
});

describe("feeder: the indexer is not trusted for the question or the house flag (OFFAI-9)", () => {
  it("a question that does not hash to the on-chain question_hash is never sent to a model (dead letter, panel)", async () => {
    const w = setup([{ s: "A", slot: 10 }], { questions: { A: "Will the sun rise?" }, hashes: { A: sha("What the creator really asked?") } });
    const got: any[] = [];
    const f = new EventFeeder(cfg, { handle: async (e) => void got.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f.tickVerdicts()).toBe(0);
    expect(got).toHaveLength(0);
    expect(f.deadLetters[0]?.reason).toMatch(/question hash/);
    expect(w.urls.some((u) => u.includes("/frames/"))).toBe(false);
  });

  it("the house flag comes from chain: an indexer saying 'house' for a creator stream cannot lift the confidence cap", async () => {
    const w = setup([{ s: "A", slot: 10 }], { house: false });
    const got: any[] = [];
    const orig = w.fetch;
    const lying: Fetch = async (u, i) => (u.endsWith("/v1/streams/St") ? { ok: true, status: 200, json: async () => ({ grade: "M", kind: "house" }), arrayBuffer: async () => new ArrayBuffer(0) } : orig(u, i));
    const f = new EventFeeder(cfg, { handle: async (e) => void got.push(e), fetch: lying, chain: w.chain });
    await f.tickVerdicts();
    expect(got[0].creatorAuthored).toBe(true);
  });

  it("fails closed with no chain facts, unless development mode trusts the indexer", async () => {
    const w = setup([{ s: "A", slot: 10 }]);
    const got: any[] = [];
    const strict = new EventFeeder(cfg, { handle: async (e) => void got.push(e), fetch: w.fetch });
    expect(await strict.tickVerdicts()).toBe(0);
    expect(got).toHaveLength(0);
    const dev = new EventFeeder({ ...cfg, trustIndexer: true }, { handle: async (e) => void got.push(e), fetch: w.fetch });
    expect(await dev.tickVerdicts()).toBe(1);
  });

  it("encodes path parameters", async () => {
    const w = setup([{ s: "a/../b?x=1", slot: 10 }]);
    const f = new EventFeeder({ ...cfg, trustIndexer: true }, { handle: async () => undefined, fetch: w.fetch });
    await f.tickVerdicts();
    expect(w.urls.some((u) => u.includes("a%2F..%2Fb%3Fx%3D1"))).toBe(true);
  });
});

describe("feeder: vault scans are cheap (polling cost)", () => {
  it("scans perps and markets only for the vault kinds that exist and caches them", async () => {
    let perps = 0, markets = 0, vaults = 0;
    const chain: ChainReader = {
      slot: async () => 1,
      vaults: async () => (vaults++, [{ kind: 0, mode: 1, free: 1n, reserved: 0n, outstanding: 0n, paused: false, totalLoss: 0n, address: "V" }]),
      perps: async () => (perps++, []),
      markets: async () => (markets++, []),
    };
    let t = 0;
    const f = new EventFeeder({ scanMs: 100_000 }, { handle: async () => undefined, chain, now: () => t });
    await f.tickVaults();
    await f.tickVaults();
    expect([vaults, perps, markets]).toEqual([2, 0, 0]);
    const chain2: ChainReader = { ...chain, vaults: async () => [{ kind: 1, mode: 1, free: 1n, reserved: 0n, outstanding: 0n, paused: false, totalLoss: 0n, address: "O" }, { kind: 2, mode: 1, free: 1n, reserved: 0n, outstanding: 0n, paused: false, totalLoss: 0n, address: "T" }] };
    const g = new EventFeeder({ scanMs: 100_000 }, { handle: async () => undefined, chain: chain2, now: () => t });
    await g.tickVaults();
    await g.tickVaults();
    expect([perps, markets]).toEqual([1, 1]);
    t += 200_000;
    await g.tickVaults();
    expect([perps, markets]).toEqual([2, 2]);
  });
});
