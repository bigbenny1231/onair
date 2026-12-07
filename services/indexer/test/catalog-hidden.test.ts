/**
 * Retired house markets and perps (devnet/bootstrap.json seeded.*.hidden, written by deploy/indexer/seed-meta.mjs as meta hidden: true) stay on chain
 * but out of /v1/catalog, the list the app shows: devnet's three-week markets and their 50-point perps after the wide-room ones replaced them.
 */
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";

const A = (c: string) => c.repeat(32).slice(0, 32).replace(/0/g, "1");
const hexUtf8 = (s: string) => Buffer.from(s.padEnd(16, "\0")).toString("hex");
const STREAM = A("S"), OLD_LINK = A("L"), NEW_LINK = A("N"), OLD_PERP = A("P"), NEW_PERP = A("Q"), OTHER_PERP = A("R");
const rows: AccountRow[] = [
  { address: STREAM, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { id: "0", mode: 0, is_house: true } },
  { address: OLD_LINK, program: "onair_markets", name: "MarketLink", lamports: 1, slot: 1, data: { stream: STREAM, mode: 0, status: 0, kind: 0, segment: "9", end_ts: "0" } },
  { address: NEW_LINK, program: "onair_markets", name: "MarketLink", lamports: 1, slot: 1, data: { stream: STREAM, mode: 0, status: 0, kind: 0, segment: "10", end_ts: "0" } },
  // a traded retired perp delist_market refused, its wide-room replacement, and one with no meta at all
  { address: OLD_PERP, program: "onair_perps", name: "PerpMarket", lamports: 1, slot: 1, data: { sym: hexUtf8("CHESS-3WK"), mode: 0, market_link: OLD_LINK } },
  { address: NEW_PERP, program: "onair_perps", name: "PerpMarket", lamports: 1, slot: 1, data: { sym: hexUtf8("CHESS-DEC"), mode: 0, market_link: NEW_LINK } },
  { address: OTHER_PERP, program: "onair_perps", name: "PerpMarket", lamports: 1, slot: 1, data: { sym: hexUtf8("BOTS-SWEEP"), mode: 0 } },
];
const meta: Record<string, Record<string, Json>> = {
  stream: { [STREAM]: { slug: "engine-room" } },
  market: { [OLD_LINK]: { slug: "e1", question: "White is better (Dec 27)", hidden: true }, [NEW_LINK]: { slug: "e2", question: "White is better (Dec 27)" } },
  perp: { [OLD_PERP]: { hidden: true } },
};
const db = {
  async accountsByName(name: string) { return rows.filter((r) => r.name === name); },
  async account(address: string) { return rows.find((r) => r.address === address) ?? null; },
  async meta(kind: string, ids?: string[]) { const all = Object.entries(meta[kind] ?? {}); return new Map(ids ? all.filter(([k]) => ids.includes(k)) : all); },
  async events() { return []; },
  async q() { return []; },
  async feedSig() { return null; },
} as unknown as Db;

let base = "";
let close: () => void;
beforeAll(async () => {
  const { server } = createApi({ db, heldMints: async () => [] });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());

describe("catalog: retired markets and perps", () => {
  it("leaves out a market or perp whose meta says hidden, keeps the rest", async () => {
    const body = (await (await fetch(`${base}/v1/catalog`)).json()) as { markets: unknown[]; perps: unknown[] };
    expect(body.markets).toEqual([{ id: "e2", play: NEW_LINK }]);
    expect(body.perps).toEqual([{ sym: "CHESS-DEC", play: NEW_PERP }, { sym: "BOTS-SWEEP", play: OTHER_PERP }]);
  });
});
