/** Fix tests for the indexer side of the OFF-INDEX-RELAY / OFF-HOUSE-KEEPERS findings (beyond the verifiers' reproductions). */
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { createApi, validTopic } from "../src/api.ts";
import { loadConfig } from "../src/config.ts";
import type { AccountRow, Db } from "../src/db.ts";
import { Ingestor } from "../src/ingest.ts";
import { OnairClient } from "../src/chain/onair-client.ts";
import { Keeper } from "../src/keeper/keeper.ts";

const A = (c: string) => c.repeat(32).slice(0, 32).replace(/0/g, "1");
const CREATOR = A("C");
const HOUSE = A("H");
const S_OWN = A("S");
const S_HOUSE = A("T");
const Q = "ab".repeat(32);
const call = (addr: string, stream: string, phase: number, extra: Record<string, unknown> = {}): AccountRow => ({
  address: addr, program: "onair_calls", name: "Call", lamports: 1, slot: 1,
  data: { stream, index: "0", phase, question_hash: Q, lock_at: "4102444800", watch_starts_at: "4102444800", watch_ends_at: "4102444830", yes_pool: "0", no_pool: "0", rider_pool: "0", ...extra },
});
const rows: AccountRow[] = [
  { address: S_OWN, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { creator: CREATOR, mode: 1, is_house: false } },
  { address: S_HOUSE, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { creator: HOUSE, mode: 0, is_house: true } },
  call(A("K"), S_OWN, 1),
  call(A("L"), S_OWN, 2),
  call(A("M"), S_HOUSE, 1),
];
const db = {
  async accountsByName(name: string, where = "", params: unknown[] = []) {
    return rows.filter((r) => {
      if (r.name !== name) return false;
      if (/data->>'creator' = \$2/.test(where)) return String(r.data.creator) === String(params[0]) && r.data.is_house === false;
      if (/data->>'stream' = \$2/.test(where)) {
        const phases = /IN \(0, 1\)/.test(where) ? [0, 1] : [0, 1, 2, 3];
        return String(r.data.stream) === String(params[0]) && phases.includes(Number(r.data.phase));
      }
      return true;
    });
  },
  async account(address: string) { return rows.find((r) => r.address === address) ?? null; },
  async meta(kind: string) { return new Map(kind === "question" ? [[Q, { text: "Will Rohan win?", template: "chess.win", params: { who: "white" } }]] : []); },
  async events() { return []; },
  async q() { return []; },
  async feedSig() { return null; },
} as unknown as Db;

let base = "";
let close: () => void;
beforeAll(async () => {
  const { server } = createApi({ db });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => server.close();
});
afterAll(() => close?.());

describe("GET /v1/creators/:id/bridge-calls", () => {
  it("lists the open calls of the creator's own streams with on-chain mode and window, plus the published template", async () => {
    const r = await fetch(`${base}/v1/creators/${CREATOR}/bridge-calls`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as Record<string, unknown>[];
    // the settled call (phase 2) and the house stream's call are not Bridge business
    expect(body).toEqual([{ subject: A("K"), streamId: S_OWN, mode: 1, questionHash: Q, question: "Will Rohan win?", template: "chess.win", params: { who: "white" }, watchAt: 4102444800000, watchEndsAt: 4102444830000 }]);
  });
  it("is empty for the house creator, and 400 for a bad id", async () => {
    expect(await (await fetch(`${base}/v1/creators/${HOUSE}/bridge-calls`)).json()).toEqual([]);
    expect((await fetch(`${base}/v1/creators/nope/bridge-calls`)).status).toBe(400);
  });
});

describe("ws topics", () => {
  it("accepts the fixed topics and <kind>:<address>, nothing else", () => {
    for (const t of ["events", "vaultlog", "disputes", `call:${S_OWN}`, `ride:${S_OWN}`, `wallet:${CREATOR}`]) expect(validTopic(t)).toBe(true);
    for (const t of ["call:", "call:x", "call:" + "!".repeat(40), "stuff", "wallet:" + "1".repeat(50)]) expect(validTopic(t)).toBe(false);
  });
});

describe("config", () => {
  it("refuses a short admin token", () => {
    const env = { SOLANA_RPC_URL: "http://x", DATABASE_URL: "postgres://x" };
    expect(() => loadConfig({ ...env, INDEXER_ADMIN_TOKEN: "short" })).toThrow(/24 characters/);
    expect(loadConfig({ ...env, INDEXER_ADMIN_TOKEN: "t".repeat(32) }).adminToken).toBe("t".repeat(32));
    expect(loadConfig(env).adminToken).toBeNull();
  });
});

describe("backfill", () => {
  function fake(opts: { cursor: boolean; pages: any[][]; txFails?: Set<string> }) {
    const cursors: [string, string][] = [];
    const ingested: string[] = [];
    const dbx = {
      async cursor() { return opts.cursor ? { signature: "OLD", slot: 1 } : null; },
      async setCursor(_p: string, s: string) { cursors.push([_p, s]); },
      async hasTx(s: string) { return !opts.txFails?.has(s); },
    } as unknown as Db;
    let call = 0;
    const client: any = {
      ids: { onair_core: "11111111111111111111111111111111" },
      codecs: new Map(),
      rpc: { getSignaturesForAddress: () => ({ send: async () => opts.pages[call++] ?? [] }), getTransaction: () => ({ send: async () => null }) },
    };
    const ing = new Ingestor({ db: dbx, client, wsUrl: "ws://x", backfillLimit: 1000 });
    const real = (ing as any).ingestOrThrow.bind(ing);
    (ing as any).ingestOrThrow = async (s: string) => (ingested.push(s), real(s));
    return { ing, cursors, ingested };
  }
  const mk = (a: number, n: number) => Array.from({ length: n }, (_, i) => ({ signature: `S${a - i}`, slot: BigInt(a - i), err: null }));

  it("with a cursor, pages the whole gap even past backfillLimit and ends on the newest signature", async () => {
    const { ing, cursors, ingested } = fake({ cursor: true, pages: [mk(3000, 1000), mk(2000, 1000), mk(1000, 10)] });
    await ing.backfill("onair_core" as any);
    expect(ingested).toHaveLength(2010);
    expect(ingested[0]).toBe("S991"); // oldest first
    expect(cursors.at(-1)![1]).toBe("S3000");
  });

  it("stops the cursor before a transaction it could not fetch, and gives up on it only after repeated failures", async () => {
    // hasTx false => ingestNow goes to getTransaction (null) => 'transaction not available' (fast path avoided by patching sleep through the failure map)
    const { ing, cursors } = fake({ cursor: true, pages: [mk(5, 5)], txFails: new Set(["S3"]) });
    (ing as any).ingestNow = async (s: string) => { if (s === "S3") throw new Error("transaction not available"); };
    await ing.backfill("onair_core" as any);
    expect(cursors.at(-1)![1]).toBe("S2"); // S1, S2 stored; S3 failed, so S4, S5 wait
  });
});

describe("keeper", () => {
  class Mock extends OnairClient {
    filters: unknown[] = [];
    constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); }
    async accounts(_p: any, _n: string, filters: any[] = []): Promise<any> { this.filters.push(filters); return []; }
  }
  it("asks the RPC only for OPEN and LOCKED calls (phase memcmp at byte 80), settled ones every 15th pass", async () => {
    const c = new Mock();
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => 1 });
    await k.calls(1);
    expect(c.filters.map((f: any) => [f[0].offset, f[0].bytes])).toEqual([[80, "1"], [80, "2"], [80, "3"]]);
    c.filters = [];
    await k.calls(1);
    expect(c.filters).toHaveLength(2);
  });

  it("survives a failing clock: retries, then extrapolates from the last good reading, and gives up only with none", async () => {
    let fail = 0;
    const c = new Mock();
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => { if (fail > 0) { fail--; throw new Error("Block not available for slot 5"); } return 5_000; } });
    fail = 1;
    await expect(k.runOnce()).resolves.toBeDefined(); // one failure: retried
    fail = 99;
    await expect(k.runOnce()).resolves.toBeDefined(); // all retries fail: last good reading + elapsed
    const fresh = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => { throw new Error("down"); } });
    await expect(fresh.runOnce()).rejects.toThrow("down");
  }, 20_000);
});

describe("coin stats RPC", () => {
  it("reads holders through INDEXER_COIN_STATS_RPC_URL when set (the public devnet RPC refuses token-program scans), else the main RPC", () => {
    const env = { SOLANA_RPC_URL: "https://api.devnet.solana.com", DATABASE_URL: "postgres://x" };
    expect(loadConfig(env).coinStatsRpcUrl).toBeUndefined();
    expect(loadConfig({ ...env, INDEXER_COIN_STATS_RPC_URL: "" }).coinStatsRpcUrl).toBeUndefined();
    expect(loadConfig({ ...env, INDEXER_COIN_STATS_RPC_URL: "not a url" }).coinStatsRpcUrl).toBeUndefined();
    expect(loadConfig({ ...env, INDEXER_COIN_STATS_RPC_URL: " https://devnet.example/?k=1 " }).coinStatsRpcUrl).toBe("https://devnet.example/?k=1");
  });
});
