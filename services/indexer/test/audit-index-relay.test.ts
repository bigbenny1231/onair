/**
 * Audit (verify-ir): reproductions for OFF-INDEX-RELAY findings in the indexer.
 * Each test asserts the CORRECT behaviour, so it FAILS on b877d9a and passes once the bug is fixed.
 * The DB is the same in-memory stand-in test/api.test.ts uses (no Postgres needed: the bugs are in the
 * JS layer: route validation, caching, ingest control flow).
 */
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApi } from "../src/api.ts";
import type { AccountRow, Db } from "../src/db.ts";
import { Ingestor } from "../src/ingest.ts";

const A = (c: string) => c.repeat(32).slice(0, 32).replace(/0/g, "1");
const CALL = A("K");
const STREAM = A("S");
const WALLET = A("W");

const rows: AccountRow[] = [
  { address: STREAM, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { id: "0", mode: 0, creator: A("H"), is_house: false, next_call: "1" } },
  { address: CALL, program: "onair_calls", name: "Call", lamports: 1, slot: 1, data: { stream: STREAM, index: "0", phase: 1, question_hash: "00".repeat(32), yes_pool: "0", no_pool: "0", rider_pool: "0", lock_at: "10", watch_ends_at: "20", reveal_deadline: "30" } },
];
const db = {
  async accountsByName(name: string, where = "", params: unknown[] = []) {
    const m = /data->>'(\w+)' = \$2/.exec(where);
    return rows.filter((r) => r.name === name && (!m || String(r.data[m[1]!]) === String(params[0])));
  },
  async account(address: string) { return rows.find((r) => r.address === address) ?? null; },
  async meta() { return new Map(); },
  async events() { return []; },
  async q() { return []; },
  async feedSig() { return null; },
} as unknown as Db;

let held = 0;
let base = "";
let close: () => void;
beforeAll(async () => {
  const { server } = createApi({ db, heldMints: async () => (held++, []) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());
const get = async (p: string) => { const r = await fetch(base + p); return { status: r.status, body: (await r.json()) as any }; };

describe("OFF-INDEX-RELAY-3: public endpoints are uncached / unbounded", () => {
  it("/v1/badges/:addr does not run the two getTokenAccountsByOwner calls on every request for the same wallet", async () => {
    held = 0;
    await Promise.all(Array.from({ length: 50 }, () => get(`/v1/badges/${WALLET}`)));
    expect(held).toBeLessThanOrEqual(1); // a per-wallet cache window; currently 50
  });

  it("/v1/ws refuses subscriptions to topics that cannot name a stream (call:<garbage>)", async () => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws`);
    await new Promise((r) => ws.on("open", r));
    const reply = new Promise<{ subscribed: string[] }>((r) => ws.once("message", (m) => r(JSON.parse(String(m)))));
    ws.send(JSON.stringify({ subscribe: Array.from({ length: 64 }, (_, i) => `call:rand-${i}-!!not-an-address`) }));
    const { subscribed } = await reply;
    ws.close();
    expect(subscribed.length).toBe(0); // currently all 64 accepted
  });
});

describe("OFF-INDEX-RELAY-6: proof view invents a YES", () => {
  it("a locked call with no verdict does not report outcome YES / full confidence", async () => {
    const { status, body } = await get(`/v1/proofs/${CALL}`);
    expect(status).toBe(200);
    expect(body.status).toBe("pending");
    expect(body.outcome === "YES" && body.confidence === 1).toBe(false); // currently outcome YES, confidence 1
  });
});

describe("OFF-INDEX-RELAY-13: bad parameters give 400, not 500/200", () => {
  it("sinceSlot=abc is a 400", async () => {
    expect((await get("/v1/events?sinceSlot=abc")).status).toBe(400); // currently NaN goes to SQL (500 on Postgres)
  });
  it("a malformed %-escape in a path is a 400", async () => {
    const r = await fetch(`${base}/v1/calls/%E0%A4%A`);
    expect(r.status).toBeLessThan(500);
  });
});

/* ---------------- ingest control flow (fake RPC client) ---------------- */

function fakeIngest(opts: { accounts: () => { pubkey: string }[]; sigs?: () => any[][]; tx?: () => any; hasTx?: boolean; backfillLimit?: number }) {
  const store = new Map<string, any>();
  const cursors: any[] = [];
  const dbx = {
    async putAccount(a: AccountRow) { store.set(a.address, a); },
    async deleteAccount(a: string) { store.delete(a); },
    async deleteMissingAccounts(_program: string, keep: string[]) { let n = 0; for (const k of [...store.keys()]) if (!keep.includes(k)) (store.delete(k), n++); return n; },
    async cursor() { return null; },
    async setCursor(p: string, s: string, slot: number) { cursors.push([p, s, slot]); },
    async hasTx() { return opts.hasTx ?? false; },
    async putTx() { return true; },
  } as unknown as Db;
  const pages = opts.sigs?.() ?? [];
  let call = 0;
  const client = {
    ids: { onair_core: "11111111111111111111111111111111" },
    codecs: new Map(),
    codec: () => ({ accountName: () => "Position", decodeAccount: () => ({ data: { x: 1 } }) }),
    rpc: {
      getProgramAccounts: () => ({ send: async () => ({ context: { slot: 10n }, value: opts.accounts().map((a) => ({ pubkey: a.pubkey, account: { lamports: 5n, data: [Buffer.alloc(16, 1).toString("base64"), "base64"] } })) }) }),
      getSignaturesForAddress: () => ({ send: async () => pages[call++] ?? [] }),
      getTransaction: () => ({ send: async () => opts.tx?.() ?? null }),
      getSignatureStatuses: () => ({ send: async () => ({ value: [null] }) }),
    },
  };
  const ing = new Ingestor({ db: dbx, client: client as any, wsUrl: "ws://x", backfillLimit: opts.backfillLimit });
  return { ing, store, cursors };
}

describe("OFF-INDEX-RELAY-4: ghost accounts after a gap", () => {
  it("syncAccounts removes rows for accounts that are no longer on chain", async () => {
    let live = [{ pubkey: "AccountA" }, { pubkey: "AccountB" }];
    const { ing, store } = fakeIngest({ accounts: () => live });
    await ing.syncAccounts();
    expect([...store.keys()].sort()).toEqual(["AccountA", "AccountB"]);
    live = [{ pubkey: "AccountB" }]; // A was closed while the indexer was down
    await ing.syncAccounts();
    expect(store.has("AccountA")).toBe(false); // currently still present
  });
});

describe("OFF-INDEX-RELAY-5: backfill moves the cursor past failed ingests / truncated pages", () => {
  it("does not advance the cursor past a signature whose transaction could not be fetched", async () => {
    const { ing, cursors } = fakeIngest({ accounts: () => [], sigs: () => [[{ signature: "SigFails", slot: 5n, err: null }]], tx: () => null });
    await ing.backfill("onair_core" as any);
    expect(cursors.length).toBe(0); // currently the cursor jumps to SigFails
  }, 60_000);

  it("does not leave an unread older gap when the page limit is hit", async () => {
    const mk = (a: number, n: number) => Array.from({ length: n }, (_, i) => ({ signature: `S${a - i}`, slot: BigInt(a - i), err: null }));
    const { ing, cursors } = fakeIngest({ accounts: () => [], hasTx: true, backfillLimit: 1000, sigs: () => [mk(3000, 1000), mk(2000, 1000), mk(1000, 10)] });
    await ing.backfill("onair_core" as any);
    // older pages (S2000.., S1000..) were never listed, yet the cursor is now S3000
    expect(cursors.length === 0 || cursors[0][1] !== "S3000").toBe(true);
  });
});

/* ---------------- keeper ---------------- */
import { Keeper } from "../src/keeper/keeper.ts";

describe("OFF-INDEX-RELAY-11: keeper pass is O(all calls ever)", () => {
  it("a pass over 500 settled calls does not fetch a verdict (RPC) for each of them", async () => {
    const settled = Array.from({ length: 500 }, (_, i) => ({ address: `Call${i}`, data: { phase: 2, stream: "S", yes_pool: 0n, no_pool: 0n, rider_pool: 0n, lock_at: 0n, watch_ends_at: 0n, reveal_deadline: 0n } }));
    const client: any = { accounts: async () => settled, account: async () => ({ creator: "C", is_house: false }) };
    const k = new Keeper({ client, signer: {} as any, now: async () => 1_000_000 });
    let verdictReads = 0;
    (k.ixs as any).verdict = async () => (verdictReads++, null);
    await k.calls(1_000_000);
    expect(verdictReads).toBeLessThan(10); // currently 500 (one RPC per settled call, sequential)
  });
});

import { EventEmitter } from "node:events";
describe("OFF-INDEX-RELAY-12: forked-out events are never retracted", () => {
  it("a 'dropped' ingestor event pushes a retraction on the events topic", async () => {
    const ing = new EventEmitter();
    const { server } = createApi({ db, ingestor: ing as any });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/ws`;
    const ws = new WebSocket(url);
    const got: any[] = [];
    ws.on("message", (m) => got.push(JSON.parse(String(m))));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ subscribe: ["events"] }));
    await new Promise((r) => setTimeout(r, 100));
    ing.emit("dropped", ["SigForkedOut"]);
    await new Promise((r) => setTimeout(r, 400));
    ws.close();
    server.close();
    expect(JSON.stringify(got.filter((g) => g.topic === "events"))).toContain("SigForkedOut"); // currently nothing is pushed
  });
});
