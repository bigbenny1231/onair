import { beforeEach, describe, expect, it, vi } from "vitest";
import { services } from "./index";
import { engine, resolveHooks } from "./engine";
import { toUnit } from "../math";
import { coins as coinRegistry } from "../fixtures";
import { SHOW_MS, VERDICT_MS } from "../timing";
import { momentsFor } from "../../components/coins/model";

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
    // a duplicate level (equal to the second tier) is refused once the list is sorted
    await expect(services.coins.savePerk!({ sym: "HAZE", index: 0, perk: { ...perk, name: "Fan badge", hold: 10000 }, mode: "play" })).rejects.toThrow("Holder levels must rise");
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

  it("keeps a perk below the top tier: the list is sorted before the rising check", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 1000, mode: "play" });
    await drain(studio.launchCoin({ sym: "HAZE", name: "Haze Kitchen", pitch: "Pick the next dish", mode: "play" }));
    await services.coins.savePerk!({ sym: "HAZE", perk: { tier: "Fan", name: "Mid chat", hold: 5000, desc: "Mid name in chat", icon: "chat" as const }, mode: "play" });
    expect((await coins.list()).find((c) => c.sym === "HAZE")?.perks.map((p) => p.hold)).toEqual([1000, 5000, 10000, 100000]);
  }, 30000);

  it("credits the market fee on trading volume, not when the market opens", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    const r = await shows.launch!({ template: "seg", question: "Chat wins?", dur: "Segment", exposure: 1, mode: "play" });
    expect(studio.state().fees30d.markets).toBe(0);
    await services.markets.buy!({ id: r.id, side: "YES", amount: 500, mode: "play" });
    // 500 pts is 5 SOL; the pm-AMM creator fee is 0.5% of it
    expect(studio.state().fees30d.markets).toBeCloseTo(5 * 0.005);
  });

  it("credits the Show Coin row when the coin trades, and not for other coins", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 1000, mode: "play" });
    await drain(studio.launchCoin({ sym: "HAZE", name: "Haze Kitchen", pitch: "Pick the next dish", mode: "play" }));
    expect(studio.state().fees30d.coin).toBe(0);
    await services.coins.buy!({ sym: "HAZE", sol: 2, mode: "play" });
    const afterBuy = studio.state().fees30d.coin;
    expect(afterBuy).toBeCloseTo(0.02);
    const held = coins.held("HAZE", "play");
    await services.coins.sell!({ sym: "HAZE", tokens: held, mode: "play" });
    expect(studio.state().fees30d.coin).toBeGreaterThan(afterBuy);
    // another coin's trade does not touch the creator's row
    const beforeOther = studio.state().fees30d.coin;
    await services.coins.buy!({ sym: "NOVA", sol: 2, mode: "play" });
    expect(studio.state().fees30d.coin).toBe(beforeOther);
  });

  it("releases a call's exposure when it resolves, and a segment's when the stream ends", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 1000, mode: "play" }); // cap 8 SOL
    await shows.launch!({ template: "call", question: "Does it land?", dur: "30s", exposure: 5, mode: "play" });
    await shows.launch!({ template: "seg", question: "Chat wins?", dur: "Segment", exposure: 1.5, mode: "play" });
    expect(studio.state().exposure).toBeCloseTo(6.5);
    // the call resolves: its 5 SOL comes off the bond, the segment's stays until the stream ends
    resolveHooks.emit({ ...engine.current("me-test_kitchen"), status: "resolved", outcome: "YES" });
    expect(studio.state().exposure).toBeCloseTo(1.5);
    // a second call now fits under the cap again
    await shows.launch!({ template: "call", question: "Again?", dur: "30s", exposure: 5, mode: "play" });
    await studio.endLive();
    expect(studio.state().exposure).toBeCloseTo(5);
    studio.resetDemo?.();
    expect(studio.state().exposure).toBe(0);
  });

  it("shows the bond as withdrawable when no market counts against it", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    expect(studio.state().withdrawable).toBeCloseTo(20);
    await shows.launch!({ template: "call", question: "Does it land?", dur: "30s", exposure: 1, mode: "play" });
    expect(studio.state().withdrawable).toBe(0);
  });

  it("counts calls put on air, even after their exposure is released", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    expect((studio.state() as { callsAired?: number }).callsAired ?? 0).toBe(0);
    await shows.launch!({ template: "call", question: "Does it land?", dur: "30s", exposure: 1, mode: "play" });
    expect((studio.state() as { callsAired?: number }).callsAired).toBe(1);
    await studio.endLive();
    expect((studio.state() as { callsAired?: number }).callsAired).toBe(1);
  });

  it("gives the creator's stream one viewer count, zero off air", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    expect(studio.own()?.stream.viewers).toBe(0);
    await studio.goLive();
    const live = studio.own()?.stream.viewers ?? 0;
    expect(live).toBeGreaterThan(0);
    await studio.endLive();
    expect(studio.own()?.stream.viewers).toBe(0);
  });

  it("puts the typed question on air at once, even while the current call is already in its watch window", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    await studio.goLive();
    const first = engine.current("me-test_kitchen");
    // Move the clock past the lock and the window's start; the engine's own tick walks the call into its watch window.
    const spy = vi.spyOn(Date, "now").mockReturnValue(first.watchAt + 1000);
    try {
      for (let i = 0; i < 40 && engine.current("me-test_kitchen").status !== "watch"; i++) await new Promise((r) => setTimeout(r, 100));
      expect(engine.current("me-test_kitchen").status).toBe("watch");
      expect(engine.current("me-test_kitchen").question).not.toBe("Does the pan flip?");

      await shows.launch!({ template: "call", question: "Does the pan flip?", dur: "30s", exposure: 1, mode: "play" });
      // The live call (same id, same window) carries the creator's question now, not the placeholder.
      const live = engine.current("me-test_kitchen");
      expect(live.question).toBe("Does the pan flip?");
      expect(live.id).toBe(first.id);
      expect(live.status).toBe("watch");
    } finally {
      spy.mockRestore();
    }
  }, 20000);

  it("loads a launched Show Coin on its detail route: the lookup finds it, its price and curve read, and its holder moments render before any vote", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 1000, mode: "play" });
    await drain(studio.launchCoin({ sym: "HAZE", name: "Haze Kitchen", pitch: "Pick the next dish", mode: "play" }));
    const streamId = studio.own()!.stream.id;

    // CoinDetail (src/routes/Coins.tsx) and the holder panels look the coin up by ticker in the same registry.
    const coin = coinRegistry.find((c) => c.sym === "HAZE");
    expect(coin).toBeDefined();
    expect(coin!.votes).toEqual([]);
    expect(services.streams.creator(coin!.creatorId)?.name).toBe("Test Kitchen");
    expect(services.coins.price("HAZE")).toBeGreaterThan(0);
    expect(Number.isFinite(services.coins.quote("HAZE", 0).after)).toBe(true);

    // Holder moments: with no vote open there is no vote card, and the holder call still renders.
    const moments = momentsFor(coin!, streamId);
    expect(moments.map((m) => m.level)).toEqual([2]);
    expect(moments[0].title).toBeTruthy();

    studio.resetDemo?.();
    expect(coinRegistry.some((c) => c.sym === "HAZE")).toBe(false);
  });

  it("keeps the creator's question on air for the following calls until the creator puts a new one on air", async () => {
    await studio.saveProfile({ name: "Test Kitchen", handle: "test_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 2000, mode: "play" });
    await studio.goLive();
    const sid = "me-test_kitchen";
    await shows.launch!({ template: "call", question: "Does the pan flip?", dur: "30s", exposure: 1, mode: "play" });
    expect(engine.current(sid).question).toBe("Does the pan flip?");

    // Move the clock past each call's verdict and the result's hold, so the engine opens the next call on its own tick.
    const spy = vi.spyOn(Date, "now");
    const nextRound = async () => {
      const before = engine.current(sid);
      spy.mockReturnValue(before.watchEndsAt + VERDICT_MS + SHOW_MS + 1000);
      for (let i = 0; i < 80 && engine.current(sid).id === before.id; i++) await new Promise((r) => setTimeout(r, 100));
      expect(engine.current(sid).id).not.toBe(before.id);
    };
    try {
      // the first call resolves: the next call keeps the creator's question (it used to fall back to "What happens next?")
      await nextRound();
      expect(engine.current(sid).question).toBe("Does the pan flip?");
      await nextRound();
      expect(engine.current(sid).question).toBe("Does the pan flip?");

      // a new question put on air replaces it for the calls after
      await shows.launch!({ template: "call", question: "Is the pan hot?", dur: "30s", exposure: 1, mode: "play" });
      expect(engine.current(sid).question).toBe("Is the pan hot?");
      await nextRound();
      expect(engine.current(sid).question).toBe("Is the pan hot?");
    } finally {
      spy.mockRestore();
    }
    studio.resetDemo?.();
  }, 30000);
});
