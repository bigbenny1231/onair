import { afterAll, describe, expect, it } from "vitest";
import { BotballSim, initPhysics } from "../src/botball/sim.ts";
import { bytesToHex } from "../src/bytes.ts";
import { ChessSim } from "../src/chess/sim.ts";
import { UciClient } from "../src/chess/uci.ts";
import { dcos, dsin } from "../src/dmath.ts";
import { Prng } from "../src/prng.ts";
import { BotballWindow, EngineWindow } from "../src/window.ts";
import { nodeStockfishTransport } from "../node/index.ts";
import { closeEngine, engine, referenceBotballRun, seed } from "./helpers.ts";
import { BOTBALL_QUESTIONS, ENGINE_QUESTIONS } from "../src/questions.ts";

afterAll(() => closeEngine());

describe("Botball determinism", () => {
  it("same seed and inputs give the same state hash across runs", async () => {
    const a = await referenceBotballRun();
    const b = await referenceBotballRun();
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(3);
  });

  it("restoring a snapshot reproduces the original world bit for bit", async () => {
    await initPhysics();
    const sim = BotballSim.create(seed("snap"));
    for (let t = 0; t < 900; t++) sim.step();
    const snap = sim.snapshot();
    const copy = BotballSim.restore(JSON.parse(JSON.stringify(snap)));
    expect(bytesToHex(copy.stateHash())).toBe(bytesToHex(sim.stateHash()));
    for (let t = 0; t < 1200; t++) {
      sim.step();
      copy.step();
    }
    expect(bytesToHex(copy.stateHash())).toBe(bytesToHex(sim.stateHash()));
  });

  it("a window re-run from its snapshot matches checkpoint for checkpoint, and entropy changes play", async () => {
    await initPhysics();
    const sim = BotballSim.create(seed("w"));
    for (let t = 0; t < 300; t++) sim.step();
    const snap = sim.snapshot();
    const inputs = [{ offset: 0, actor: 0, payload: "card:press" }];
    const run = async (e: Uint8Array) => {
      const w = new BotballWindow(snap, e, inputs, BOTBALL_QUESTIONS[0]!.pred);
      await w.begin();
      while (!w.done()) await w.step();
      return w.checkpoints.map((c) => bytesToHex(c.stateHash));
    };
    const a = await run(seed("e1"));
    expect(await run(seed("e1"))).toEqual(a);
    const b = await run(seed("e2"));
    expect(b[0]).not.toBe(a[0]); // PRNG state is part of the hash
    expect(b[15]).not.toBe(a[15]);
  });
});

describe("Engine Room determinism", () => {
  it("two separate stockfish.wasm processes produce identical windows at fixed nodes", async () => {
    const e1 = engine();
    const e2 = new UciClient(nodeStockfishTransport());
    try {
      const s1 = await ChessSim.create(e1, { seed: seed("chess") });
      for (let t = 0; t < 6; t++) await s1.step(e1);
      const state = s1.snapshot();
      const run = async (e: UciClient) => {
        const w = new EngineWindow(state, e, seed("chess entropy"), [], ENGINE_QUESTIONS[0]!.pred);
        await w.begin();
        while (!w.done()) await w.step();
        return { hashes: w.checkpoints.map((c) => bytesToHex(c.stateHash)), moves: w.sim.state.moves.join(" ") };
      };
      const a = await run(e1);
      const b = await run(e2);
      expect(b).toEqual(a);
      expect(a.moves.split(" ").length).toBe(3 + 15);
    } finally {
      e2.terminate();
    }
  });
});

describe("deterministic helpers", () => {
  it("dsin/dcos track Math within 1e-9", () => {
    for (let a = -20; a <= 20; a += 0.0137) {
      expect(Math.abs(dsin(a) - Math.sin(a))).toBeLessThan(1e-9);
      expect(Math.abs(dcos(a) - Math.cos(a))).toBeLessThan(1e-9);
    }
  });

  it("xoshiro128** matches its reference first outputs", () => {
    // Reference: xoshiro128** with state [1, 2, 3, 4] (Blackman & Vigna reference C code).
    const p = new Prng([1, 2, 3, 4]);
    expect([p.nextU32(), p.nextU32(), p.nextU32()]).toEqual([11520, 0, 5927040]);
  });
});
