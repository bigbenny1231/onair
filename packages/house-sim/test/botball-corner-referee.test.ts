/**
 * house-sim/0.1.1 Botball corner referee. Live on 2026-12-07 three cars pinned the ball in a corner for many minutes:
 * their kicks kept it moving faster than the slow-ball stall allows, so the referee never stepped in and the pinned
 * ball kept counting as shots. 0.1.1 counts the stall in a corner zone whatever the speed and then drops the ball at
 * the centre. Bundles committed under 0.1.0 must still replay under 0.1.0 rules.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { ARENA, BotballSim, initPhysics, type BotballFrame, type BotballSnapshot } from "../src/botball/sim.ts";
import { botballRulesFor, RULES_0_1_0, RULES_0_1_1, type BotballRules } from "../src/botball/rules.ts";
import { ByteWriter, bytesToHex, hexToBytes, sha256 } from "../src/bytes.ts";
import { SIM_VERSION, SIM_VERSIONS } from "../src/config.ts";
import { BOTBALL_QUESTIONS } from "../src/questions.ts";
import { verify } from "../src/verify.ts";
import { BotballWindow } from "../src/window.ts";
import { beacon, botballBundle, entropyFor, signer } from "./helpers.ts";

const V010 = "house-sim/0.1.0";
const V011 = "house-sim/0.1.1";
const opts = () => ({ chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) });
const ent = (tag: string, i: number) => sha256(new ByteWriter().ascii(tag).u32(i).finish());
const inCorner = (f: BotballFrame) => Math.abs(f.ball.x) > ARENA.halfLength - 3 && Math.abs(f.ball.y) > ARENA.halfWidth - 3;
const SHOTS_Q = BOTBALL_QUESTIONS.findIndex((q) => q.id === 104); // "Red takes 6 or more shots in the next 30 s?"

/**
 * A fresh match (seed "c", default cards, window entropy every 1650 ticks as at the live cadence) that under 0.1.0
 * rules ends up with three cars and the ball stuck in Blue's top-right corner from tick ~8264 on.
 */
function playMatch(rules: Readonly<BotballRules>, ticks: number, each?: (sim: BotballSim) => void): BotballSim {
  const sim = BotballSim.create(ent("c", 0), rules);
  for (let t = 0; t < ticks; t++) {
    if (t % 1650 === 0) sim.reseed(ent("cw", t));
    sim.step();
    each?.(sim);
  }
  return sim;
}

/** Runs `ticks` more ticks; returns the longest unbroken stay in a corner zone (ticks) and the referee drops seen. */
function watch(sim: BotballSim, ticks: number): { maxCorner: number; frees: number[]; goals: number } {
  let cur = 0, maxCorner = 0, goals = 0;
  const frees: number[] = [];
  sim.drainEvents();
  for (let t = 0; t < ticks; t++) {
    sim.step();
    cur = inCorner(sim.frame()) ? cur + 1 : 0;
    maxCorner = Math.max(maxCorner, cur);
    for (const e of sim.drainEvents()) {
      if (e.kind === "free") frees.push(e.tick);
      if (e.kind === "goal") goals += 1;
    }
  }
  return { maxCorner, frees, goals };
}

let pinned: BotballSnapshot;
let live011: BotballSnapshot;

beforeAll(async () => {
  await initPhysics();
  // 9000 ticks: the 0.1.0 pin is about 12 s old by then.
  const sim = playMatch(RULES_0_1_0, 9000);
  pinned = sim.snapshot();
  sim.free();
  // The same match under 0.1.1 at tick 5400: the window that follows it (helpers' bind, clock and entropy) has a corner drop.
  const live = playMatch(RULES_0_1_1, 5400);
  live011 = live.snapshot();
  live.free();
});

/** Re-runs a bundle's window under `rules`: its final state hash and the referee drops in it. */
async function replayUnder(b: Awaited<ReturnType<typeof botballBundle>>, rules: Readonly<BotballRules>): Promise<{ final: string; frees: number }> {
  if (b.initial.channel !== "botball") throw new Error("botball bundle");
  const w = new BotballWindow(b.initial.snapshot, entropyFor(hexToBytes(b.secret)), b.inputs, BOTBALL_QUESTIONS[SHOTS_Q]!.pred, rules);
  await w.begin();
  let frees = 0;
  while (!w.done()) {
    await w.step();
    frees += w.sim.drainEvents().filter((e) => e.kind === "free").length;
  }
  w.sim.free();
  return { final: bytesToHex(w.checkpoints.at(-1)!.stateHash), frees };
}

describe("Botball rule sets", () => {
  it("live version is 0.1.1 with the corner referee; 0.1.0 has none; unknown versions have no rules", () => {
    expect(SIM_VERSION).toBe(V011);
    expect(SIM_VERSIONS).toEqual([V010, V011]);
    expect(botballRulesFor(V010)).toEqual({ cornerReferee: false });
    expect(botballRulesFor(V011)).toEqual({ cornerReferee: true });
    expect(botballRulesFor("house-sim/0.0.9")).toBeNull();
    expect(botballRulesFor(undefined)).toBeNull();
    expect(botballRulesFor("toString")).toBeNull();
    expect(BotballSim.create().rules).toEqual(RULES_0_1_1);
  });
});

describe("corner referee (0.1.1)", () => {
  it("under 0.1.0 rules the cornered ball stays pinned: no referee, no goals, Red's shots pile up", () => {
    const sim = BotballSim.restore(pinned, RULES_0_1_0);
    expect(inCorner(sim.frame())).toBe(true);
    const shots0 = sim.game.stats.shots[0];
    const w = watch(sim, 1800);
    expect(w.frees).toEqual([]);
    expect(w.goals).toBe(0);
    expect(w.maxCorner).toBe(1800); // the whole 30 s in the corner
    expect(sim.game.stats.shots[0] - shots0).toBeGreaterThanOrEqual(6); // question 104 is a gift
    sim.free();
  });

  it("restoring that 0.1.0 snapshot under 0.1.1 rules frees the ball within 2.5 s and play goes on", () => {
    const sim = BotballSim.restore(pinned, RULES_0_1_1);
    const start = sim.game.tick;
    const w = watch(sim, 1800);
    expect(w.frees.length).toBeGreaterThanOrEqual(1);
    expect(w.frees[0]! - start).toBeLessThanOrEqual(150);
    expect(w.maxCorner).toBeLessThanOrEqual(150);
    sim.free();
  });

  it("the ball goes to the centre spot and the cars to their kickoff spots, score unchanged", () => {
    const sim = BotballSim.restore(pinned, RULES_0_1_1);
    const score = [...sim.game.score];
    for (let t = 0; t < 300; t++) {
      sim.step();
      if (sim.drainEvents().some((e) => e.kind === "free")) break;
    }
    const f = sim.frame();
    expect(f.ball).toEqual({ x: 0, y: 0, a: expect.any(Number) });
    expect(f.pause).toBeGreaterThan(0);
    expect(f.score).toEqual(score);
    expect(sim.game.stall).toBe(0);
    expect(sim.game.lastTouch).toBe(-1);
    sim.free();
  });

  it("changes nothing else: a match plays identically under both rule sets until the first corner drop", () => {
    const a = BotballSim.create(ent("c", 0), RULES_0_1_0);
    const b = BotballSim.create(ent("c", 0), RULES_0_1_1);
    let visits = 0, stay = 0, dropAt = -1;
    for (let t = 0; t < 9000; t++) {
      if (t % 1650 === 0) { a.reseed(ent("cw", t)); b.reseed(ent("cw", t)); }
      a.step();
      b.step();
      a.drainEvents();
      if (b.drainEvents().some((e) => e.kind === "free")) { dropAt = t; break; }
      expect(b.frame()).toEqual(a.frame());
      expect(b.game.stats).toEqual(a.game.stats);
      if (inCorner(a.frame())) { if (stay === 0) visits += 1; stay += 1; } else stay = 0;
    }
    expect(dropAt).toBeGreaterThan(0);
    // The drop came after a full 2.5 s in one corner (the old rules let that stay run on), while every earlier
    // visit to a corner (a ball rolling past or a short scramble) played out exactly as before.
    expect(stay).toBe(149);
    expect(visits).toBeGreaterThan(5);
    a.free();
    b.free();
  });

  it("is deterministic: same seed and entropy give the same state hash sequence twice", () => {
    const run = () => {
      const hashes: string[] = [];
      let frees = 0;
      const sim = playMatch(RULES_0_1_1, 12_000, (s) => {
        if (s.game.tick % 120 === 0) hashes.push(bytesToHex(s.stateHash()));
        frees += s.drainEvents().filter((e) => e.kind === "free").length;
      });
      sim.free();
      return { hashes, frees };
    };
    const a = run();
    expect(a.frees).toBeGreaterThanOrEqual(1);
    expect(run()).toEqual(a);
  });
});

describe("replay bundles under both versions", () => {
  it("a 0.1.0 window of the corner pin still verifies, under 0.1.0 rules (0.1.1 rules would give other hashes)", async () => {
    const b = await botballBundle({ from: pinned, simVersion: V010, cards: ["press", "press"], questionIndex: SHOTS_Q });
    expect(b.configParts.find((p) => p.key === "sim.version")!.value).toBe(V010);
    const r = await verify(b, opts());
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe("YES");
    // The same window replayed under the new rules diverges, so verify() really replays with the committed rules.
    expect((await replayUnder(b, RULES_0_1_0)).final).toBe(b.verdict.finalStateHash);
    const under011 = await replayUnder(b, RULES_0_1_1);
    expect(under011.frees).toBeGreaterThanOrEqual(1);
    expect(under011.final).not.toBe(b.verdict.finalStateHash);
  });

  it("an ordinary 0.1.0 window verifies too", async () => {
    const r = await verify(await botballBundle({ simVersion: V010 }), opts());
    expect(r.ok).toBe(true);
  });

  it("a 0.1.1 window with a corner drop in it verifies end to end (bind replay included)", async () => {
    const b = await botballBundle({ from: live011, cards: ["press", "press"], questionIndex: SHOTS_Q });
    expect(b.configParts.find((p) => p.key === "sim.version")!.value).toBe(V011);
    expect(b.sim.version).toBe(V011);
    const r = await verify(b, opts());
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    const mine = await replayUnder(b, RULES_0_1_1);
    expect(mine.frees).toBeGreaterThanOrEqual(1);
    expect(mine.final).toBe(b.verdict.finalStateHash);
    // Replayed under the old rules it would not match.
    expect((await replayUnder(b, RULES_0_1_0)).final).not.toBe(b.verdict.finalStateHash);
  });

  it("an unknown sim version is refused", async () => {
    const r = await verify(await botballBundle({ simVersion: "house-sim/0.0.9" }), opts());
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => !c.ok)?.name).toBe("config sim version is one this verifier replays");
  });
});
