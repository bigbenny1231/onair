/**
 * Live devnet: a wallet holding 6.44M $ZED read "Not a holder yet / 0" on the coin page. The view counted only coin positions bought in
 * this session, never the wallet's token balance the Solana services read. On chain the view must show that balance.
 */
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const coin = { sym: "ZED", name: "Zed", creatorId: "me-zed", hue: "#fff", pitch: "", perks: [{ tier: "Fan", name: "Badge", hold: 1_000_000, desc: "", icon: "chat" }], votes: [], supply: 0, maxSupply: 0, holders: 1, change24h: 0, topHolders: [] };
vi.mock("@/data", () => ({
  onChain: true,
  coins: [coin],
  streams: [],
  api: { coins: { held: (sym: string, mode: string) => (sym === "ZED" && mode === "play" ? 6_440_000 : 0) }, streams: { creator: () => undefined } },
  costForTokens: () => 0,
  useCatalogVersion: () => 0,
  useWallet: () => ({ positions: [] }),
}));
vi.mock("@/state/ui", () => ({ useUI: (pick: (s: { mode: string }) => unknown) => pick({ mode: "play" }) }));

describe("the coin page's holding on chain", () => {
  it("is the wallet's token balance, not only this session's buys", async () => {
    const { useShowCoin } = await import("./model");
    const Probe = () => { const v = useShowCoin("ZED")!; return createElement("i", null, `${v.held}|${v.lvl.idx}`); };
    expect(renderToString(createElement(Probe))).toBe("<i>6440000|0</i>");
  });
});
