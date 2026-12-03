import { describe, expect, it } from "vitest";
import {
  AddressBuckets, Bucket, checkWsMessage, clientKey, DEFAULT_LIMITS, limitsFromEnv, parseBody, ReadCache, reply, safeHost, weight, wsUrlOf,
  type RpcCall,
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
