/**
 * house-sim/0.1.1 on the runner: it commits sim.version 0.1.1 in the config root it posts at start, plays Botball under
 * the corner referee, and a saved state written by a 0.1.0 runner (here: a ball pinned in a corner, as seen live on
 * 2026-12-07) resumes under the new rules; the windows it then plays verify.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotballSim, ByteWriter, bytesToHex, initPhysics, RULES_0_1_0, sha256, SIM_VERSION, verify, type BotballSnapshot, type ReplayBundle } from "@onair/house-sim";
import { makeEnv, T0, testBeacon, testSigner } from "./helpers.ts";

const ent = (tag: string, i: number) => sha256(new ByteWriter().ascii(tag).u32(i).finish());

/** A 0.1.0 match (seed "c", default cards) with three cars and the ball stuck in a corner since tick ~8264. */
async function pinnedUnder010(): Promise<BotballSnapshot> {
  await initPhysics();
  const sim = BotballSim.create(ent("c", 0), RULES_0_1_0);
  for (let t = 0; t < 9000; t++) {
    if (t % 1650 === 0) sim.reseed(ent("cw", t));
    sim.step();
  }
  const snap = sim.snapshot();
  sim.free();
  return snap;
}

describe("house runner: Botball corner referee (house-sim/0.1.1)", () => {
  it("commits sim.version 0.1.1 in the config root it posts on chain at start", async () => {
    const env = await makeEnv({ channels: ["botball"] });
    expect(SIM_VERSION).toBe("house-sim/0.1.1");
    expect(env.runner.parts.find((p) => p.key === "sim.version")?.value).toBe("house-sim/0.1.1");
    const commit = env.chain.calls.find((c) => c.kind === "commitHouseConfig")!;
    expect((commit.args as { configRoot: string }).configRoot).toBe(bytesToHex(env.runner.configRoot));
    expect(env.runner.botball!.sim.rules.cornerReferee).toBe(true);
    await env.runner.stop();
  });

  it("a 0.1.0 save with the ball pinned in a corner resumes under 0.1.1: the referee frees it and the next window verifies", async () => {
    const a = await makeEnv({ channels: ["botball"] });
    await a.runUntil(T0 + 68_000);
    expect(a.of("verdict", "botball")).toHaveLength(1);
    await a.runner.stop();
    // Swap the saved world for the pinned 0.1.0 one (at the saved tick, so the house clock lines up).
    const file = join(a.dataDir, "state", "botball.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as { sim: { snapshot: BotballSnapshot } };
    const pinned = await pinnedUnder010();
    pinned.game.tick = saved.sim.snapshot.game.tick;
    saved.sim.snapshot = pinned;
    writeFileSync(file, JSON.stringify(saved));

    const b = await makeEnv({ channels: ["botball"], dataDir: a.dataDir, clockAt: T0 + 78_000 });
    expect(b.runner.botball!.sim.rules.cornerReferee).toBe(true);
    await b.runUntil(T0 + 78_000 + 63_000);
    const frees = b.of("pbp", "botball").filter((e) => e.kind === "free");
    expect(frees.length).toBeGreaterThanOrEqual(1);
    expect((frees[0]!.tick as number) - pinned.game.tick).toBeLessThanOrEqual(150);
    const v3 = b.of("verdict", "botball").find((v) => v.windowId === 3)!;
    expect(v3).toBeDefined();
    const bundle = JSON.parse(readFileSync(join(b.dataDir, "bundles", "botball", "3.json"), "utf8")) as ReplayBundle;
    expect(bundle.configParts.find((p) => p.key === "sim.version")?.value).toBe("house-sim/0.1.1");
    const r = await verify(bundle, { chains: [testBeacon.chain], expectedFeedKey: bytesToHex(testSigner.publicKey), expectedConfigRoot: bytesToHex(b.runner.configRoot) });
    expect(r.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.ok).toBe(true);
    await b.runner.stop();
  });
});
