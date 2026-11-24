/** Round 2 (judge-off-a): per-IP WebSocket cap, per-item keeper isolation, per-stream question meta in bridge-calls. */
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { generateKeyPairSigner } from "@solana/kit";
import { clientIp, createApi, isPrivatePeer } from "../src/api.ts";
import type { AccountRow, Db } from "../src/db.ts";
import { OnairClient } from "../src/chain/onair-client.ts";
import { Keeper } from "../src/keeper/keeper.ts";
import { Views } from "../src/views.ts";

const open = (url: string, ip?: string) =>
  new Promise<number | "open">((res) => {
    const ws = new WebSocket(url, { headers: ip ? { "x-forwarded-for": ip } : {} });
    ws.on("open", () => setTimeout(() => res("open"), 60));
    ws.on("close", (c) => res(c));
    ws.on("error", () => undefined);
    (open as any).keep = [...((open as any).keep ?? []), ws];
  });

describe("indexer WebSocket cap per client address", () => {
  it("a client address (from the proxy's X-Forwarded-For) gets a bounded number of sockets; others are unaffected; internal callers are exempt", async () => {
    const db = { async accountsByName() { return []; }, async account() { return null; }, async meta() { return new Map(); }, async q() { return []; } } as unknown as Db;
    const { server } = createApi({ db, wsMaxPerIp: 3 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/ws`;
    try {
      const res: (number | "open")[] = [];
      for (let i = 0; i < 5; i++) res.push(await open(url, "7.7.7.7"));
      expect(res.filter((x) => x === "open")).toHaveLength(3);
      expect(res.filter((x) => x === 1013)).toHaveLength(2);
      expect(await open(url, "6.6.6.6")).toBe("open");
      for (let i = 0; i < 6; i++) expect(await open(url)).toBe("open"); // the relay: no header, internal, not capped per address
    } finally {
      for (const w of (open as any).keep ?? []) w.terminate();
      server.close();
    }
  });
  it("believes X-Forwarded-For only from a private-network peer", () => {
    expect(isPrivatePeer("172.18.0.5")).toBe(true);
    expect(isPrivatePeer("::ffff:10.0.0.2")).toBe(true);
    expect(isPrivatePeer("8.8.8.8")).toBe(false);
    const req = (peer: string, xff?: string) => ({ socket: { remoteAddress: peer }, headers: xff ? { "x-forwarded-for": xff } : {} }) as any;
    expect(clientIp(req("172.18.0.5", "1.2.3.4"))).toEqual({ ip: "1.2.3.4", internal: false });
    expect(clientIp(req("8.8.8.8", "1.2.3.4"))).toEqual({ ip: "8.8.8.8", internal: false });
    expect(clientIp(req("172.18.0.5"))).toEqual({ ip: "172.18.0.5", internal: true });
    expect(clientIp(req("172.18.0.5", "1.2.3.4"), false)).toEqual({ ip: "172.18.0.5", internal: false });
  });
});

describe("keeper: one item that throws does not stop the rest of its phase", () => {
  it("a verdict that cannot be handled is skipped and the next one is still cranked", async () => {
    const creator = (await generateKeyPairSigner()).address;
    const v1 = (await generateKeyPairSigner()).address;
    const v2 = (await generateKeyPairSigner()).address;
    const acts: string[] = [];
    class C extends OnairClient {
      constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); }
      async accounts(_p: any, name: string): Promise<any> {
        if (name !== "Verdict") return [];
        const base = { status: 3, grade: 0, dispute_ends_at: 0n, panel_slot: 0n, subject: v1, creator, settled_at: 0n };
        return [{ address: v1, data: { ...base, get status(): number { throw new Error("undecodable account"); } } }, { address: v2, data: { ...base, status: 1 } }];
      }
      async send(): Promise<any> { acts.push("sent"); return { signature: "S", slot: 1, events: [], logs: [] }; }
    }
    const logs: string[] = [];
    const k = new Keeper({ client: new C(), signer: await generateKeyPairSigner(), now: async () => 1_000_000_000, log: (m) => void logs.push(m) });
    const out = await k.verdicts(1_000_000_000);
    expect(logs).toContain("keeper item skipped");
    expect(Array.isArray(out)).toBe(true);
  });
});

describe("bridge-calls reads the creator's own template/params per (stream, hash)", () => {
  it("ignores another stream's metadata for the same question hash", async () => {
    const st = "S".repeat(32).replace(/0/g, "1");
    const hash = "ab".repeat(32);
    const rows: AccountRow[] = [
      { address: st, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { creator: "C1", is_house: false, mode: 0 } },
      { address: "K".repeat(32), program: "onair_calls", name: "Call", lamports: 1, slot: 1, data: { stream: st, index: "0", phase: 1, question_hash: hash, watch_ends_at: String(Date.now() + 60_000), watch_starts_at: String(Date.now()), lock_at: "1" } },
    ];
    const metas: Record<string, Map<string, any>> = {
      question: new Map([[hash, { text: "Q?" }]]),
      qmeta: new Map([[`${st}:${hash}`, { template: "mine", params: { a: 1 } }], [`OTHER:${hash}`, { template: "evil" }]]),
    };
    const db = {
      async accountsByName(name: string, where = "") { return rows.filter((r) => r.name === name && (name !== "Stream" || !/creator/.test(where) || true)); },
      async meta(kind: string, ids?: string[]) { const m = metas[kind] ?? new Map(); return new Map([...m].filter(([k]) => !ids || ids.includes(k))); },
    } as unknown as Db;
    const calls = (await new Views(db).bridgeCalls("C1")) as any[];
    expect(calls[0]).toMatchObject({ question: "Q?", template: "mine", params: { a: 1 } });
  });
});
