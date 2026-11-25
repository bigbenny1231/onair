/**
 * R2 (RT-E-3): a catalog pin binds the address to the catalog ENTRY, not just to "some genuine account of that type":
 * markets and perps must sit on the pinned stream the app's own list puts them on, and a coin must be the coin its stream carries.
 */
import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSigner, type Address } from "@solana/kit";

const h = vi.hoisted(() => ({
  accounts: new Map<string, { kind: "stream" | "market" | "coin" | "perp"; owner?: string }>(),
  links: new Map<string, { mode: number; stream: string }>(),
  coins: new Map<string, { baseMint: string; mode: number }>(),
  streams: new Map<string, { authority: string; id: bigint; mode: number; isHouse: boolean; coinMint: string }>(),
}));

vi.mock("@onair/sdk", async (orig) => {
  const a = await orig<typeof import("@onair/sdk")>();
  const disc = (k: string) => ({ stream: a.callsClient.STREAM_DISCRIMINATOR, market: a.marketsClient.MARKET_LINK_DISCRIMINATOR, coin: a.coinsClient.COIN_DISCRIMINATOR, perp: a.perpsClient.PERP_MARKET_DISCRIMINATOR })[k as "stream"]!;
  class FakeOnair {
    read = {
      raw: async (addr: string) => {
        const e = h.accounts.get(addr); if (!e) return null;
        const owner = e.owner ?? ({ stream: a.pda.programIds().calls, market: a.pda.programIds().markets, coin: a.pda.programIds().coins, perp: a.pda.programIds().perps })[e.kind];
        const data = new Uint8Array(64); data.set(Array.from(disc(e.kind) as ArrayLike<number>)); (data as unknown as { __addr: string }).__addr = addr;
        return { owner, data };
      },
      marketLink: async (addr: string) => h.links.get(addr),
      coin: async (addr: string) => h.coins.get(addr),
    };
    list = {}; rpc = {}; client = {};
    now = async () => Math.floor(Date.now() / 1000);
  }
  return { ...a, Onair: FakeOnair, decode: { ...a.decode, stream: (raw: Uint8Array) => h.streams.get((raw as unknown as { __addr: string }).__addr)! } };
});

import { pda } from "@onair/sdk";
import { solanaConfig } from "./config";
import { sdkPort } from "./sdkPort";
import { WalletManager } from "./wallet";

async function world() {
  const cfg = solanaConfig({ rpcUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:2", cluster: "localnet" });
  const port = sdkPort(cfg, new WalletManager(cfg, () => []));
  const addr = async () => (await generateKeyPairSigner()).address as string;
  const stream = async (o: { mode?: number; isHouse?: boolean; coinMint?: string } = {}) => {
    const authority = await addr(); const id = 0n;
    const address = (await pda.calls.stream(authority as Address, id)) as string;
    h.accounts.set(address, { kind: "stream" });
    h.streams.set(address, { authority, id, mode: o.mode ?? 0, isHouse: o.isHouse ?? false, coinMint: o.coinMint ?? "11111111111111111111111111111111" });
    return address;
  };
  const market = async (streamAddr: string, mode = 0) => { const a = await addr(); h.accounts.set(a, { kind: "market" }); h.links.set(a, { mode, stream: streamAddr }); return a; };
  const coin = async (mint: string, mode = 0) => { const c = (await pda.coins.coin(mint as Address)) as string; h.accounts.set(c, { kind: "coin" }); h.coins.set(c, { baseMint: mint, mode }); return c; };
  return { port, stream, market, coin, addr };
}

describe("RT-E-3 (R2): markets are bound to the stream of their catalog entry", () => {
  it("a genuine market on ANOTHER stream is refused for this entry; the market on the entry's own stream passes; no stream binding = old behaviour", async () => {
    const w = await world();
    const mine = await w.stream(), attackers = await w.stream();
    const good = await w.market(mine), onAttackers = await w.market(attackers);
    expect(await w.port.pinCatalogAddress!("market", good, "play", { stream: mine })).toBe(true);
    expect(await w.port.pinCatalogAddress!("market", onAttackers, "play", { stream: mine })).toBe(false);
    expect(await w.port.pinCatalogAddress!("market", onAttackers, "play", {})).toBe(true); // still a genuine market on a genuine stream
    expect(await w.port.pinCatalogAddress!("market", good, "real", { stream: mine })).toBe(false); // mode mismatch
  });
  it("a house entry also needs the market's stream to be a house stream", async () => {
    const w = await world();
    const houseStream = await w.stream({ isHouse: true }), creatorStream = await w.stream({ isHouse: false });
    const onHouse = await w.market(houseStream), onCreator = await w.market(creatorStream);
    expect(await w.port.pinCatalogAddress!("market", onHouse, "play", { stream: houseStream, house: true })).toBe(true);
    expect(await w.port.pinCatalogAddress!("market", onCreator, "play", { stream: creatorStream, house: true })).toBe(false);
  });
});

describe("RT-E-3 (R2): a coin is the coin its stream carries", () => {
  it("another genuine coin under this symbol is refused when the entry's stream names a different mint; a stream with no coin cannot contradict", async () => {
    const w = await world();
    const mint = await w.addr(), other = await w.addr();
    await w.coin(mint); await w.coin(other);
    const carries = await w.stream({ coinMint: mint }), noCoin = await w.stream();
    expect(await w.port.pinCatalogAddress!("coin", mint, "play", { streams: [carries] })).toBe(true);
    expect(await w.port.pinCatalogAddress!("coin", other, "play", { streams: [carries] })).toBe(false);
    expect(await w.port.pinCatalogAddress!("coin", other, "play", { streams: [noCoin] })).toBe(true);
    expect(await w.port.pinCatalogAddress!("coin", other, "play", {})).toBe(true);
    expect(await w.port.pinCatalogAddress!("coin", mint, "play", { streams: [await w.addr()] })).toBe(false);
  });
});
