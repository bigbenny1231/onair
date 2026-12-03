/** Ingest resilience: a start that hits a 429 retries instead of leaving nothing ingesting, health tells a stall, failed live ingests are retried, a drop needs two misses. */
import { describe, expect, it } from "vitest";
import { Ingestor } from "../src/ingest.ts";
import { voidGateUntil, coinSymbol } from "../src/views.ts";

const ID = "11111111111111111111111111111112";
function make(over: { rpc?: Record<string, unknown>; db?: Record<string, unknown> } = {}) {
  const logs: string[] = [];
  const calls = { programAccounts: 0 };
  const rpc = {
    getProgramAccounts: () => ({ send: async () => { calls.programAccounts++; if (calls.programAccounts <= 2) throw new Error("429 Too Many Requests"); return { context: { slot: 5n }, value: [] }; } }),
    getSignaturesForAddress: () => ({ send: async () => [] }),
    getSlot: () => ({ send: async () => 100n }),
    getSignatureStatuses: () => ({ send: async () => ({ value: [null] }) }),
    ...over.rpc,
  };
  const db = {
    deleteMissingAccounts: async () => 0,
    cursor: async () => null,
    setCursor: async () => undefined,
    hasTx: async () => { throw new Error("db down"); },
    pendingTxs: async () => [{ signature: "SIGX", slot: 1 }],
    dropTxs: async () => [],
    finalizeTxs: async () => undefined,
    ...over.db,
  };
  const client = { ids: { onair_calls: ID }, rpc, codec: () => ({}), codecs: {} };
  const ing = new Ingestor({ db: db as never, client: client as never, wsUrl: "ws://127.0.0.1:1", log: (m) => logs.push(m), initialBackoffMs: 5, finalityMs: 3_600_000 });
  return { ing, logs, calls };
}

describe("ingest start", () => {
  it("retries a failing initial sync with backoff and then reports ready", async () => {
    const { ing, logs, calls } = make();
    expect(ing.health().ready).toBe(false);
    await ing.start();
    expect(calls.programAccounts).toBe(3);
    expect(logs.filter((l) => l.startsWith("initial sync failed")).length).toBe(2);
    expect(ing.health()).toMatchObject({ ok: true, ready: true });
    await ing.stop();
  });
});

describe("ingest health", () => {
  it("is ok at first and fails once nothing has worked for 120 s", () => {
    const { ing } = make();
    const t = Date.now();
    expect(ing.health(t + 60_000).ok).toBe(true);
    expect(ing.health(t + 121_000).ok).toBe(false);
    expect(ing.health(t + 121_000).stalledMs).toBeGreaterThan(120_000);
  });

  it("queues a live transaction that failed to ingest for retry", async () => {
    const { ing, logs } = make();
    await ing.ingest("SIGLIVE");
    expect(ing.health().retryQueue).toBe(1);
    expect(logs.some((l) => l.startsWith("ingest failed; will retry"))).toBe(true);
    await ing.stop();
  });
});

describe("finality drop", () => {
  it("needs two passes in a row that cannot find the transaction", async () => {
    let dropped: string[] = [];
    const { ing } = make({ db: { dropTxs: async (s: string[]) => { dropped = s; return []; } } });
    expect(await ing.finalityPass()).toEqual({ finalized: 0, dropped: 0 });
    expect(dropped).toEqual([]);
    expect(await ing.finalityPass()).toEqual({ finalized: 0, dropped: 1 });
    expect(dropped).toEqual(["SIGX"]);
  });
});

describe("stream and coin shapes", () => {
  it("voidGateUntil is last_void_at + 3600 once 3 of the last 20 calls voided, else null", () => {
    expect(voidGateUntil({ void_bits: 0b111, last_void_at: "1000" })).toBe(4600);
    expect(voidGateUntil({ void_bits: 0b11, last_void_at: "1000" })).toBeNull();
    expect(voidGateUntil({ void_bits: 0b111 << 20, last_void_at: "1000" })).toBeNull(); // older than the 20-call window
    expect(voidGateUntil({})).toBeNull();
  });
  it("reads a coin's on-chain symbol", () => {
    expect(coinSymbol({ symbol: "BOTS" })).toBe("BOTS");
    expect(coinSymbol({})).toBe("");
  });
});

describe("GET /healthz", () => {
  it("answers 503 while ingest is stalled and 200 when healthy", async () => {
    const { createApi } = await import("../src/api.ts");
    let ok = true;
    const ingestor = { on: () => undefined, stored: 3, health: () => ({ ok, ready: true, stalledMs: ok ? 0 : 130_000, stored: 3, retryQueue: 0, watchersDown: [], lastError: ok ? "" : "429" }) };
    const { server } = createApi({ db: {} as never, ingestor: ingestor as never });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as import("node:net").AddressInfo).port;
    try {
      expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      ok = false;
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(r.status).toBe(503);
      expect(JSON.stringify(await r.json())).toContain("stalled");
    } finally {
      server.close();
    }
  });
});
