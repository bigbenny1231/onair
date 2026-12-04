// House channels never keep a demo coin symbol on a chain build, and the cost to reach a holding past the curve end is unknown ("—"), not ~1e6 SOL.
import { describe, expect, it, vi } from "vitest";
import { dropSampleStreamCoins, mergeIndexed } from "./dynamic";
import type { Coin, Creator, Stream } from "./types";

const fixtures = () => ({
  streams: [
    { id: "botball", kind: "house", creatorId: "studio02", coin: "BOTS", viewers: 0, markets: 0 },
    { id: "night-run", kind: "creator", creatorId: "nova", coin: "NOVA", viewers: 0, markets: 0 },
  ] as unknown as Stream[],
  creators: [{ id: "studio02", house: true, coin: "BOTS" }, { id: "nova", coin: "NOVA" }] as unknown as Creator[],
  coins: [] as Coin[],
});

describe("a house channel's coin is the one its Stream account holds", () => {
  it("a creator's real $BOTS does not land on Botball: the house row has no coin, so the demo symbol goes", () => {
    const f = fixtures();
    const cat = { streams: [{ id: "botball", play: "H" }, { id: "me-bob", play: "S1" }], coins: [{ sym: "BOTS", play: "MintBob" }] };
    mergeIndexed(f, cat, [{ id: "H", kind: "house", creatorId: "HouseCr" }, { id: "S1", title: "Bob live", coin: "MintBob" }], [{ mint: "MintBob", name: "Bob Bots" }]);
    expect(f.streams.find((s) => s.id === "botball")!.coin).toBeUndefined();
    expect(f.streams.find((s) => s.id === "me-bob")!.coin).toBe("BOTS");
    expect(f.coins.find((c) => c.sym === "BOTS")!.creatorId).toBe("me-bob");
  });
  it("a house channel whose Stream account holds a cataloged coin mint shows that coin's symbol", () => {
    const f = fixtures();
    const cat = { streams: [{ id: "botball", play: "H" }], coins: [{ sym: "HSE", play: "MintHouse" }] };
    expect(mergeIndexed(f, cat, [{ id: "H", kind: "house", coin: "MintHouse" }], [{ mint: "MintHouse", name: "House coin" }])).toBe(true);
    expect(f.streams.find((s) => s.id === "botball")!.coin).toBe("HSE");
  });
});

describe("dropSampleStreamCoins (chain build, before the catalog merges)", () => {
  it("drops every house channel's coin, and any other stream's coin the catalog does not name", () => {
    const f = fixtures();
    expect(dropSampleStreamCoins(f, { coins: [{ sym: "BOTS", play: "MintBob" }, { sym: "NOVA", play: "MintNova" }] })).toBe(true);
    expect(f.streams.find((s) => s.id === "botball")!.coin).toBeUndefined(); // BOTS is real, but a creator's: not the house channel's
    expect(f.streams.find((s) => s.id === "night-run")!.coin).toBe("NOVA");
    expect(f.creators.find((c) => c.id === "studio02")!.coin).toBeUndefined();
    const g = fixtures();
    dropSampleStreamCoins(g, undefined);
    expect(g.streams.every((s) => s.coin === undefined)).toBe(true);
    expect(g.creators.every((c) => c.coin === undefined)).toBe(true);
  });
});

describe("costForTokens", () => {
  it("returns NaN (shown as —) when even the search's cap does not buy the holding", async () => {
    const { api, costForTokens, money } = await import("./index");
    // a curve that ends at 1000 tokens: no amount of SOL buys 5000
    const spy = vi.spyOn(api.coins, "quote").mockImplementation((_s, sol) => ({ tokens: Math.min(1000, sol * 100), avg: 0, impact: 0, after: 0 }));
    try {
      expect(costForTokens("ZED", 500)).toBeCloseTo(5, 3);
      expect(costForTokens("ZED", 5000)).toBeNaN();
      expect(money(costForTokens("ZED", 5000), "real")).toBe("—");
    } finally { spy.mockRestore(); }
  });
});
