import { beforeEach, describe, expect, it } from "vitest";
import { services } from "./index";
import { engine } from "./engine";
import { toUnit } from "../math";

const { studio, shows, coins } = services;
const drain = async (g: AsyncGenerator<{ step: string; ok: boolean }>) => {
  const steps: string[] = [];
  for await (const s of g) steps.push(s.step);
  return steps;
};

beforeEach(() => {
  studio.resetDemo?.();
});

describe("mock creator", () => {
  it("starts as a visitor, not a creator", () => {
    expect(studio.profile()).toBeUndefined();
    expect(studio.own()).toBeUndefined();
    expect(studio.state().bond).toBe(0);
    expect(studio.state().registered).toBe(false);
  });

  it("runs the full life cycle: profile, bond, live, call, Show Coin, perks, reset", async () => {
    const profile = await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    expect(profile.hue).toMatch(/^hsl|^#/);
    expect(studio.own()?.stream.id).toBe("me-test_kitchen");
    expect(studio.own()?.creator.bond).toBe(0);

    // bond: refused below the Play minimum (1,000 pts = 10 SOL-equivalent), accepted at it
    await expect(studio.postBond({ amount: 500, mode: "play" })).rejects.toThrow("Bond must be at least 1,000 pts");
    expect(studio.state().bond).toBe(0);
    await expect(studio.goLive()).rejects.toThrow("Post your fair-play bond first");
    await studio.postBond({ amount: 1000, mode: "play" });
    expect(toUnit(studio.state().exposureCap, "play")).toBeCloseTo(800);
    expect(studio.own()?.creator.exposureCap).toBeCloseTo(8);

    // live
    const live = await studio.goLive();
    expect(live.streamKey.startsWith("live_")).toBe(true);
    expect(studio.state().live).toBe(true);
    await studio.endLive();
    expect(studio.state().live).toBe(false);
    await studio.goLive();

    // launch a call: exposure rises, the next call carries the typed question, over-cap is refused
    const before = studio.state().exposure;
    const result = await shows.launch!({ template: "call", question: "Does it land?", dur: "30s", exposure: 5, mode: "play" });
    expect(result.kind).toBe("call");
    expect(studio.state().exposure).toBeCloseTo(before + 5);
    expect(engine.current("me-test_kitchen").question).toBe("Does it land?");
    await expect(shows.launch!({ template: "call", question: "Again?", dur: "30s", exposure: 4, mode: "play" })).rejects.toThrow("Your bond only covers");

    // a segment market joins the stream; a challenge needs the Show Coin first
    await shows.launch!({ template: "seg", question: "Chat wins?", dur: "Segment", exposure: 1, mode: "play" });
    expect(studio.own()?.stream.markets).toBeGreaterThan(0);
    await expect(shows.launch!({ template: "chal", question: "Fund it", dur: "Stream", exposure: 0.5, mode: "play" })).rejects.toThrow("Launch your Show Coin first");
    await expect(shows.launch!({ template: "show", question: "Quiz", dur: "30s", exposure: 0.5, mode: "play" })).rejects.toThrow("Commit a Show pack first");

    // Show Coin: a duplicate ticker is screened out, then the real launch yields five steps
    await expect(drain(studio.launchCoin({ sym: "NOVA", name: "Nova Two", pitch: "Pick the next dish", mode: "play" }))).rejects.toThrow("copies an existing coin");
    expect(studio.state().screening?.status).toBe("failed");
    const steps = await drain(studio.launchCoin({ sym: "HAZE", name: "Haze Kitchen", pitch: "Pick the next dish", mode: "play" }));
    expect(steps).toHaveLength(5);
    expect(studio.own()?.coin?.sym).toBe("HAZE");
    expect(studio.state().screening?.status).toBe("passed");
    expect((await coins.list()).find((c) => c.sym === "HAZE")?.perks).toHaveLength(3);

    // perks: add, edit, limit, rising holder levels
    const perk = { tier: "Fan", name: "Gold chat", hold: 200000, desc: "Gold name in chat", icon: "chat" as const };
    await services.coins.savePerk!({ sym: "HAZE", perk, mode: "play" });
    expect((await coins.list()).find((c) => c.sym === "HAZE")?.perks).toHaveLength(4);
    await expect(services.coins.savePerk!({ sym: "HAZE", index: 0, perk: { ...perk, name: "Fan badge", hold: 20000 }, mode: "play" })).rejects.toThrow("Holder levels must rise");
    await services.coins.savePerk!({ sym: "HAZE", index: 0, perk: { ...perk, name: "Fan badge", hold: 1500 }, mode: "play" });
    expect((await coins.list()).find((c) => c.sym === "HAZE")?.perks[0].name).toBe("Fan badge");
    await services.coins.savePerk!({ sym: "HAZE", perk: { ...perk, name: "Silver chat", hold: 300000 }, mode: "play" });
    await services.coins.savePerk!({ sym: "HAZE", perk: { ...perk, name: "Ruby chat", hold: 400000 }, mode: "play" });
    await expect(services.coins.savePerk!({ sym: "HAZE", perk: { ...perk, name: "Too many", hold: 500000 }, mode: "play" })).rejects.toThrow("at most 6 perks");

    // reset: the creator, its stream and its coin are gone
    studio.resetDemo?.();
    expect(studio.own()).toBeUndefined();
    expect(studio.state().bond).toBe(0);
    expect((await coins.list()).some((c) => c.sym === "HAZE")).toBe(false);
    expect(engine.current("me-test_kitchen")).toBeUndefined();
  }, 30000);

  it("refuses a withdrawal while markets count against the bond, and allows it down to zero otherwise", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    await shows.launch!({ template: "call", question: "Does it land?", dur: "30s", exposure: 1, mode: "play" });
    await expect(studio.withdrawBond!({ amount: 500, mode: "play" })).rejects.toThrow("still count against this bond");
    studio.resetDemo?.();
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    await studio.withdrawBond!({ amount: 2000, mode: "play" });
    expect(studio.state().bond).toBe(0);
  });

  it("starts the sample demo creator and resets it", async () => {
    const p = await studio.startDemo!();
    expect(p.handle).toBe("demo_kitchen");
    expect(p.demo).toBe(true);
    expect(studio.own()?.stream.id).toBe("me-demo_kitchen");
    studio.resetDemo?.();
    expect(studio.profile()).toBeUndefined();
  });

  it("refuses a handle that another creator already has", async () => {
    await expect(studio.saveProfile({ name: "Copycat", handle: "novakettle", kind: "IRL" })).rejects.toThrow("is taken");
    expect(studio.profile()).toBeUndefined();
  });
});
