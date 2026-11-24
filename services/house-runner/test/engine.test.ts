/** Engine Room with the real single-thread stockfish.wasm (child process), on a manual clock. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex, UciClient, verify, type ReplayBundle } from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiGateway, llmMove } from "../src/ai.ts";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const engine = new UciClient(nodeStockfishTransport());
afterAll(() => engine.terminate());

const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe("Engine Room channel", () => {
  it("plays house engines through a window whose bundle verifies", async () => {
    const env = await makeEnv({ channels: ["engine-room"], overrides: { engine } });
    await env.runUntil(T0 + 52_000, 500);
    const v = env.of("verdict", "engine-room")[0]!;
    expect(v.outcome === "YES" || v.outcome === "NO").toBe(true);
    const watch = env.events.find((e) => e.type === "phase" && e.phase === "watch")!;
    expect((watch.startTick as number) % 2).toBe(0);
    expect(env.of("ply", "engine-room").length).toBeGreaterThan(15);
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    const r = await verify(bundle, { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(env.runner.configRoot) });
    expect(failed(r)).toEqual([]);
    expect(bundle.inputs).toHaveLength(0);
  });

  it("headline game: LLM moves via the gateway become signed inputs (illegal tries counted) and replay", async () => {
    let calls = 0;
    // Mock gateway: the first try at each move is illegal, the second is a legal move of the live position.
    const envRef: { env?: Awaited<ReturnType<typeof makeEnv>> } = {};
    const fetchImpl = async (_url: string, init: { body: string }) => {
      calls += 1;
      const { input } = JSON.parse(init.body) as { input: string };
      const { attempt } = JSON.parse(input) as { attempt: number };
      const legal = envRef.env!.runner.engineRoom!.sim.legalMoves();
      return { ok: true, status: 200, json: async () => ({ text: attempt === 1 ? "a1a1" : `I play ${legal[legal.length - 1]}` }) };
    };
    const gateway = new AiGateway({ url: "http://gateway.test", deadlineMs: 2000, fetchImpl });
    const env = await makeEnv({
      channels: ["engine-room"],
      overrides: { engine, gateway, chessPlayers: [{ kind: "input", name: "claude-haiku-5-5" }, { kind: "input", name: "gemini-flash" }] },
      cfg: { headlineUtc: "" },
    });
    envRef.env = env;
    await env.runUntil(T0 + 52_000, 500);
    expect(calls).toBeGreaterThan(20);
    const bundle = JSON.parse(readFileSync(join(env.dataDir, "bundles", "engine-room", "1.json"), "utf8")) as ReplayBundle;
    expect(bundle.inputs.length).toBe(15);
    for (const i of bundle.inputs) expect(i.payload).toMatch(/^move:[a-h][1-8][a-h][1-8][qrbn]? ill:1$/);
    const r = await verify(bundle, { engine, chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey) });
    expect(failed(r)).toEqual([]);
    expect(env.runner.engineRoom!.sim.state.illegal[0]).toBeGreaterThan(0);
  });

  it("llmMove falls back to the engine when the gateway is down", async () => {
    const gateway = new AiGateway({ url: "http://127.0.0.1:1", deadlineMs: 300 });
    const got = await llmMove({ gateway, model: "m", fen: "", moves: [], legal: ["e2e4", "d2d4", "g1f3", "c2c4", "e2e3"], engine, fallbackNodes: 2000 });
    expect(got.source).toBe("engine");
    expect(["e2e4", "d2d4", "g1f3", "c2c4", "e2e3"]).toContain(got.uci);
  });
});
