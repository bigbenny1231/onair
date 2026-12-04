import { describe, expect, it } from "vitest";
import { applyGates, mergeIndexed, publishedPerks } from "./dynamic";
import type { Coin, Creator, Stream } from "./types";

const base = () => ({ streams: [{ id: "botball", kind: "house", viewers: 5, markets: 0 }] as unknown as Stream[], creators: [] as Creator[], coins: [] as Coin[] });
const cat = { streams: [{ id: "botball", play: "H" }, { id: "me-ada", play: "S1" }], coins: [{ sym: "ADA", play: "M1" }] };
const rows = [{ id: "H", kind: "house" }, { id: "S1", title: "Ada live", category: "Music", coin: "M1", markets: 2, voidGateUntil: 4_000_000_000 }];
const coinRows = [{ mint: "M1", name: "Ada Coin", pitch: "Pick the set", hue: "120" }];

describe("mergeIndexed", () => {
  it("adds a creator's stream, creator and coin that the fixtures lack, once", () => {
    const f = base();
    expect(mergeIndexed(f, cat, rows, coinRows)).toBe(true);
    expect(f.streams.map((s) => s.id)).toEqual(["botball", "me-ada"]);
    expect(f.streams[1]).toMatchObject({ title: "Ada live", category: "Music", coin: "ADA", markets: 2, kind: "creator" });
    expect(f.creators[0]).toMatchObject({ id: "me-ada", handle: "ada" });
    expect(f.coins[0]).toMatchObject({ sym: "ADA", name: "Ada Coin", pitch: "Pick the set", creatorId: "me-ada" });
    expect(mergeIndexed(f, cat, rows, coinRows)).toBe(false);
    expect(f.streams).toHaveLength(2);
  });
  it("leaves fixture entries alone and falls back to the on-chain names", () => {
    const f = base();
    mergeIndexed(f, { streams: [{ id: "S9addr", play: "S9" }], coins: [{ sym: "ABCD", play: "M9" }] }, [{ id: "S9", title: "Stream 3" }], []);
    expect(f.streams[1]!.id).toBe("S9addr");
    expect(f.coins[0]).toMatchObject({ sym: "ABCD", name: "ABCD" });
    expect(f.streams[0]!.viewers).toBe(5);
  });
});

describe("mergeIndexed: a coin launched before its creator went live", () => {
  it("gets its creator from /v1/creators, keyed like the creator's stream, and no perk ladder the creator did not set", () => {
    const f = base();
    const c2 = { streams: [{ id: "botball", play: "H" }], coins: [{ sym: "RTX", play: "M2" }] };
    mergeIndexed(f, c2, [{ id: "H", kind: "house" }], [{ mint: "M2", name: "Retest", creatorId: "CR1" }], [{ id: "CR1", name: "Retest Dec3", handle: "@rt1313x" }]);
    expect(f.coins[0]).toMatchObject({ sym: "RTX", creatorId: "me-rt1313x" });
    expect(f.coins[0]!.perks).toEqual([]);
    expect(f.creators.find((c) => c.id === "me-rt1313x")).toMatchObject({ name: "Retest Dec3", handle: "rt1313x", coin: "RTX" });
    // the creator goes live later: the stream merges under the same creator id
    mergeIndexed(f, { streams: [...c2.streams, { id: "me-rt1313x", play: "S2" }], coins: c2.coins }, [{ id: "H", kind: "house" }, { id: "S2", title: "Retest live", coin: "M2" }], [{ mint: "M2", name: "Retest", creatorId: "CR1" }]);
    expect(f.streams.find((s) => s.id === "me-rt1313x")).toMatchObject({ creatorId: "me-rt1313x", coin: "RTX" });
    expect(f.creators.filter((c) => c.id === "me-rt1313x")).toHaveLength(1);
  });
  it("with no creator row yet, still lists a creator for the coin", () => {
    const f = base();
    mergeIndexed(f, { streams: [{ id: "botball", play: "H" }], coins: [{ sym: "ZZZ", play: "M3" }] }, [{ id: "H", kind: "house" }], [{ mint: "M3", creatorId: "4Py7vFaasUnxu9K22itK73yAVZr32bTfZfUq5kK5PLEk" }]);
    expect(f.creators.find((c) => c.id === f.coins[0]!.creatorId)).toBeTruthy();
  });
});

describe("applyGates", () => {
  it("copies the gate onto the stream and clears it", () => {
    const f = base();
    expect(applyGates(f.streams, cat, [{ id: "H", voidGateUntil: 123 }])).toBe(true);
    expect(f.streams[0]!.voidGateUntil).toBe(123);
    expect(applyGates(f.streams, cat, [{ id: "H", voidGateUntil: null }])).toBe(true);
    expect(f.streams[0]!.voidGateUntil).toBeUndefined();
  });
});

describe("mergeIndexed: a house channel's sample coin", () => {
  it("is dropped from a chain-listed stream when its Stream account holds no cataloged coin, and set from the coin it holds", () => {
    const mk = () => ({ streams: [{ id: "hilo", kind: "house", creatorId: "studio01", coin: "HILO" }] as unknown as Stream[], creators: [{ id: "studio01", coin: "HILO" }] as unknown as Creator[], coins: [] as Coin[] });
    const f = mk();
    expect(mergeIndexed(f, { streams: [{ id: "hilo", play: "H" }], coins: [] }, [{ id: "H", kind: "house" }], [])).toBe(true);
    expect(f.streams[0]!.coin).toBeUndefined();
    expect(f.creators[0]!.coin).toBeUndefined();
    const g = mk();
    mergeIndexed(g, { streams: [{ id: "hilo", play: "H" }], coins: [{ sym: "HILO", play: "MH" }] }, [{ id: "H", kind: "house", coin: "MH" }], []);
    expect(g.streams[0]!.coin).toBe("HILO");
    // a coin the catalog lists under the demo symbol that the house channel's account does not hold (a creator's HILO) is not put on it
    const h = mk();
    mergeIndexed(h, { streams: [{ id: "hilo", play: "H" }], coins: [{ sym: "HILO", play: "MCreator" }] }, [{ id: "H", kind: "house" }], []);
    expect(h.streams[0]!.coin).toBeUndefined();
  });
});

describe("mergeIndexed: bonds and the house creator", () => {
  it("copies the real bond, exposure and cap from /v1/creators onto a creator's stream creator, and keeps them fresh", () => {
    const f = base();
    const cr = [{ id: "CR9", name: "Ada", handle: "@ada", bond: 2, exposure: 0.4, exposureCap: 1.6 }];
    mergeIndexed(f, cat, [{ id: "H", kind: "house" }, { id: "S1", title: "Ada live", creatorId: "CR9" }], [], cr);
    expect(f.creators.find((c) => c.id === "me-ada")).toMatchObject({ bond: 2, exposure: 0.4, exposureCap: 1.6 });
    expect(mergeIndexed(f, cat, [{ id: "H", kind: "house" }, { id: "S1", title: "Ada live", creatorId: "CR9" }], [], [{ ...cr[0]!, exposure: 1 }])).toBe(true);
    expect(f.creators.find((c) => c.id === "me-ada")!.exposure).toBe(1);
  });
  it("a creator with no Creator row has no bond (0 / 0)", () => {
    const f = base();
    mergeIndexed(f, cat, rows, coinRows, []);
    expect(f.creators.find((c) => c.id === "me-ada")).toMatchObject({ bond: 0, exposure: 0, exposureCap: 0 });
  });
  it("points a house channel at the real house Creator account, with the indexer's text where it has some", () => {
    const f = { ...base(), streams: [{ id: "botball", kind: "house", creatorId: "studio02", title: "Botball", tagline: "Two AI coaches", segment: "Live", viewers: 0, markets: 0 }] as unknown as Stream[] };
    const houseRow = { id: "HC", name: "Onair House", handle: "@onair", house: true, verified: true, bond: 5, exposure: 1, exposureCap: 4 };
    mergeIndexed(f, { streams: [{ id: "botball", play: "H" }], coins: [] }, [{ id: "H", kind: "house", creatorId: "HC", title: "House channel 0", segment: "Call 12", tagline: "" }], [], [houseRow]);
    expect(f.streams[0]).toMatchObject({ creatorId: "HC", title: "Botball", tagline: "Two AI coaches", segment: "Call 12" });
    expect(f.creators.find((c) => c.id === "HC")).toMatchObject({ name: "Onair House", house: true, bond: 5, exposure: 1, exposureCap: 4 });
  });
});

describe("publishedPerks", () => {
  it("keeps well-formed creator perks and drops anything else", () => {
    expect(publishedPerks(undefined)).toEqual([]);
    expect(publishedPerks([{ tier: "Fan", name: "Badge", hold: 10, desc: "", icon: "chat" }, { tier: "Voter", name: "Votes", hold: 100, icon: "vote" }]).map((p) => p.hold)).toEqual([10, 100]);
    expect(publishedPerks([{ name: "Badge", hold: 100 }, { name: "Votes", hold: 10 }])).toEqual([]);
  });
});
