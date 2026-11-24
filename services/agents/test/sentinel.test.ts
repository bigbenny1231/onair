import { describe, expect, it } from "vitest";
import { verifyIntent } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { AgentKey } from "../src/keys.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { SentinelSeeder } from "../src/vaults/sentinel-seeder.js";
import { FakeGateway, NOW, snap } from "./helpers.js";

const P = defaultPolicies().play.sentinel;
const sentinelSnap = (over = {}) => snap({ kind: "sentinel", ...over });
const call = (id: string, locksIn = 12_000) => ({ mode: "play" as const, callId: id, streamId: "botball", locksAt: NOW.getTime() + locksIn });

describe("Sentinel seeds", () => {
  const mk = () => {
    const chain = new LoggingChainAdapter();
    const seeder = new SentinelSeeder(AgentKey.generate(), chain, P, undefined, () => NOW.getTime());
    seeder.updateSnapshot(sentinelSnap());
    return { chain, seeder };
  };

  it("seeds both sides with the same amount, signed by the Sentinel key", async () => {
    const { chain, seeder } = mk();
    const r = await seeder.onCallOpened(call("c1"));
    expect(r).toMatchObject({ status: "seeded", amountPerSide: "50000000" });
    const rec = chain.of("seedCall")[0]!;
    expect(rec.args).toEqual({ mode: "play", callId: "c1", streamId: "botball", amountPerSide: "50000000" });
    expect(verifyIntent(rec.intent, "seedCall", rec.args)).toBe(true);
  });

  it("skips calls already locked, already seeded, or with no snapshot", async () => {
    const { seeder } = mk();
    expect((await seeder.onCallOpened(call("late", -1))).reason).toBe("call_locked");
    await seeder.onCallOpened(call("c1"));
    expect((await seeder.onCallOpened(call("c1"))).reason).toBe("already_seeded");
    expect((await seeder.onCallOpened({ ...call("r1"), mode: "real" })).reason).toBe("no_snapshot");
  });

  it("stops seeding while paused, in a dispute, in drawdown or at max open seeds", async () => {
    for (const [over, reason] of [
      [{ paused: true }, "vault_paused"],
      [{ disputesOpen: 1 }, "dispute_open"],
      [{ drawdownBps: 9000 }, "drawdown_over_limit"],
    ] as const) {
      const { seeder } = mk();
      seeder.updateSnapshot(sentinelSnap(over));
      expect((await seeder.onCallOpened(call("x"))).reason).toBe(reason);
    }
    const chain = new LoggingChainAdapter();
    const seeder = new SentinelSeeder(AgentKey.generate(), chain, { ...P, sentinel: { ...P.sentinel!, maxOpenSeeds: 2 } }, undefined, () => NOW.getTime());
    seeder.updateSnapshot(sentinelSnap());
    await seeder.onCallOpened(call("a"));
    await seeder.onCallOpened(call("b"));
    expect((await seeder.onCallOpened(call("c"))).reason).toBe("max_open_seeds");
    seeder.onCallSettled("a");
    expect((await seeder.onCallOpened(call("c"))).status).toBe("seeded");
  });

  it("shrinks the seed to keep the minimum free share", async () => {
    const { seeder } = mk();
    // total 100k pts, min free 20%: free 20.04 pts above the floor leaves 0.02 pts per side
    seeder.updateSnapshot(sentinelSnap({ free: 20_000_040_000n, reserved: 79_999_960_000n, outstanding: 0n }));
    const r = await seeder.onCallOpened(call("tight"));
    expect(r.amountPerSide).toBe("20000");
  });

  it("never waits on a model: seeds go out while the gateway hangs forever", async () => {
    const hanging = new FakeGateway({ vault_review: { never: true }, coin_screening: { never: true } });
    const chain = new LoggingChainAdapter();
    const runner = new Runner({ gateway: hanging, chain, keys: loadKeys(undefined, true), policies: defaultPolicies(), now: () => NOW });
    // A Sentinel snapshot with high utilisation starts a discretionary review that never finishes...
    void runner.handle({ type: "vault_snapshot", snapshot: { kind: "sentinel", mode: "play", slot: 1, takenAt: NOW.toISOString(), free: "30000000000", reserved: "0", outstanding: "70000000000", paused: false, drawdownBps: 0, disputesOpen: 0 } });
    await new Promise((r) => setTimeout(r, 5));
    expect(hanging.jobs()).toContain("vault_review");
    // ...and the seed still goes out at once.
    const t0 = Date.now();
    const r: any = await runner.handle({ type: "call_opened", mode: "play", callId: "c9", streamId: "botball", locksAt: NOW.getTime() + 12_000 });
    expect(Date.now() - t0).toBeLessThan(50);
    expect(r.status).toBe("seeded");
    expect(chain.of("seedCall")).toHaveLength(1);
  });
});
