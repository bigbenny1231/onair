/**
 * REST routes the app and the relay need beyond the account mirrors: the catalog (app ids to accounts),
 * question text by hash, chat badges, and the appended creator / vault fields. Runs the real API over a
 * small in-memory stand-in for the database.
 */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";

const A = (c: string) => c.repeat(32).slice(0, 32).replace(/0/g, "1"); // a base58-looking 32-char address
const hexUtf8 = (s: string) => Buffer.from(s.padEnd(16, "\0")).toString("hex");

const WALLET = A("W");
const HOUSE = A("H");
const STREAM_PLAY = A("S");
const STREAM_REAL = A("T");
const LINK = A("L");
const PERP = A("P");
const COIN = A("C");
const MINT = A("M");
const OTHER_MINT = A("N");
const VAULT = A("V");
const VOID_LINK = A("Q");
const VOID_CALL = A("K");

const rows: AccountRow[] = [
  { address: HOUSE, program: "onair_core", name: "Creator", lamports: 1, slot: 1, data: { authority: WALLET, feed_key: A("F"), is_house: true, bond: ["0", "0"], exposure: ["0", "0"] } },
  { address: STREAM_PLAY, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { id: "0", mode: 0, creator: HOUSE, is_house: true, next_call: "3", coin_mint: MINT } },
  { address: STREAM_REAL, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { id: "1", mode: 1, creator: HOUSE, is_house: true, next_call: "0", coin_mint: "11111111111111111111111111111111" } },
  { address: A("U"), program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { id: "2", mode: 0, creator: HOUSE, is_house: true, next_call: "0" } },
  { address: LINK, program: "onair_markets", name: "MarketLink", lamports: 1, slot: 1, data: { stream: STREAM_PLAY, mode: 0, status: 0, kind: 1, segment: "1", end_ts: "0" } },
  { address: PERP, program: "onair_perps", name: "PerpMarket", lamports: 1, slot: 1, data: { sym: hexUtf8("BOTS-SWEEP"), mode: 1, last_mark: "500000", kind: 1, oi_cap: "2000000000", oi_long: "500000000", oi_short: "0" } },
  { address: COIN, program: "onair_coins", name: "Coin", lamports: 1, slot: 1, data: { base_mint: MINT, mode: 0, creator: HOUSE } },
  { address: VAULT, program: "quorum_vaults", name: "Vault", lamports: 1, slot: 1, data: { kind: 2, mode: 0, threshold: 2, signer_count: 3, free: "0", reserved: "0", outstanding: "0", deployed: "0", nav_adjust: "0", total_loss: "0" } },
  { address: VOID_LINK, program: "onair_markets", name: "MarketLink", lamports: 1, slot: 1, data: { stream: STREAM_PLAY, mode: 0, status: 2, outcome: 3, kind: 0, segment: "2", end_ts: "1000", void_at: "2000" } },
  { address: A("Z"), program: "onair_proof", name: "Verdict", lamports: 1, slot: 1, data: { subject: VOID_CALL, mode: 0, grade: 3, status: 1, outcome: 3, evidence_root: "ab".repeat(32), dispute_ends_at: "5000", confidence_bps: 0 } },
  { address: A("R"), program: "onair_proof", name: "Resolver", lamports: 1, slot: 1, data: { wallet: WALLET, stake: "1000000000", votes_correct: "1", votes_wrong: "0", votes_missed: "0" } },
];
const question = "Does Blue score in the next 30 seconds?";
const qHash = createHash("sha256").update(question).digest("hex");
const meta: Record<string, Record<string, Json>> = {
  stream: { [STREAM_PLAY]: { slug: "botball" }, [STREAM_REAL]: { slug: "botball" } },
  market: { [LINK]: { slug: "s8", question: "Blue leads the Botball match when this market closes (Dec 9)", rule: { id: "botball.blue-leads-at-end.v1", text: "YES if Blue leads" } } },
  coin: { [MINT]: { sym: "BOTS" } },
  question: { [qHash]: { text: question } },
};

/** Just enough of Db for these routes: name lookups with one `data->>'field' = $2` filter. */
const db = {
  async accountsByName(name: string, where = "", params: unknown[] = []) {
    const m = /data->>'(\w+)' = \$2/.exec(where);
    return rows.filter((r) => r.name === name && (!m || String(r.data[m[1]!]) === String(params[0])));
  },
  async account(address: string) {
    return rows.find((r) => r.address === address) ?? null;
  },
  async meta(kind: string, ids?: string[]) {
    const all = Object.entries(meta[kind] ?? {});
    return new Map(ids ? all.filter(([k]) => ids.includes(k)) : all);
  },
  async events() {
    return [];
  },
  async q(sql: string) {
    return sql.includes("VoidRefunded") ? [{ link: VOID_LINK, c: 2, p: "150000000" }] : [];
  },
  async feedSig() {
    return null;
  },
} as unknown as Db;

let base = "";
let close: () => void;
beforeAll(async () => {
  const { server } = createApi({ db, heldMints: async (w) => (w === WALLET ? [MINT, OTHER_MINT] : []) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());
const get = async (p: string) => {
  const r = await fetch(base + p);
  return { status: r.status, body: (await r.json()) as Record<string, unknown> & unknown[] };
};

describe("indexer API: catalog, questions, badges", () => {
  it("maps app ids to accounts per mode; an unnamed stream is listed under its own address, an unnamed coin under its on-chain symbol", async () => {
    const { status, body } = await get("/v1/catalog");
    expect(status).toBe(200);
    expect(body).toEqual({
      streams: [{ id: "botball", play: STREAM_PLAY, real: STREAM_REAL }, { id: A("U"), play: A("U") }],
      markets: [{ id: "s8", play: LINK }],
      perps: [{ sym: "BOTS-SWEEP", real: PERP }],
      coins: [{ sym: "BOTS", play: MINT }],
      vaults: [{ id: "tempo", kind: 2 }],
    });
  });

  it("serves question text by its sha256, 404 when unknown, 400 on a bad hash", async () => {
    expect(await get(`/v1/questions/${qHash}`)).toEqual({ status: 200, body: { text: question } });
    expect((await get(`/v1/questions/${"0".repeat(64)}`)).status).toBe(404);
    expect((await get("/v1/questions/xyz")).status).toBe(400);
  });

  it("gives chat badges from holdings and indexed accounts", async () => {
    const mine = await get(`/v1/badges/${WALLET}?stream=${STREAM_PLAY}`);
    expect(mine.body).toEqual({ wallet: WALLET, holder: true, coins: [{ mint: MINT, sym: "BOTS" }], resolver: true, creator: true });
    // a stream with no coin: holding any indexed Show Coin counts
    expect((await get(`/v1/badges/${WALLET}?stream=${STREAM_REAL}`)).body.holder).toBe(true);
    expect((await get(`/v1/badges/${WALLET}`)).body.holder).toBe(true);
    const stranger = await get(`/v1/badges/${A("X")}?stream=${STREAM_PLAY}`);
    expect(stranger.body).toEqual({ wallet: A("X"), holder: false, coins: [], resolver: false, creator: false });
    expect((await get("/v1/badges/not-an-address")).status).toBe(400);
  });

  it("appends the feed key and authority to creators and the kind to vaults", async () => {
    const creators = (await get("/v1/creators")).body as unknown as Record<string, unknown>[];
    expect(creators[0]).toMatchObject({ id: HOUSE, authority: WALLET, feedKey: A("F"), house: true });
    const vaults = (await get("/v1/vaults")).body as unknown as Record<string, unknown>[];
    expect(vaults[0]).toMatchObject({ id: VAULT, kind: 2, mode: "play", quorum: [2, 3] });
  });
});

describe("indexer API: wave 1g markets and verdicts", () => {
  it("shows a voided market at 0.5 with its void time, refund window and VoidRefunded totals", async () => {
    const all = (await get("/v1/markets")).body as unknown as Record<string, unknown>[];
    expect(all.find((m) => m.id === LINK)).toMatchObject({ status: "open", resolved: false });
    expect(all.find((m) => m.id === LINK)!.voided).toBeUndefined();
    // the question and the rule its verdict is decided by come from the market's meta
    expect(all.find((m) => m.id === LINK)).toMatchObject({ question: "Blue leads the Botball match when this market closes (Dec 9)", rule: { id: "botball.blue-leads-at-end.v1", text: "YES if Blue leads" } });
    expect(all.find((m) => m.id === VOID_LINK)!.rule).toBeUndefined();
    expect(all.find((m) => m.id === VOID_LINK)).toMatchObject({
      status: "void", resolved: true, voided: true, yes: 0.5, voidAt: 2_000_000, refundEndsAt: (2000 + 7 * 86_400) * 1000, refunds: 2, refunded: 1.5,
    });
  });

  it("marks a VOID verdict that is still PROVISIONAL (a panel without a seat majority) as disputable", async () => {
    const { status, body } = await get(`/v1/proofs/${VOID_CALL}`);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "provisional", voided: true, voidProvisional: true, grade: "M" });
    const step = (body.steps as unknown as { key: string; detail: string }[]).find((x) => x.key === "verdict")!;
    expect(step.detail).toMatch(/void, provisional/);
  });
});

describe("indexer API: wave 1h perps", () => {
  it("shows the open interest cap and the room left on each side at the current mark", async () => {
    const perps = (await get("/v1/perps")).body as unknown as Record<string, unknown>[];
    expect(perps.find((p) => p.id === PERP)).toMatchObject({ mark: 50, oiCap: 2, oiLong: 0.5, oiShort: 0, sideCap: { long: 2, short: 2 }, room: { long: 1.5, short: 2 } });
  });
});
