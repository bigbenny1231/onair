// R2 off-chain fixes in the indexer: RT-D-7 (shared heavy bucket).
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import type { Db } from "../src/db.ts";

const listen = async (o: Parameters<typeof createApi>[0]) => {
  const api = createApi(o);
  await new Promise<void>((r) => api.server.listen(0, "127.0.0.1", r));
  return { ...api, port: (api.server.address() as AddressInfo).port };
};

describe("RT-D-7 (R2): cache hits are not charged, and the routes do not share one 60/min bucket", () => {
  it("a normal page (markets per row, catalog, leaderboard) for several users behind one address never gets a 429", async () => {
    const db = { q: async () => [], accountsByName: async () => [], meta: async () => new Map() } as unknown as Db;
    const a = await listen({ db, log: () => {} });
    const get = (path: string, ip: string) => fetch(`http://127.0.0.1:${a.port}${path}`, { headers: { "x-forwarded-for": ip } }).then((r) => r.status);
    try {
      const statuses: number[] = [];
      // 5 users behind one NAT, one minute of polling: 12 rounds of 5 s; each round a markets call for 30 rows, a catalog and a leaderboard.
      for (let round = 0; round < 12; round++) {
        for (let u = 0; u < 5; u++) {
          const calls = [get("/v1/catalog", "9.9.9.9"), get("/v1/leaderboard?mode=real&days=30&limit=500", "9.9.9.9")];
          for (let row = 0; row < 30; row++) calls.push(get("/v1/markets", "9.9.9.9"));
          statuses.push(...(await Promise.all(calls)));
        }
      }
      expect(statuses.filter((s) => s === 429)).toEqual([]);
    } finally {
      a.server.close();
    }
  }, 60_000);

  it("real abuse stays limited: uncached events queries and cache-missing markets scans are capped per address, other addresses unaffected", async () => {
    let queries = 0;
    // 200 real streams: a request for each is a distinct cache key, so each is real work. (P5-19: a key that is NOT an indexed
    // stream is no longer work at all, see zr-indexer.test.ts.)
    const streams = Array.from({ length: 200 }, (_, i) => `${"1".repeat(31)}${String.fromCharCode(97 + (i % 26))}${i}`.slice(0, 44));
    const db = { q: async () => (queries++, []), events: async () => (queries++, []), accountsByName: async (name: string) => (name === "Stream" ? streams.map((address) => ({ address, name: "Stream", data: {} })) : (queries++, [])), meta: async () => new Map() } as unknown as Db;
    const a = await listen({ db, log: () => {}, limits: { scan: 120, events: 60, board: 60, reads: 3000 } });
    const get = (path: string, ip: string) => fetch(`http://127.0.0.1:${a.port}${path}`, { headers: { "x-forwarded-for": ip } }).then((r) => r.status);
    try {
      const ev: number[] = [];
      for (let i = 0; i < 80; i++) ev.push(await get(`/v1/events?limit=${i + 1}`, "6.6.6.6"));
      expect(ev.filter((s) => s === 429).length).toBeGreaterThan(0);
      expect(ev.filter((s) => s !== 429).length).toBeLessThanOrEqual(60);
      // distinct markets keys defeat the cache: each is real work, so they are capped too
      const mk: number[] = [];
      for (const s of streams) mk.push(await get(`/v1/markets?stream=${s}`, "6.6.6.6"));
      expect(mk.filter((s) => s === 429).length).toBeGreaterThan(0);
      // another address is not affected by that one's abuse
      expect(await get("/v1/markets", "7.7.7.7")).not.toBe(429);
    } finally {
      a.server.close();
    }
  }, 60_000);
});
