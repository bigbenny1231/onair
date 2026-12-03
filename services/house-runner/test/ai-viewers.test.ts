/** The AI plays only while someone watches its room: the gateway is asked nothing for an idle room, and the room falls back to scripted play. */
import { afterAll, describe, expect, it } from "vitest";
import { UciClient } from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiCoach, AiGateway } from "../src/ai.ts";
import { loadConfig } from "../src/config.ts";
import { headlineScheduleOf } from "../src/runner.ts";
import { makeEnv, T0 } from "./helpers.ts";

const engine = new UciClient(nodeStockfishTransport());
afterAll(() => engine.terminate());

describe("AI only while someone watches", () => {
  it("an idle gate refuses a job before any request, and the coach plays its scripted card", async () => {
    let requests = 0;
    const fetchImpl = async () => {
      requests += 1;
      return { ok: true, status: 200, json: async () => ({ status: "ok", output: { card: "long_ball", reason: "x" } }) };
    };
    const gw = new AiGateway({ url: "http://gateway.test", fetchImpl });
    let watched = true;
    gw.active = () => watched;
    const ctx = { team: 0 as const, windowId: 1, score: [0, 0] as [number, number], cards: ["press", "press"] as ["press", "press"], stats: { goals: [0, 0] as [number, number], shots: [0, 0] as [number, number], kicks: [0, 0] as [number, number], possession: [0, 0] as [number, number], half: [0, 0] as [number, number] }, matchSeconds: 10 };
    const coach = new AiCoach(0, gw, "claude-haiku-5-5");
    expect((await coach.pick(ctx)).source).toBe("ai");
    expect(requests).toBe(1);
    watched = false;
    expect((await coach.pick(ctx)).source).toBe("scripted");
    await expect(gw.run({ job: "headline_chess", input: {} })).rejects.toThrow(/no viewers/);
    expect(requests).toBe(1);
  });

  it("the Engine Room's all-day AI game asks the model only while the room is watched, and the game keeps airing", async () => {
    let asked = 0;
    const envRef: { env?: Awaited<ReturnType<typeof makeEnv>> } = {};
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/v1/fingerprint")) return { ok: false, status: 503, json: async () => ({}) };
      asked += 1;
      const legal = envRef.env!.runner.engineRoom!.sim.legalMoves();
      return { ok: true, status: 200, json: async () => ({ status: "ok", output: { move: legal[0] } }) };
    };
    const gateway = new AiGateway({ url: "http://gateway.test", deadlineMs: 2000, fetchImpl });
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, gateway, chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "claude-haiku-5-5" }] },
      cfg: { headlineUtc: "16:00", headlineDurationMs: 86_400_000, headlineModels: ["claude-haiku-5-5", "claude-haiku-5-5"], idlePauseMs: 60_000 },
    });
    envRef.env = env;
    await env.runUntil(T0 + 50_000, 500);
    const whileWatched = asked;
    expect(whileWatched).toBeGreaterThan(5);
    // past the idle time with nobody watching: no more model calls, but moves still air (the engine plays them)
    await env.runUntil(T0 + 70_000, 500);
    const atIdle = asked;
    const pliesAtIdle = env.of("ply", "engine-room").length;
    await env.runUntil(T0 + 130_000, 500);
    expect(asked).toBe(atIdle);
    expect(env.of("ply", "engine-room").length).toBeGreaterThan(pliesAtIdle + 10);
    // a viewer arrives: the model is asked again
    env.runner.viewers.touch(["engine-room"], env.clock.now());
    await env.runUntil(env.clock.now() + 20_000, 500);
    expect(asked).toBeGreaterThan(atIdle);
  }, 120_000);

  it("HEADLINE_DURATION_MS sets the headline game's length (default one hour, at most all day)", () => {
    expect(loadConfig({}).headlineDurationMs).toBe(3_600_000);
    expect(loadConfig({ HEADLINE_DURATION_MS: "86400000" }).headlineDurationMs).toBe(86_400_000);
    expect(() => loadConfig({ HEADLINE_DURATION_MS: "90000000" })).toThrow(/HEADLINE_DURATION_MS/);
    expect(headlineScheduleOf({ headlineUtc: "00:00", headlineModels: ["a", "b"], headlineDurationMs: 86_400_000 }, true)).toEqual({ utc: "00:00", durationMs: 86_400_000, models: ["a", "b"] });
    expect(headlineScheduleOf({ headlineUtc: "00:00", headlineModels: ["a", "b"] }, true)?.durationMs).toBe(3_600_000);
  });
});
