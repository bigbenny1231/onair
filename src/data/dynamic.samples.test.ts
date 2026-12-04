/** A chain build lists only the Show Coins the chain has: the sample coins go, and a coin the catalog names under a sample's symbol comes back with the indexer's meta and no sample figures. */
import { describe, expect, it } from "vitest";
import type { Coin, Creator, Stream } from "./types";
import { coins as fxCoins, creators as fxCreators, streams as fxStreams } from "./fixtures";
import { dropSampleCoins, mergeIndexed } from "./dynamic";

const copyOf = () => ({ streams: fxStreams.map((s) => ({ ...s })) as Stream[], creators: fxCreators.map((c) => ({ ...c })) as Creator[], coins: fxCoins.map((c) => ({ ...c })) as Coin[] });

describe("dropSampleCoins", () => {
  it("removes every sample coin, so /coins/HILO and search find nothing the chain lacks", () => {
    const f = copyOf();
    expect(dropSampleCoins(f)).toBe(true);
    expect(f.coins).toEqual([]);
    expect(dropSampleCoins(f)).toBe(false);
  });
  it("a coin the catalog names under a sample symbol is merged from the indexer, with no sample holders, votes or supply", () => {
    const f = copyOf();
    dropSampleCoins(f);
    mergeIndexed(f, { streams: [], coins: [{ sym: "HILO", play: "MintHilo" }] }, [], [{ mint: "MintHilo", sym: "HILO", name: "Higher or Lower", maxSupply: 800 }]);
    const c = f.coins.find((x) => x.sym === "HILO")!;
    expect(c.name).toBe("Higher or Lower");
    expect(c).toMatchObject({ supply: 0, maxSupply: 0, holders: 0, votes: [], topHolders: [], known: { supply: false, holders: false, change24h: false } });
    expect(c.fund).toBeUndefined();
  });
});
