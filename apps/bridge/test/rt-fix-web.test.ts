// Red-team fixes RT-C-6 (strict params), RT-C-7 (the relay never moves the clock) and the shared question text copy.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.ts";
import { bytesToHex, randomBytes, sha256 } from "../src/bytes.ts";
import { canonicalQuestion, type CallChain, type ChainCall } from "../src/chain.ts";
import { TEMPLATES, validateCall, type CallSpec } from "../src/calls.ts";
import { pubkeyBytes } from "../src/bytes.ts";
import { MemoryLog } from "../src/log.ts";
import { OUTCOME, type BridgeFrame } from "../src/protocol.ts";
import { QUESTION_TEMPLATES, canonicalQuestionText } from "../src/questions.ts";
import type { FeedEvent, Mapper, RawRecord } from "../src/sources/source.ts";
import type { TransportHooks } from "../src/transport.ts";
import { Clock, FakeSource, subjectOf, testKey } from "./helpers.ts";

const qh = (template: string, params: unknown = {}) => bytesToHex(sha256(new TextEncoder().encode(canonicalQuestion({ template, params: params as Record<string, unknown> })!)));

describe("shared question text", () => {
  it("apps/bridge/src/questions.ts is byte-identical to packages/onair-sdk/src/questions.ts (run scripts/sync-questions.mjs)", () => {
    expect(readFileSync(new URL("../src/questions.ts", import.meta.url), "utf8")).toBe(readFileSync(new URL("../../../packages/onair-sdk/src/questions.ts", import.meta.url), "utf8"));
  });
  it("every Bridge template has a canonical text and the Bridge builds exactly that", () => {
    expect(QUESTION_TEMPLATES.map((t) => t.id).sort()).toEqual(TEMPLATES.map((t) => t.id).sort());
    for (const t of TEMPLATES) expect(t.question({})).toBe(canonicalQuestionText(t.id, {}));
  });
});

describe("RT-C-6 strict params", () => {
  const base = { subject: subjectOf(1), mode: 0 as const, watchAt: 1000, watchEndsAt: 31_000 };
  const v = (template: string, params: unknown, game: "lichess" | "rocket-league" | "cs2" = "lichess") => validateCall({ ...base, template, params: params as Record<string, unknown> }, game, pubkeyBytes);
  it("refuses params of another JSON type, extra keys and unknown values", () => {
    expect(v("chess.flag", { who: ["opponent"] })).toMatch(/who must be/);
    expect(v("chess.check", { by: ["streamer"] })).toMatch(/by must be/);
    expect(v("chess.capture", { by: "streamer", piece: ["q"] })).toMatch(/piece must be/);
    expect(v("rl.goal", { team: ["blue"] }, "rocket-league")).toMatch(/team must be/);
    expect(v("rl.goal", { team: "blue", extra: "x" }, "rocket-league")).toMatch(/takes no param/);
    expect(v("chess.flag", ["opponent"])).toMatch(/params must be an object/);
    expect(v("chess.flag", { who: 1 })).toMatch(/who must be/);
    expect(v("chess.win", { who: "streamer" })).toMatch(/takes no param/);
    expect(v("chess.flag", { __proto__: { who: "opponent" }, who: "streamer" })).toMatch(/plain object/);
  });
  it("accepts the documented values and the plain call", () => {
    expect(v("chess.flag", {})).toBeNull();
    expect(v("chess.flag", { who: "opponent" })).toBeNull();
    expect(v("chess.capture", { by: "opponent", piece: "q" })).toBeNull();
    expect(v("rl.match_win", { team: "orange" }, "rocket-league")).toBeNull();
    expect(canonicalQuestion({ template: "chess.flag", params: { who: ["opponent"] } })).toBeNull();
  });
  it("different accepted params never share one text", () => {
    for (const t of QUESTION_TEMPLATES) {
      const texts = new Map<string, string>();
      const keys = Object.keys(t.params);
      const variants: Record<string, string>[] = keys.length === 0 ? [{}] : keys.flatMap((k) => t.params[k]!.map((val) => ({ [k]: val })));
      for (const p of variants) {
        const text = canonicalQuestionText(t.id, p)!;
        const prev = texts.get(text);
        // the default value prints the same text as leaving the key out: that is the same judgement, so it may repeat only for a default
        if (prev !== undefined) expect(Object.values(p)[0] === t.params[Object.keys(p)[0]!]![0] || prev === JSON.stringify({})).toBe(true);
        texts.set(text, JSON.stringify(p));
      }
    }
  });
  it("the Bridge refuses the array-param relay call even when the chain holds the plain question's hash", async () => {
    const clock = new Clock();
    const T = Math.floor(clock.t / 1000) * 1000;
    const key = testKey();
    const onChain: ChainCall = { stream: "S", mode: 0, isHouse: false, feedKey: key.publicKeyBase58, questionHash: qh("chess.flag"), lockAt: Math.floor(T / 1000), watchStartsAt: Math.floor((T + 2000) / 1000), watchEndsAt: Math.floor((T + 32_000) / 1000), outcome: 0 };
    const chain: CallChain = { readCall: async () => onChain };
    const bridge = new Bridge({ key, game: "lichess", source: new FakeSource("lichess"), mapper: { game: "lichess", map: () => [], watermark: () => 0, options: {} } as Mapper, transport: { start() {}, send: () => {}, async stop() {} } as never, log: new MemoryLog(10).log, clock: clock.now, tickMs: 60_000, sessionId: randomBytes(16), chain });
    const r = await bridge.openRelayCall({ subject: subjectOf(1), mode: 0, template: "chess.flag", params: { who: ["opponent"] }, watchAt: T + 2000, watchEndsAt: T + 32_000 });
    expect(r.ok).toBe(false);
    const ok = await bridge.openRelayCall({ subject: subjectOf(2), mode: 0, template: "chess.flag", params: {}, watchAt: T + 2000, watchEndsAt: T + 32_000 });
    expect(ok.error).toBeUndefined(); expect(ok.ok).toBe(true);
  });
});

describe("RT-C-7 the relay's clock never moves the Bridge clock", () => {
  it("a CS2 kill inside the window settles YES whatever serverTimeMs the relay says", async () => {
    const clock = new Clock();
    const T = Math.floor(clock.t / 1000) * 1000;
    clock.t = T;
    const key = testKey();
    let last = 0;
    const mapper: Mapper = {
      game: "cs2", options: {}, watermark: () => last,
      map: (r: RawRecord): FeedEvent[] => { last = Math.max(last, r.atMs); return [{ kind: r.ch as FeedEvent["kind"], atMs: r.atMs, payload: r.ch === "status" ? { state: "up" } : r.ch === "kill" ? { count: 1, total: 1, team: "CT", round: 1 } : {} }]; },
    };
    const frames: BridgeFrame[] = [];
    let hooks!: TransportHooks;
    const src = new FakeSource("cs2");
    const bridge = new Bridge({ key, game: "cs2", source: src, mapper, transport: { start(h: TransportHooks) { hooks = h; }, send: (f: BridgeFrame) => { frames.push(f); }, async stop() {} } as never, log: new MemoryLog(10).log, clock: clock.now, tickMs: 60_000, sessionId: randomBytes(16), trustRelayCalls: true });
    await bridge.start();
    src.push("status", "x");
    src.push("match_start", "x");
    expect(bridge.openCall({ subject: subjectOf(2), mode: 0, template: "cs2.kill", params: {}, watchAt: T + 2000, watchEndsAt: T + 32_000 }, "relay").ok).toBe(true);
    hooks.onServerTime(clock.now() + 9_900);
    hooks.onServerTime(clock.now() + 3_000);
    expect(bridge.now()).toBe(clock.now());
    clock.t = T + 25_000;
    src.push("kill", "x");
    clock.t = T + 26_000;
    bridge.tick();
    const settle = frames.find((f) => f.type === "settle");
    expect(settle?.type === "settle" && settle.outcome).toBe(OUTCOME.YES);
  });
});
