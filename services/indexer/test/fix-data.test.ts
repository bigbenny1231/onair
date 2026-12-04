// Data-layer review fixes on the indexer side: a stream's creator fees since a time (Studio's 30-day earnings, no capped global event list) and
// resolver stakes at each Resolver account's own pool scale.
import type { AddressInfo } from "node:net";
import { generateKeyPairSigner } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";
import { Views } from "../src/views.ts";

const row = (address: string, name: string, data: Json): AccountRow => ({ address, program: "x", name, data, lamports: 1, slot: 1 });

describe("creator fees of one stream since a time", () => {
  it("sums creator_fee of the stream's CallSettled events since the time, at the stream's mode", async () => {
    const seen: { sql: string; params: unknown[] }[] = [];
    const db = { q: async (sql: string, params: unknown[]) => (seen.push({ sql, params }), [{ fee: "2500000000", calls: 3, mode: 1 }]) } as unknown as Db;
    const r = await new Views(db).creatorFees("Stream1", 1_700_000_000_500);
    expect(r).toEqual({ stream: "Stream1", since: 1_700_000_000_000, mode: "real", fee: 2.5, feeBase: "2500000000", calls: 3 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.params).toEqual(["Stream1", 1_700_000_000]);
    expect(seen[0]!.sql).toContain("'CallSettled'");
    expect(seen[0]!.sql).toContain("creator_fee");
    expect(seen[0]!.sql).toContain("settled_at");
    expect(seen[0]!.sql).toContain("'CallOpened'"); // calls whose account the keeper closed still count
  });
  it("Play fees are points / 100; nothing settled is a zero", async () => {
    const play = await new Views({ q: async () => [{ fee: "1500000", calls: 1, mode: 0 }] } as unknown as Db).creatorFees("S", 0);
    expect(play).toMatchObject({ mode: "play", fee: 0.015, calls: 1 });
    const none = await new Views({ q: async () => [{ fee: "0", calls: 0, mode: 0 }] } as unknown as Db).creatorFees("S", 0);
    expect(none).toMatchObject({ fee: 0, feeBase: "0", calls: 0 });
  });

  it("GET /v1/streams/:id/creator-fees: answers the sum, refuses a bad since, and a stream it does not know is a 404 without a query", async () => {
    const stream = (await generateKeyPairSigner()).address;
    const unknown = (await generateKeyPairSigner()).address;
    let queries = 0;
    const params: unknown[][] = [];
    const db = {
      q: async (_sql: string, p: unknown[]) => (queries++, params.push(p), [{ fee: "300000000", calls: 2, mode: 0 }]),
      accountsByName: async (name: string) => (name === "Stream" ? [row(stream, "Stream", { mode: 0 })] : []),
      meta: async () => new Map(),
    } as unknown as Db;
    const api = createApi({ db, log: () => {} });
    await new Promise<void>((r) => api.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    try {
      const since = Date.now() - 30 * 86_400_000;
      const ok = await fetch(`${base}/v1/streams/${stream}/creator-fees?since=${since}`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ stream, mode: "play", fee: 3, feeBase: "300000000", calls: 2 });
      expect(params[0]![1]).toBe(Math.floor(Math.floor(since / 60_000) * 60_000 / 1000));
      expect((await fetch(`${base}/v1/streams/${stream}/creator-fees?since=abc`)).status).toBe(400);
      expect((await fetch(`${base}/v1/streams/${stream}/creator-fees?since=-5`)).status).toBe(400);
      const before = queries;
      expect((await fetch(`${base}/v1/streams/${unknown}/creator-fees?since=${since}`)).status).toBe(404);
      expect(queries).toBe(before);
    } finally {
      api.server.close();
    }
  });
});

describe("resolvers", () => {
  it("each Resolver account carries its own pool, and its stake is converted at that pool's scale", async () => {
    const db = {
      accountsByName: async (name: string) =>
        name === "Resolver"
          ? [
              row("ResPlay", "Resolver", { wallet: "W1", stake: "10000000000", votes_correct: 1, votes_wrong: 0, votes_missed: 0, mode: 0 }),
              row("ResReal", "Resolver", { wallet: "W1", stake: "500000000", votes_correct: 0, votes_wrong: 0, votes_missed: 0, mode: 1 }),
            ]
          : [],
      meta: async () => new Map(),
    } as unknown as Db;
    const rs = await new Views(db).resolvers();
    expect(rs).toEqual([
      expect.objectContaining({ wallet: "W1", address: "ResPlay", mode: "play", stake: 100 }),
      expect.objectContaining({ wallet: "W1", address: "ResReal", mode: "real", stake: 0.5 }),
    ]);
  });
});
