import { describe, expect, it } from "vitest";
import { pubkeyBytes } from "../src/bytes.ts";
import { templateById, TEMPLATES, uncovered, validateCall, type CallSpec, type SeqEvent } from "../src/calls.ts";
import { OUTCOME } from "../src/protocol.ts";
import type { FeedEvent } from "../src/sources/source.ts";
import { subjectOf } from "./helpers.ts";

let seq = 0;
const ev = (kind: FeedEvent["kind"], atMs: number, payload: Record<string, unknown> = {}, tMs?: number): SeqEvent => ({ seq: ++seq, ev: tMs === undefined ? { kind, atMs, payload } : { kind, atMs, tMs, payload } });
const up = (t: number) => ev("status", t, { state: "up" });
const call = (template: string, a: number, b: number, params: Record<string, unknown> = {}): CallSpec => ({ subject: subjectOf(1), mode: 0, template, params, watchAt: a, watchEndsAt: b });
const judge = (c: CallSpec, events: SeqEvent[], watermark: number, now = watermark) => templateById(c.template)!.decide({ call: c, events, watermark, now, maxLagMs: 60_000 });

describe("call validation", () => {
  it("accepts good calls and refuses wrong game, bad params, bad windows and bad subjects", () => {
    const ok = call("rl.goal", 1000, 31_000, { team: "streamer" });
    expect(validateCall(ok, "rocket-league", pubkeyBytes)).toBeNull();
    expect(validateCall(ok, "lichess", pubkeyBytes)).toMatch(/for rocket-league/);
    expect(validateCall({ ...ok, params: { team: "green" } }, "rocket-league", pubkeyBytes)).toMatch(/team/);
    expect(validateCall({ ...ok, watchEndsAt: 1000 }, "rocket-league", pubkeyBytes)).toMatch(/window/);
    expect(validateCall({ ...ok, subject: "not-a-key!" }, "rocket-league", pubkeyBytes)).toMatch(/subject/);
    expect(validateCall({ ...ok, mode: 2 as 0 }, "rocket-league", pubkeyBytes)).toMatch(/mode/);
    expect(validateCall({ ...ok, template: "chess.nope" }, "rocket-league", pubkeyBytes)).toMatch(/unknown/);
    expect(TEMPLATES.every((t) => t.question({}).endsWith("?"))).toBe(true);
  });
});

describe("window templates", () => {
  const base = () => [up(0), ev("match_start", 100)];

  it("YES on a matching event inside the window, even before the window has ended", () => {
    const es = [...base(), ev("goal", 5000, { teamName: "blue", side: "streamer" })];
    const d = judge(call("rl.goal", 1000, 31_000), es, 6000)!;
    expect(d.outcome).toBe(OUTCOME.YES);
    expect(d.leaves).toContain(es[2]!.seq);
    expect(d.leaves).toContain(es[1]!.seq); // the match start is evidence the game was on
  });

  it("waits while the feed has not passed the window end, then NO", () => {
    const es = [...base(), ev("goal", 500), ev("save", 2000)];
    expect(judge(call("rl.goal", 1000, 31_000), es, 20_000)).toBeNull();
    expect(judge(call("rl.goal", 1000, 31_000), es, 31_001)!.outcome).toBe(OUTCOME.NO);
  });

  it("team params use the streamer side and void when it is unknown", () => {
    const es = [...base(), ev("goal", 5000, { teamName: "orange", side: null })];
    expect(judge(call("rl.goal", 1000, 31_000, { team: "orange" }), es, 40_000)!.outcome).toBe(OUTCOME.YES);
    expect(judge(call("rl.goal", 1000, 31_000, { team: "blue" }), es, 40_000)!.outcome).toBe(OUTCOME.NO);
    expect(judge(call("rl.goal", 1000, 31_000, { team: "streamer" }), es, 40_000)!.outcome).toBe(OUTCOME.VOID);
  });

  it("VOID when the feed went down or gapped in the window and no YES was seen", () => {
    const down = [...base(), ev("status", 10_000, { state: "down" }), ev("status", 12_000, { state: "up" })];
    expect(judge(call("rl.goal", 1000, 31_000), down, 40_000)!.outcome).toBe(OUTCOME.VOID);
    const gap = [...base(), ev("status", 20_000, { state: "gap", fromMs: 15_000, toMs: 20_000 })];
    const d = judge(call("rl.goal", 1000, 31_000), gap, 40_000)!;
    expect(d.outcome).toBe(OUTCOME.VOID);
    expect(d.leaves).toContain(gap[2]!.seq);
    // a goal before the gap still counts
    const yes = [...base(), ev("goal", 5000), ev("status", 20_000, { state: "gap", fromMs: 15_000, toMs: 20_000 })];
    expect(judge(call("rl.goal", 1000, 31_000), yes, 40_000)!.outcome).toBe(OUTCOME.YES);
    // never connected at all
    expect(judge(call("rl.goal", 1000, 31_000), [ev("match_start", 100)], 40_000)!.outcome).toBe(OUTCOME.VOID);
    expect(uncovered([up(0), ev("status", 5, { state: "down" })]).at(-1)!.to).toBe(Number.POSITIVE_INFINITY);
  });

  it("VOID when nothing was being played, or when the feed never catches up", () => {
    expect(judge(call("rl.goal", 1000, 31_000), [up(0)], 40_000)!.outcome).toBe(OUTCOME.VOID);
    const ended = [...base(), ev("match_end", 500, {})];
    expect(judge(call("rl.goal", 1000, 31_000), ended, 40_000)!.outcome).toBe(OUTCOME.VOID);
    expect(judge(call("rl.goal", 1000, 31_000), base(), 20_000, 31_000 + 60_001)!.outcome).toBe(OUTCOME.VOID);
  });

  it("an end event inside the window settles NO early", () => {
    const es = [...base(), ev("match_end", 9000, { winnerTeam: 0 })];
    expect(judge(call("rl.goal", 1000, 31_000), es, 9001)!.outcome).toBe(OUTCOME.NO);
  });

  it("chess: uses the dated move time (tMs), not the arrival time", () => {
    const es = [up(0), ev("game_start", 100, { queens: 2 }), ev("check", 33_000, { by: "opponent" }, 29_000)];
    expect(judge(call("chess.check", 1000, 31_000), es, 34_000)!.outcome).toBe(OUTCOME.YES);
    const late = [up(0), ev("game_start", 100, { queens: 2 }), ev("check", 33_000, { by: "opponent" }, 32_000)];
    expect(judge(call("chess.check", 1000, 31_000), late, 34_000)!.outcome).toBe(OUTCOME.NO);
    expect(judge(call("chess.check", 1000, 31_000, { by: "streamer" }), es, 34_000)!.outcome).toBe(OUTCOME.NO);
  });

  it("chess.queens_off voids if a queen is already gone and says YES when both come off", () => {
    const gone = [up(0), ev("game_start", 100, { queens: 2 }), ev("move", 500, { queens: 1 }, 500)];
    expect(judge(call("chess.queens_off", 1000, 31_000), gone, 40_000)!.outcome).toBe(OUTCOME.VOID);
    const trade = [up(0), ev("game_start", 100, { queens: 2 }), ev("move", 5000, { queens: 1 }, 5000), ev("move", 6000, { queens: 0 }, 6000)];
    expect(judge(call("chess.queens_off", 1000, 31_000), trade, 7000)!.outcome).toBe(OUTCOME.YES);
  });

  it("chess.flag: the streamer losing on time is YES; any other end is NO", () => {
    const flag = [up(0), ev("game_start", 100), ev("game_end", 9000, { status: "outoftime", result: "loss" })];
    expect(judge(call("chess.flag", 1000, 31_000), flag, 9001)!.outcome).toBe(OUTCOME.YES);
    expect(judge(call("chess.flag", 1000, 31_000, { who: "opponent" }), flag, 9001)!.outcome).toBe(OUTCOME.NO);
    const resign = [up(0), ev("game_start", 100), ev("game_end", 9000, { status: "resign", result: "loss" })];
    expect(judge(call("chess.flag", 1000, 31_000), resign, 9001)!.outcome).toBe(OUTCOME.NO);
  });

  it("a resync inside the window voids a move-based call", () => {
    const es = [up(0), ev("game_start", 100), ev("resync", 5000, {})];
    expect(judge(call("chess.capture", 1000, 31_000), es, 40_000)!.outcome).toBe(OUTCOME.VOID);
  });
});

describe("until templates", () => {
  it("chess.win waits for the game end and maps win / loss / draw / void", () => {
    const start = [up(0), ev("game_start", 100)];
    expect(judge(call("chess.win", 1000, 31_000), start, 99_000)).toBeNull();
    for (const [result, out] of [["win", OUTCOME.YES], ["loss", OUTCOME.NO], ["draw", OUTCOME.NO], ["void", OUTCOME.VOID]] as const) {
      const es = [...start, ev("game_end", 120_000, { result })];
      expect(judge(call("chess.win", 1000, 31_000), es, 120_001)!.outcome).toBe(out);
    }
    expect(judge(call("chess.win", 1000, 31_000), [up(0)], 2000)!.outcome).toBe(OUTCOME.VOID);
  });

  it("rl.match_win and cs2.round_win", () => {
    const rl = [up(0), ev("match_start", 0), ev("match_end", 50_000, { winnerTeam: 1, teamName: "orange", side: "opponent", abandoned: false })];
    expect(judge(call("rl.match_win", 1000, 31_000), rl, 60_000)!.outcome).toBe(OUTCOME.NO);
    expect(judge(call("rl.match_win", 1000, 31_000, { team: "orange" }), rl, 60_000)!.outcome).toBe(OUTCOME.YES);
    const ab = [up(0), ev("match_start", 0), ev("match_end", 50_000, { abandoned: true, side: null })];
    expect(judge(call("rl.match_win", 1000, 31_000), ab, 60_000)!.outcome).toBe(OUTCOME.VOID);
    const cs = [up(0), ev("round_start", 0), ev("round_end", 40_000, { winTeam: "CT", side: "streamer" })];
    expect(judge(call("cs2.round_win", 1000, 31_000), cs, 60_000)!.outcome).toBe(OUTCOME.YES);
    expect(judge(call("cs2.round_win", 1000, 31_000, { team: "T" }), cs, 60_000)!.outcome).toBe(OUTCOME.NO);
  });
});
