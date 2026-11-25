import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildProof, fromHex, merkleRoot as pwRoot, toHex } from "../../proof-worker/src/merkle.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { EventFeeder, findPackIds, type ChainReader, type Fetch } from "../src/feeder.js";
import { AgentKey } from "../src/keys.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { VerdictService, verifyInclusion } from "../src/verdict/service.js";
import { FakeGateway } from "./helpers.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A tiny fake of the indexer, the proof worker and the house runner. */
function world(opts: { grade?: string; frames?: number } = {}) {
  const frames = Array.from({ length: opts.frames ?? 7 }, (_, i) => Buffer.from(`jpeg-frame-${i}-${"x".repeat(80)}`));
  const hashes = frames.map(sha);
  const root = toHex(pwRoot(hashes.map(fromHex)));
  const subject = "Call1111111111111111111111111111111111111111";
  const routes: Record<string, unknown> = {
    "/v1/events?name=FramesCommitted&sinceSlot=0&limit=100": [{ signature: "s", seq: 0, slot: 10, data: { subject, root, frame_count: frames.length } }],
    [`/v1/calls/${subject}`]: { streamId: "Stream1", question: "Did Red score?", status: "resolving" },
    "/v1/streams/Stream1": { grade: opts.grade ?? "M", kind: "creator" },
    [`/calls/${subject}/frames`]: { frameCount: frames.length, root: { kind: "frame", hash: root }, frames: hashes.map((h, index) => ({ index, hash: h })) },
    "/status": { channels: [{ hilo: { packId: "hilo-2026-11-24-1-1" } }] },
    "/packs/hilo-2026-11-24-1-1.json": { root: "ab".repeat(32), entries: [{ question: { index: 0, text: "Is Tokyo bigger than Paris?" }, commitment: "cd" }] },
  };
  hashes.forEach((h, i) => {
    const p = buildProof(hashes.map(fromHex), i);
    routes[`/calls/${subject}/proof/${h}`] = p;
  });
  const fetched: string[] = [];
  const fetch: Fetch = async (url) => {
    const u = url.replace(/^https?:\/\/[^/]+/, "").replace(/sinceSlot=\d+/, "sinceSlot=0");
    fetched.push(u);
    const m = /^\/frames\/([0-9a-f]{64})$/.exec(u);
    if (m) {
      const i = hashes.indexOf(m[1]!);
      return { ok: i >= 0, status: i >= 0 ? 200 : 404, json: async () => ({}), arrayBuffer: async () => new Uint8Array(frames[i] ?? Buffer.alloc(0)).buffer };
    }
    const body = routes[u];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const chain = { callFacts: async (sub: string) => (sub === subject ? { questionHash: sha(Buffer.from("Did Red score?")), isHouse: false, watchEndsAtMs: 0 } : null) } as unknown as ChainReader;
  return { fetch, fetched, frames, hashes, root, subject, chain, routes };
}

describe("feeder: verdict requests (OFFAI-9)", () => {
  it("turns a FramesCommitted event on a grade M stream into a verified grade M request", async () => {
    const w = world();
    const events: any[] = [];
    const f = new EventFeeder({ indexerUrl: "http://idx", proofUrl: "http://proof", requireWatchEnded: false }, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f.tickVerdicts()).toBe(1);
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e).toMatchObject({ type: "verdict_requested", grade: "M", subject: w.subject, question: "Did Red score?", committedRoot: w.root, creatorAuthored: true });
    expect(e.frames.length).toBeGreaterThanOrEqual(2);
    expect(e.frames.length).toBeLessThanOrEqual(8);
    e.frames.forEach((fr: any, i: number) => expect(verifyInclusion(sha(Buffer.from(fr.data, "base64")), e.inclusion[i], w.root)).toBe(true));
    // The same subject is not requested twice.
    expect(await f.tickVerdicts()).toBe(0);
    expect(events).toHaveLength(1);
  });

  it("ignores calls on streams that are not grade M", async () => {
    const w = world({ grade: "F" });
    const events: any[] = [];
    const f = new EventFeeder({ indexerUrl: "http://idx", proofUrl: "http://proof", requireWatchEnded: false }, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f.tickVerdicts()).toBe(0);
    expect(events).toHaveLength(0);
  });

  it("the verdict service judges sampled frames only when they sit in the committed root, and posts the committed root", async () => {
    const w = world();
    const events: any[] = [];
    const f = new EventFeeder({ indexerUrl: "http://idx", proofUrl: "http://proof", requireWatchEnded: false }, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain });
    await f.tickVerdicts();
    const yes = { output: { outcome: "yes", confidence: 0.95, reasons: ["ok"] } };
    const chain = new LoggingChainAdapter();
    const svc = new VerdictService(AgentKey.generate(), new FakeGateway({ verdict_moment: yes, verdict_moment_second: yes }), chain);
    const res = await svc.gradeM(events[0]);
    expect(res.route).toBe("ai_verdict");
    expect((chain.of("postAiVerdict")[0]!.args as any).evidenceRoot).toBe(w.root);
    // A frame swapped after the commit does not verify: the panel decides and no model is asked.
    const gw = new FakeGateway({ verdict_moment: yes, verdict_moment_second: yes });
    const bad = { ...events[0], frames: [{ ...events[0].frames[0], data: Buffer.from("forged frame bytes").toString("base64") }, ...events[0].frames.slice(1)] };
    const chain2 = new LoggingChainAdapter();
    const r2 = await new VerdictService(AgentKey.generate(), gw, chain2).gradeM(bad);
    expect(r2).toMatchObject({ route: "panel", reason: "evidence_mismatch" });
    expect(gw.calls).toHaveLength(0);
    expect(chain2.of("requestPanel")).toHaveLength(1);
  });

  it("verifyInclusion agrees with the proof worker's tree for every leaf count and index", () => {
    for (let n = 1; n <= 13; n++) {
      const hs = Array.from({ length: n }, (_, i) => sha(Buffer.from(`f${i}`)));
      const root = toHex(pwRoot(hs.map(fromHex)));
      for (let i = 0; i < n; i++) {
        const p = buildProof(hs.map(fromHex), i);
        expect(verifyInclusion(hs[i]!, { index: p.index, frameCount: p.frameCount, path: p.path }, root)).toBe(true);
        expect(verifyInclusion(sha(Buffer.from("other")), { index: p.index, frameCount: p.frameCount, path: p.path }, root)).toBe(false);
      }
    }
  });
});

describe("feeder: host packs and symbols", () => {
  it("feeds a pack the house runner announces, once", async () => {
    const w = world();
    const events: any[] = [];
    const f = new EventFeeder({ houseUrl: "http://house" }, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain });
    expect(await f.tickPacks()).toBe(1);
    expect(await f.tickPacks()).toBe(0);
    expect(events[0]).toMatchObject({ type: "pack_committed", pack: { packId: "hilo-2026-11-24-1-1", questions: [{ id: "0", prompt: "Is Tokyo bigger than Paris?" }] } });
    expect(findPackIds({ a: [{ packId: "x1" }], b: { c: { packId: "x2" } } })).toEqual(["x1", "x2"]);
  });
});

describe("feeder: vault snapshots from chain", () => {
  const chain: ChainReader = {
    slot: async () => 4242,
    vaults: async () => [
      { address: "OracleVault", kind: 1, mode: 0, free: 80_000_000_000n, reserved: 10_000_000_000n, outstanding: 10_000_000_000n, paused: false, totalLoss: 0n },
      { address: "TempoVault", kind: 2, mode: 0, free: 50_000_000_000n, reserved: 25_000_000_000n, outstanding: 0n, paused: false, totalLoss: 0n },
    ],
    perps: async () => [{ market: "PerpA", tempoVault: "TempoVault", reserved: 1n, openInterest: 9n, cap: 10n, settled: false }],
    markets: async () => [{ link: "MarketA", mode: 0, status: 0, endTs: 2_000_000_000, lpDeposited: 100n, lpReturned: 40n, stage: "StageA", creator: "CreatorA" }],
  };
  it("sends each vault's snapshot with the context its strategy needs, including the deposit destination", async () => {
    const events: any[] = [];
    const f = new EventFeeder({}, { handle: async (e) => void events.push(e), chain, now: () => 1_900_000_000_000 });
    expect(await f.tickVaults()).toBe(2);
    const oracle = events.find((e) => e.snapshot.kind === "oracle");
    expect(oracle.snapshot).toMatchObject({ slot: 4242, mode: "play", free: "80000000000" });
    expect(oracle.context.markets[0]).toMatchObject({ marketId: "MarketA", depth: "60", destination: "StageA", creator: "CreatorA", resolved: false });
    expect(events.find((e) => e.snapshot.kind === "tempo").context.perps).toEqual([{ market: "PerpA", reserved: "1", cap: "10", openInterest: "9" }]);
  });
  it("an Oracle vault's share of a resolved market is what the market still holds of its liquidity; an open market has none to pull", async () => {
    const events: any[] = [];
    const c2: ChainReader = { ...chain, markets: async () => [
      { link: "Open", mode: 0, status: 0, endTs: 2_000_000_000, lpDeposited: 100n, lpReturned: 0n, stage: "S1", creator: "C" },
      { link: "Done", mode: 0, status: 1, endTs: 1_000_000_000, lpDeposited: 100n, lpReturned: 40n, stage: "S2", creator: "C" },
      { link: "Paid", mode: 0, status: 1, endTs: 1_000_000_000, lpDeposited: 100n, lpReturned: 100n, stage: "S3", creator: "C" },
    ] };
    const f = new EventFeeder({}, { handle: async (e) => void events.push(e), chain: c2, now: () => 1_900_000_000_000 });
    await f.tickVaults();
    const m = events.find((e) => e.snapshot.kind === "oracle").context.markets;
    expect(m.map((x: any) => [x.marketId, x.oracleShare])).toEqual([["Open", "0"], ["Done", "60"], ["Paid", "0"]]);
  });
  it("the Runner accepts the feeder's events end to end and an Oracle deposit reaches the chain adapter with its destination", async () => {
    const gw = new FakeGateway({ vault_review: { output: { approve: true, reasons: ["ok"], riskFlags: [] } } });
    const logging = new LoggingChainAdapter();
    const runner = new Runner({ gateway: gw, chain: logging, keys: loadKeys(undefined, true), policies: defaultPolicies(), now: () => new Date(1_900_000_000_000) });
    const f = new EventFeeder({}, { handle: (e) => runner.handle(e), chain, now: () => 1_900_000_000_000 });
    await f.tickVaults();
    const prop = logging.of("proposeMove")[0];
    expect(prop).toBeTruthy();
    expect((prop!.args as any).move.params).toMatchObject({ market: "MarketA", destination: "StageA" });
  });
});

describe("grade M checks frames against the on-chain FrameRoot (OFF-PROOF-BRIDGE-6)", () => {
  const yes = { output: { outcome: "yes", confidence: 0.95, reasons: ["ok"] } };
  const frames = [Buffer.from("frame-a-" + "x".repeat(80)), Buffer.from("frame-b-" + "y".repeat(80))];
  const hashes = frames.map(sha);
  const root = toHex(pwRoot(hashes.map(fromHex)));
  const req = { subject: "Call1", question: "Did Red score?", frames: frames.map((f) => ({ mime: "image/jpeg" as const, data: f.toString("base64") })) };
  const mk = (committed: string | null | undefined, real = true) => {
    const inner = new LoggingChainAdapter();
    const chain: any = { seedCall: (a: any, i: any) => inner.seedCall(a, i), proposeMove: (a: any, i: any) => inner.proposeMove(a, i), approveMove: (a: any, i: any) => inner.approveMove(a, i), attestScreening: (a: any, i: any) => inner.attestScreening(a, i), postAiVerdict: (a: any, i: any) => inner.postAiVerdict(a, i), requestPanel: (a: any, i: any) => inner.requestPanel(a, i) };
    if (!real) chain.writesChain = false;
    if (committed !== undefined) chain.committedFrameRoot = async () => committed;
    const gw = new FakeGateway({ verdict_moment: yes, verdict_moment_second: yes });
    return { inner, gw, svc: new VerdictService(AgentKey.generate(), gw, chain) };
  };
  it("judges when the frames hash to the root committed on chain, and posts that root", async () => {
    const { svc, inner } = mk(root);
    expect((await svc.gradeM(req)).route).toBe("ai_verdict");
    expect((inner.of("postAiVerdict")[0]!.args as any).evidenceRoot).toBe(root);
  });
  it("refuses other frames than the committed ones, without asking a model", async () => {
    const { svc, gw, inner } = mk("ab".repeat(32));
    expect(await svc.gradeM(req)).toMatchObject({ route: "panel", reason: "evidence_mismatch" });
    expect(gw.calls).toHaveLength(0);
    expect(inner.of("postAiVerdict")).toHaveLength(0);
  });
  it("fails closed when no root is committed yet, or the adapter cannot read it", async () => {
    expect((await mk(null).svc.gradeM(req)).route).toBe("panel");
    expect((await mk(undefined).svc.gradeM(req)).route).toBe("panel");
    expect((await mk(undefined, false).svc.gradeM(req)).route).toBe("ai_verdict"); // logging adapter: no chain, dev only
  });
  it("an operator-supplied root cannot override the chain's", async () => {
    const { svc } = mk("ab".repeat(32));
    expect((await svc.gradeM({ ...req, committedRoot: root })).route).toBe("panel");
  });
});
