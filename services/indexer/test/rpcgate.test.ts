import { describe, expect, it } from "vitest";
import {
  AddressBuckets, Bucket, Busy, checkWsMessage, clientKey, DEFAULT_LIMITS, forward, limitsFromEnv, parseBody, ReadCache, reply, safeHost, weight, wsUrlOf,
  type Answer, type ForwardStats, type RpcCall,
} from "../src/rpcgate/gate.ts";

const call = (method: string, params?: unknown, id: number | string = 1): RpcCall => ({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });

describe("rpc gate: what is forwarded", () => {
  it("takes one call or a batch of listed methods, keeping the caller's ids", () => {
    const one = parseBody(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getAccountInfo", params: ["x", { encoding: "base64" }] }), DEFAULT_LIMITS);
    expect(one).toMatchObject({ ok: true, batch: false, calls: [{ id: 7, method: "getAccountInfo" }] });
    const many = parseBody(JSON.stringify([call("getSlot", [], "a"), call("getLatestBlockhash", [], "b")]), DEFAULT_LIMITS);
    expect(many).toMatchObject({ ok: true, batch: true });
  });
  it("refuses airdrops, unlisted methods, oversize batches and junk", () => {
    expect(parseBody(JSON.stringify(call("requestAirdrop", ["x", 1e9])), DEFAULT_LIMITS)).toMatchObject({ ok: false, status: 403 });
    expect(parseBody(JSON.stringify(call("getLargestAccounts")), DEFAULT_LIMITS)).toMatchObject({ ok: false, status: 403 });
    expect(parseBody(JSON.stringify(Array.from({ length: 11 }, () => call("getSlot"))), DEFAULT_LIMITS)).toMatchObject({ ok: false, status: 413 });
    expect(parseBody("not json", DEFAULT_LIMITS)).toMatchObject({ ok: false, status: 400 });
    expect(parseBody("[]", DEFAULT_LIMITS)).toMatchObject({ ok: false, status: 400 });
    expect(parseBody(JSON.stringify({ id: 1 }), DEFAULT_LIMITS)).toMatchObject({ ok: false, status: 400 });
  });
  it("weighs scans and sends above plain reads", () => {
    expect(weight([call("getSlot")])).toBe(1);
    expect(weight([call("getProgramAccounts", ["p"]), call("sendTransaction", ["tx"])])).toBe(7);
  });
  it("lets subscriptions through on the socket and nothing else", () => {
    expect(checkWsMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "accountSubscribe", params: ["x"] }))).toMatchObject({ ok: true, method: "accountSubscribe" });
    expect(checkWsMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "programSubscribe", params: ["x"] }))).toMatchObject({ ok: false, id: 2 });
    expect(checkWsMessage(JSON.stringify([{ method: "accountSubscribe" }]))).toMatchObject({ ok: false });
    expect(checkWsMessage(JSON.stringify({ jsonrpc: "2.0", method: "ping" }))).toEqual({ ok: "ignore" });
  });
});

describe("rpc gate: budgets", () => {
  it("a bucket spends its burst, then refills at its rate", () => {
    let t = 0;
    const b = new Bucket(2, 4, () => t);
    expect([b.take(), b.take(), b.take(), b.take(), b.take()]).toEqual([true, true, true, true, false]);
    expect(b.waitMs(1)).toBe(500);
    t += 500;
    expect(b.take()).toBe(true);
    expect(b.take()).toBe(false);
  });
  it("each address has its own bucket, and a full one is forgotten", () => {
    let t = 0;
    const a = new AddressBuckets(1, 2, () => t);
    expect([a.take("1.1.1.1"), a.take("1.1.1.1"), a.take("1.1.1.1")]).toEqual([true, true, false]);
    expect(a.take("2.2.2.2")).toBe(true);
    t += 10_000; a.sweep();
    expect(a.size).toBe(0);
  });
  it("reads limits from the environment within bounds", () => {
    expect(limitsFromEnv({ RPCGATE_UPSTREAM_RPS: "5", RPCGATE_PER_IP_RPS: "0" })).toMatchObject({ upstreamRps: 5, perIpRps: 1 });
    expect(limitsFromEnv({})).toEqual(DEFAULT_LIMITS);
  });
  it("keys IPv6 clients by their /64 and IPv4-mapped clients as IPv4", () => {
    expect(clientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd", undefined)).toBe("v6/2001:db8:1:2");
    expect(clientKey("::ffff:9.9.9.9", undefined)).toBe("9.9.9.9");
    expect(clientKey(undefined, "10.0.0.5")).toBe("10.0.0.5");
  });
});

describe("rpc gate: shared reads", () => {
  it("joins identical reads in flight and reuses the answer for its window, with each caller's own id", async () => {
    let t = 0, n = 0;
    const cache = new ReadCache(() => t);
    const fetch = async () => { n++; await new Promise((r) => setTimeout(r, 5)); return { result: { value: n } }; };
    const a = call("getAccountInfo", ["acct"], 1), b = call("getAccountInfo", ["acct"], 2);
    const [ra, rb] = await Promise.all([cache.get(a, fetch), cache.get(b, fetch)]);
    expect(n).toBe(1);
    expect(reply(a, ra)).toMatchObject({ id: 1, result: { value: 1 } });
    expect(reply(b, rb)).toMatchObject({ id: 2, result: { value: 1 } });
    t += 500; await cache.get(a, fetch); expect(n).toBe(1);
    t += 400; await cache.get(a, fetch); expect(n).toBe(2);
  });
  it("never shares sends, statuses or errors", async () => {
    let n = 0;
    const cache = new ReadCache(() => 0);
    const ok = async () => { n++; return { result: "sig" }; };
    await cache.get(call("sendTransaction", ["tx"]), ok); await cache.get(call("sendTransaction", ["tx"]), ok);
    await cache.get(call("getSignatureStatuses", [["s"]]), ok); await cache.get(call("getSignatureStatuses", [["s"]]), ok);
    expect(n).toBe(4);
    const bad = async () => { n++; return { error: { code: -32000, message: "x" } }; };
    await cache.get(call("getSlot"), bad); await cache.get(call("getSlot"), bad);
    expect(n).toBe(6);
  });
});

describe("rpc gate: the key stays on the box", () => {
  it("logs only the upstream host and derives the socket address from the same URL", () => {
    expect(safeHost("https://devnet.helius-rpc.com/?api-key=SECRET")).toBe("devnet.helius-rpc.com");
    expect(wsUrlOf("https://devnet.helius-rpc.com/?api-key=SECRET")).toBe("wss://devnet.helius-rpc.com/?api-key=SECRET");
  });
});

describe("forward: the private RPC within budget, else the fallback (reads and sends)", () => {
  const stats = (): ForwardStats => ({ upstream: 0, upstream429: 0, upstreamFailed: 0, fallback: 0, fallbackFailed: 0, sendFallback: 0, refusedBusy: 0 });
  function gate(o: { sendRps?: number; sendBurst?: number; upRps?: number; upBurst?: number; primary?: (c: RpcCall) => Promise<Answer>; noFallback?: boolean } = {}) {
    let t = 0;
    const seen = { primary: 0, fallback: 0 };
    const f = {
      up: new Bucket(o.upRps ?? 100, o.upBurst ?? 100, () => t),
      sends: new Bucket(o.sendRps ?? DEFAULT_LIMITS.sendRps, o.sendBurst ?? DEFAULT_LIMITS.sendBurst, () => t),
      primary: async (c: RpcCall) => { seen.primary++; return o.primary ? o.primary(c) : { result: "private" }; },
      fallback: o.noFallback ? undefined : async () => { seen.fallback++; return { result: "public" }; },
      stats: stats(),
      sleep: async (ms: number) => { t += ms; },
    };
    return { f, seen, advance: (ms: number) => { t += ms; } };
  }
  it("defaults: 4 upstream requests/s, sends 3/s with a burst of 15", () => {
    expect(DEFAULT_LIMITS).toMatchObject({ upstreamRps: 4, sendRps: 3, sendBurst: 15 });
  });
  it("a burst of sends over the send budget goes to the fallback instead of being refused", async () => {
    const { f, seen } = gate();
    const out = await Promise.all(Array.from({ length: 20 }, () => forward(call("sendTransaction", ["tx"]), f)));
    expect(out.filter((a) => a.result === "private")).toHaveLength(15);
    expect(out.filter((a) => a.result === "public")).toHaveLength(5);
    expect(seen).toEqual({ primary: 15, fallback: 5 });
    expect(f.stats).toMatchObject({ sendFallback: 5, refusedBusy: 0 });
  });
  it("a send the private RPC answers 429 goes to the fallback", async () => {
    const busy = gate({ primary: async () => { throw new Busy(); } });
    expect(await forward(call("sendTransaction", ["tx"]), busy.f)).toEqual({ result: "public" });
    expect(busy.f.stats).toMatchObject({ upstream429: 1, sendFallback: 1, refusedBusy: 0 });
  });
  it("a send that timed out or got a 5xx / non-JSON answer is not re-sent to the fallback (it may have landed): the error is the answer", async () => {
    for (const msg of ["upstream unreachable", "upstream answered 502", "upstream answer is not JSON-RPC"]) {
      const down = gate({ primary: async () => { throw new Error(msg); } });
      await expect(forward(call("sendTransaction", ["tx"]), down.f)).rejects.toThrow(msg);
      expect(down.seen.fallback).toBe(0);
      expect(down.f.stats).toMatchObject({ upstreamFailed: 1, sendFallback: 0 });
    }
    // a read that failed the same way still goes to the fallback
    const read = gate({ primary: async () => { throw new Error("upstream answered 502"); } });
    expect(await forward(call("getSlot"), read.f)).toEqual({ result: "public" });
  });
  it("a send token is not spent when the shared budget then refuses", async () => {
    const { f, seen } = gate({ upRps: 0.1, upBurst: 1, sendRps: 0.1, sendBurst: 2 });
    await forward(call("getSlot"), f); // spends the only shared token
    expect(await forward(call("sendTransaction", ["tx"]), f)).toEqual({ result: "public" }); // shared budget empty: fallback
    expect(f.sends.waitMs(2)).toBe(0); // both send tokens are still there
    expect(seen).toEqual({ primary: 1, fallback: 1 });
  });
  it("a send's JSON-RPC error (a failed preflight) is the answer, not a reason to send it elsewhere", async () => {
    const { f, seen } = gate({ primary: async () => ({ error: { code: -32002, message: "simulation failed" } }) });
    expect(await forward(call("sendTransaction", ["tx"]), f)).toEqual({ error: { code: -32002, message: "simulation failed" } });
    expect(seen.fallback).toBe(0);
  });
  it("without a fallback a send waits up to 3 s for the send budget, then is answered busy", async () => {
    const { f, seen } = gate({ sendRps: 0.1, sendBurst: 1, noFallback: true });
    expect(await forward(call("sendTransaction", ["tx"]), f)).toEqual({ result: "private" });
    await expect(forward(call("sendTransaction", ["tx"]), f)).rejects.toBeInstanceOf(Busy);
    expect(seen.primary).toBe(1);
    expect(f.stats.refusedBusy).toBe(1);
  });
  it("reads still fall back when the upstream budget is spent; the send budget does not hold reads", async () => {
    const { f, seen } = gate({ upRps: 1, upBurst: 1, sendRps: 0.1, sendBurst: 1 });
    await forward(call("sendTransaction", ["tx"]), f); // spends the only send and upstream token
    expect(await forward(call("getSlot"), f)).toEqual({ result: "private" }); // waited 1 s (under 1.5 s) for an upstream token
    expect(await forward(call("getSlot"), f)).toEqual({ result: "private" });
    expect(seen).toEqual({ primary: 3, fallback: 0 });
    const tight = gate({ upRps: 0.1, upBurst: 1 });
    await forward(call("getSlot"), tight.f);
    expect(await forward(call("getSlot"), tight.f)).toEqual({ result: "public" });
  });
});
