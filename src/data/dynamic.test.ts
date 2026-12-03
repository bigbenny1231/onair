import { describe, expect, it } from "vitest";
import { applyGates, mergeIndexed } from "./dynamic";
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

describe("applyGates", () => {
  it("copies the gate onto the stream and clears it", () => {
    const f = base();
    expect(applyGates(f.streams, cat, [{ id: "H", voidGateUntil: 123 }])).toBe(true);
    expect(f.streams[0]!.voidGateUntil).toBe(123);
    expect(applyGates(f.streams, cat, [{ id: "H", voidGateUntil: null }])).toBe(true);
    expect(f.streams[0]!.voidGateUntil).toBeUndefined();
  });
});
