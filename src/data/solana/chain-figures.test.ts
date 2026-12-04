/**
 * The last placeholder figures, now read off the chain: a Show Coin's holders, top holders and change (the indexer's coin-stats
 * loop) and the perp page's mark words (the PerpMarket's TWAP window and the cadence its marks land at). 0 holders is a real
 * count; an unknown figure stays "—"; a coin younger than a day says "since launch".
 */
import { describe, expect, it } from "vitest";
import { services as mock } from "../mock";
import type { Coin, Mode } from "../types";
import { priceAtSqrt } from "./coinCurve";
import { Indexer, changeKnown, holdersKnown, type Catalog } from "./indexer";
import type { ChainPort, CoinCurveView } from "./port";
import { createSolanaServices } from "./services";
import { changeLabel, changePeriod, changeShort, holdersLabel } from "@/components/coins/model";
import { markAvgLabel, markFeedLabel } from "@/components/markets/markLabels";

const T0 = 1_800_000_000;
const Q = 1n << 64n;

function build(catalog: Catalog, ix: Record<string, unknown>) {
  const f = async (url: string) => {
    const body = ix[url.replace("http://ix", "").split("?")[0]!];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body };
  };
  const port = {
    owner: () => undefined, onOwner: () => () => {}, connect: async () => "O", nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    coinPool: async () => undefined, tokenBalance: async () => 0n, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined, profile: async () => undefined,
    perp: async (a: string) => ({ address: a, mode: "play", lastMark: 500_000n, lastMarkTs: T0, borrowBpsHour: 7, maxLeverage: 10, gainCapK: 2, settled: false, moment: false }),
    coinVotes: async () => [], coinFunds: async () => [],
  } as unknown as ChainPort;
  return createSolanaServices({ port, indexer: new Indexer("http://ix", f), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => T0 * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
}
const empty = (): Catalog => ({ streams: [], markets: [], perps: [], coins: [], vaults: [] });
const coinRow = (mint: string, sym: string, x: Record<string, unknown>) => ({ mint, sym, name: sym, creatorId: "", hue: "200", pitch: "", supply: 0, maxSupply: 0, perks: [], votes: [], topHolders: [], ...x });

describe("coin holders and change from the indexer's chain reads", () => {
  it("0 holders read off the chain is a real 0; a coin nobody read is unknown; an old indexer's 0 stays unknown", async () => {
    const api = build({ ...empty(), coins: [{ sym: "ZED", play: "MintZed" }, { sym: "YAK", play: "MintYak" }, { sym: "OLD", play: "MintOld" }] }, {
      "/v1/coins": [
        coinRow("MintZed", "ZED", { holders: 0, holdersSource: "chain", change24h: 0, changeBasis: "24h" }),
        coinRow("MintYak", "YAK", { holders: null, change24h: null }),
        coinRow("MintOld", "OLD", { holders: 0, change24h: 0 }),
      ],
    });
    const [zed, yak, old] = await api.coins.list();
    expect(zed).toMatchObject({ holders: 0, change24h: 0, changeBasis: "24h", known: { holders: true, change24h: true } });
    expect(holdersLabel(zed!, String)).toBe("0");
    expect(changeLabel(zed!)).toBe("+0%");
    expect(yak!.known).toMatchObject({ holders: false, change24h: false });
    expect(holdersLabel(yak!, String)).toBe("—");
    expect(changeLabel(yak!)).toBe("—");
    expect(old!.known).toMatchObject({ holders: false, change24h: false });
  });

  it("serves the chain's top holders and labels a young coin's change since launch", async () => {
    const api = build({ ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, {
      "/v1/coins": [coinRow("MintZed", "ZED", {
        holders: 3, holdersSource: "chain", change24h: 41.237, changeBasis: "since_launch", changeSince: (T0 - 3600) * 1000,
        topHolders: [{ wallet: "Wa11etAAAA", name: "Wa11…AAAA", amount: 1.5 }, { wallet: "Wa11etBBBB", name: "Wa11…BBBB", amount: 0.25 }],
      })],
    });
    const [c] = await api.coins.list();
    expect(c).toMatchObject({ holders: 3, change24h: 41.2, changeBasis: "since_launch", known: { holders: true, change24h: true } });
    expect(c!.topHolders).toEqual([{ name: "Wa11…AAAA", amount: 1.5 }, { name: "Wa11…BBBB", amount: 0.25 }]);
    expect(changePeriod(c!)).toBe("since launch");
    expect(changeShort(c!)).toBe("+41.2% since launch");
  });

  it("knows a figure by its source, not by being non-zero", () => {
    expect(holdersKnown({ holders: 0, holdersSource: "chain" })).toBe(true);
    expect(holdersKnown({ holders: 0 })).toBe(false);
    expect(holdersKnown({ holders: 12 })).toBe(true);
    expect(holdersKnown({ holders: null })).toBe(false);
    expect(changeKnown({ change24h: 0, changeBasis: "24h" })).toBe(true);
    expect(changeKnown({ change24h: null, changeBasis: "24h" })).toBe(false);
    const c = { change24h: -3.5, changeBasis: "24h", known: { change24h: true } } as unknown as Coin;
    expect([changePeriod(c), changeShort(c)]).toEqual(["24h", "-3.5%"]);
  });

  it("prices like the indexer's samples (same vectors as services/indexer test/coin-stats.test.ts)", () => {
    const c = (baseDecimals: number) => ({ baseDecimals }) as CoinCurveView;
    expect(priceAtSqrt(c(6), Q, 1e8)).toBeCloseTo(0.01, 12);
    expect(priceAtSqrt(c(6), Q, 1e9)).toBeCloseTo(0.001, 12);
    expect(priceAtSqrt(c(9), Q * 3n, 1e9)).toBeCloseTo(9, 9);
  });
});

describe("perp page mark words", () => {
  it("passes the PerpMarket's TWAP window, mark cadence and last mark time through from the indexer", async () => {
    const api = build({ ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }], perps: [{ sym: "ZED-WIN", play: "PerpZed" }] }, {
      "/v1/perps": [{ id: "PerpZed", sym: "ZED-WIN", title: "Zed", streamId: "StreamZed", mark: 50, change24h: 0, oi: 0, borrowPerHour: 0, moment: false, series: [], settled: false, twapSecs: 15, markEverySecs: 5, lastMarkAt: T0 * 1000 }],
    });
    const [p] = await api.perps.list();
    expect(p).toMatchObject({ twapSecs: 15, markEverySecs: 5, lastMarkAt: T0 * 1000 });
    const bare = build({ ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }], perps: [{ sym: "ZED-WIN", play: "PerpZed" }] }, {
      "/v1/perps": [{ id: "PerpZed", sym: "ZED-WIN", title: "Zed", streamId: "StreamZed", mark: 50, change24h: 0, oi: 0, borrowPerHour: 0, moment: false, series: [], settled: false }],
    });
    expect((await bare.perps.list())[0]).toMatchObject({ twapSecs: null, markEverySecs: null, lastMarkAt: null });
  });

  it("says what the market states and nothing it does not", () => {
    expect(markAvgLabel({ twapSecs: 15 })).toBe("15s avg");
    expect(markAvgLabel({ twapSecs: null })).toBeUndefined();
    expect(markAvgLabel({})).toBeUndefined();
    const now = T0 * 1000;
    expect(markFeedLabel({ markEverySecs: 5, lastMarkAt: now - 4000 }, now)).toEqual({ live: true, text: "Live · 5s marks" });
    expect(markFeedLabel({ markEverySecs: 5, lastMarkAt: now - 4 * 60_000 }, now)).toEqual({ live: false, text: "Last mark 4m ago" });
    expect(markFeedLabel({ markEverySecs: 30, lastMarkAt: now - 150_000 }, now)).toEqual({ live: true, text: "Live · 30s marks" }); // within six gaps
    expect(markFeedLabel({ markEverySecs: null, lastMarkAt: now - 2000 }, now)).toEqual({ live: true, text: "Live" });
    expect(markFeedLabel({ markEverySecs: 900, lastMarkAt: now - 60_000 }, now)).toEqual({ live: true, text: "Live · 15m marks" }); // long gaps read like "ago"
    expect(markFeedLabel({ markEverySecs: 7200 }, now)).toEqual({ live: true, text: "Live · 2h marks" });
    expect(markFeedLabel({}, now)).toEqual({ live: false, text: "Waiting for marks" });
  });

  it("the demo states its own one-second tick and no averaging window", async () => {
    const [p] = await mock.perps.list();
    expect(p!.markEverySecs).toBe(1);
    expect(markFeedLabel(p!, Date.now())).toEqual({ live: true, text: "Live · 1s marks" });
    expect(markAvgLabel(p!)).toBeUndefined();
  });
});
