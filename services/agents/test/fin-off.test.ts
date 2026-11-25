// Final off-chain round: Grade F cross-check fed from the indexer's recorded creator scoreboard (feed_checks rows with `feed`).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { EventFeeder, type ChainReader, type Fetch } from "../src/feeder.js";
import { AgentKey } from "../src/keys.js";
import { frameHash, VerdictService } from "../src/verdict/service.js";
import { FakeGateway } from "./helpers.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const subject = "Call1111111111111111111111111111111111111111";

function world(opts: { feed?: any; settledAt?: number; frames?: number; tamper?: boolean } = {}) {
  const frames = Array.from({ length: opts.frames ?? 5 }, (_, i) => Buffer.from(`board-frame-${i}-${"y".repeat(60)}`));
  const hashes = frames.map(sha);
  const row = { subject, slot: 10, settledAt: opts.settledAt ?? 1_000, feed: opts.feed === undefined ? { home: 3, away: 1, label: "blue-orange", game: "rocket-league", kind: "match_end", abandoned: false } : opts.feed };
  const routes: Record<string, unknown> = {
    "/v1/events?kind=feed_checks&sinceSlot=0&limit=100": [row],
    [`/v1/calls/${subject}`]: { streamId: "S1", question: "Did Blue win?", status: "resolved" },
    [`/calls/${subject}/frames`]: { frameCount: frames.length, root: { kind: "frame", hash: "ab".repeat(32) }, frames: hashes.map((h, index) => ({ index, hash: h })) },
  };
  const seen: { url: string; auth?: string }[] = [];
  const fetch: Fetch = async (url, init) => {
    const u = url.replace(/^https?:\/\/[^/]+/, "").replace(/sinceSlot=\d+/, "sinceSlot=0");
    seen.push({ url: u, auth: init?.headers?.authorization });
    const m = /^\/frames\/([0-9a-f]{64})$/.exec(u);
    if (m) {
      const i = hashes.indexOf(m[1]!);
      const bytes = opts.tamper ? Buffer.from("not the frame") : frames[i] ?? Buffer.alloc(0);
      return { ok: i >= 0, status: i >= 0 ? 200 : 404, json: async () => ({}), arrayBuffer: async () => new Uint8Array(bytes).buffer };
    }
    const body = routes[u];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const chain = { slot: async () => 100, callFacts: async () => ({ questionHash: sha(Buffer.from("Did Blue win?")), isHouse: false, watchEndsAtMs: 0 }) } as unknown as ChainReader;
  return { fetch, seen, frames, hashes, chain };
}
const cfg = { indexerUrl: "http://idx", proofUrl: "http://proof", indexerToken: "internal-token-0123456789abcdef", bootWindowSlots: -1 };

describe("Grade F cross-check feeder tick", () => {
  it("sends the last committed frame and the creator's scoreboard to the cross-check, with the internal token", async () => {
    const w = world();
    const events: any[] = [];
    const f = new EventFeeder(cfg, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain, now: () => 2_000_000 });
    expect(await f.tickFeedChecks()).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "verdict_requested", grade: "F", subject, feed: { home: 3, away: 1, label: "blue-orange (home is the first team named, away the second)" } });
    expect(Buffer.from(events[0].frame.data, "base64").toString()).toBe(w.frames.at(-1)!.toString());
    // the question verifies against the chain, so a mismatch can fall back to a grade M moment verdict
    expect(events[0].moment.question).toBe("Did Blue win?");
    expect(events[0].moment.frames.length).toBeGreaterThanOrEqual(2);
    expect(w.seen[0]).toEqual({ url: "/v1/events?kind=feed_checks&sinceSlot=0&limit=100", auth: "Bearer internal-token-0123456789abcdef" });
    // never twice
    expect(await f.tickFeedChecks()).toBe(0);
    expect(events).toHaveLength(1);
  });

  it("end to end: a scoreboard that disagrees with the feed requests a panel; a matching one writes nothing", async () => {
    for (const [board, mismatch] of [[{ home: 3, away: 1 }, false], [{ home: 3, away: 2 }, true]] as const) {
      const w = world();
      const chainWrites = new LoggingChainAdapter();
      const gw = new FakeGateway({ verdict_feed_check: { output: { scoreboard: board, matchesFeed: true, confidence: 0.95 } }, verdict_moment: { output: { outcome: "unclear", confidence: 0.5, reasons: [] } }, verdict_moment_second: { output: { outcome: "unclear", confidence: 0.5, reasons: [] } } });
      const svc = new VerdictService(AgentKey.generate(), gw, chainWrites);
      const f = new EventFeeder(cfg, { handle: async (e: any) => void (await svc.crossCheckFeed(e)), fetch: w.fetch, chain: w.chain, now: () => 2_000_000 });
      await f.tickFeedChecks();
      expect(gw.calls[0]!.input.feed).toMatchObject({ home: 3, away: 1 });
      expect(gw.calls[0]!.input.frame.hash).toBe(frameHash({ mime: "image/jpeg", data: w.frames.at(-1)!.toString("base64") }));
      if (mismatch) expect(chainWrites.records.length).toBeGreaterThan(0);
      else expect(chainWrites.records).toHaveLength(0);
    }
  });

  it("a settle with no recorded scoreboard is waited for, then skipped; nothing reaches a model", async () => {
    const events: any[] = [];
    let now = 1_000_000 + 10_000; // 10 s after the settle
    const w = world({ feed: null, settledAt: 1_000 });
    const f = new EventFeeder({ ...cfg, feedGraceMs: 120_000 }, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain, now: () => now });
    expect(await f.tickFeedChecks()).toBe(0);
    now = 1_000_000 + 200_000;
    expect(await f.tickFeedChecks()).toBe(0);
    expect(events).toHaveLength(0);
    // resolved: the next tick does not look at it again
    expect(w.seen.filter((s) => s.url.includes("/frames")).length).toBe(0);
  });

  it("an abandoned match's last score is not a verdict-time final: skipped", async () => {
    const events: any[] = [];
    const w = world({ feed: { home: 1, away: 0, label: "blue-orange", abandoned: true } });
    const f = new EventFeeder(cfg, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain, now: () => 2_000_000 });
    expect(await f.tickFeedChecks()).toBe(0);
    expect(events).toHaveLength(0);
  });

  it("frame bytes that do not hash to the committed frame are refused (retried, then dead-lettered), never judged", async () => {
    const events: any[] = [];
    const w = world({ tamper: true });
    const f = new EventFeeder({ ...cfg, maxAttempts: 1 }, { handle: async (e) => void events.push(e), fetch: w.fetch, chain: w.chain, now: () => 2_000_000 });
    await f.tickFeedChecks();
    expect(events).toHaveLength(0);
    expect(f.deadLetters).toHaveLength(1);
  });

  it("without a chain reader the mismatch has no moment (it goes to the panel)", async () => {
    const w = world();
    const events: any[] = [];
    const f = new EventFeeder(cfg, { handle: async (e) => void events.push(e), fetch: w.fetch, now: () => 2_000_000 });
    await f.tickFeedChecks();
    expect(events[0].moment).toBeUndefined();
  });
});
