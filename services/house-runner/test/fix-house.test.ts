// Fixes for the verify-house findings (chain adapter side): lock_at from the chain, void marker, config gate, WS caps.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { signerFromSeed, sha256, utf8ToBytes } from "@onair/house-sim";
import { SolanaHouseChain } from "../src/solana-chain.ts";
import { base58Encode } from "../src/chain/idl-codec.ts";
import { FeedServer } from "../src/feed-server.ts";
import { DiskStore } from "../src/infra.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const feed = signerFromSeed(sha256(utf8ToBytes("fix-house feed")));
const feedAddr = base58Encode(feed.publicKey);

async function mk(stateFile?: string) {
  const keeper = await generateKeyPairSigner();
  const authority = (await generateKeyPairSigner()).address;
  const stream = (await generateKeyPairSigner()).address;
  const logs: string[] = [];
  const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: stream } as never, log: (m) => logs.push(m), stateFile });
  const creator = await chain.client.pdas.core.creator(authority);
  const c: any = chain.client;
  const sent: unknown[] = [];
  const lockAt = 1_764_000_012n;
  c.fetchRaw = async () => null;
  c.account = async (_p: string, _a: string, name?: string) => {
    if (name === "Creator") return { feed_key: feedAddr, is_house: true };
    if (name === "Stream") return { creator, mode: 0, is_house: true, next_call: 1n };
    if (name === "Call") return { phase: 0, stream, drand_round: 0n, lock_at: lockAt };
    if (name === "Commitment") return { revealed: true, hash: new Uint8Array(32) };
    return null;
  };
  c.send = async (...args: unknown[]) => { sent.push(args); return { signature: "sig", slot: 1 }; };
  (chain as any).checkBond = async () => [];
  return { chain, logs, sent, lockAt };
}

describe("chain adapter: open reports the chain's lock_at (finding 4)", () => {
  it("openCall resolves with lockAtMs from the Call account read after open_call", async () => {
    const t = await mk();
    const r = await t.chain.openCall({ channel: "botball", windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) });
    expect(r).toEqual({ lockAtMs: Number(t.lockAt) * 1000 });
    expect(t.chain.callFor("botball", 1)).toBeTruthy();
    // idempotent: a second ask for the same window returns the same lock time without another tx
    const n = t.sent.length;
    expect(await t.chain.openCall({ channel: "botball", windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) })).toEqual(r);
    expect(t.sent.length).toBe(n);
  });
});

describe("chain adapter: no window before the config root is on chain (finding 11)", () => {
  it("openCall fails until commitHouseConfig has gone through", async () => {
    const t = await mk();
    (t.chain as any).commitRoot = async () => { throw new Error("commit failed"); };
    await t.chain.commitHouseConfig({ configRoot: "ab".repeat(32) } as never);
    const r = await t.chain.openCall({ channel: "botball", windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) });
    expect(r).toBeUndefined();
    expect(t.chain.callFor("botball", 1)).toBeUndefined();
    expect(t.chain.failures.some((f) => /config root is not committed/.test(f.error))).toBe(true);
  });
});

describe("chain adapter: a failed config root commit is retried (devnet: every window voided after one failed send)", () => {
  it("keeps trying, lists each failure on health(), and windows open once it lands", async () => {
    const t = await mk();
    (t.chain as any).o.pollMs = 1;
    let tries = 0;
    (t.chain as any).commitRoot = async () => { tries++; if (tries < 3) throw new Error("429 Too Many Requests from https://rpc.example/?api-key=SECRET"); };
    await t.chain.commitHouseConfig({ configRoot: "ab".repeat(32) } as never);
    await t.chain.drain();
    expect(tries).toBe(3);
    const h = t.chain.health();
    expect(h.configCommitted).toBe(true);
    expect(h.recentFailures.length).toBe(1); // repeats of the same step replace each other
    expect(h.recentFailures[0]!.step).toBe("commitHouseConfig (try 2)");
    expect(h.recentFailures[0]!.error).not.toMatch(/SECRET|https:/);
    const r = await t.chain.openCall({ channel: "botball", windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) });
    expect(r).toEqual({ lockAtMs: Number(t.lockAt) * 1000 });
  });
});

describe("chain adapter: config root retry stops on a permanent error and on close()", () => {
  it("does not retry an error waiting cannot fix", async () => {
    const t = await mk();
    (t.chain as any).o.pollMs = 1;
    let tries = 0;
    (t.chain as any).commitRoot = async () => { tries++; throw new Error("house config root commitment X holds a different hash"); };
    await t.chain.commitHouseConfig({ configRoot: "ab".repeat(32) } as never);
    await t.chain.drain();
    expect(tries).toBe(1);
    expect(t.chain.health().configCommitted).toBe(false);
  });
  it("close() ends the loop so drain() returns during an outage, and failure text hides paths", async () => {
    const t = await mk();
    let tries = 0;
    (t.chain as any).commitRoot = async () => { tries++; throw new Error("ENOENT: no such file '/opt/onair/keys/house/house-keeper.json'"); };
    await t.chain.commitHouseConfig({ configRoot: "ab".repeat(32) } as never);
    await new Promise((r) => setTimeout(r, 50));
    t.chain.close();
    await t.chain.drain();
    expect(tries).toBeGreaterThanOrEqual(1);
    expect(t.chain.health().recentFailures[0]!.error).not.toMatch(/opt\/onair/);
  });
});

describe("chain adapter: an abandoned open is voided on its own lane (devnet: late opens chained into timeouts)", () => {
  it("frees the open lane at once but settles abandonOpen only after the void ran", async () => {
    const t = await mk();
    const orphan = (await generateKeyPairSigner()).address;
    (t.chain as any).setPending("botball", 5, orphan);
    let voided = false;
    (t.chain as any).voidNow = () => new Promise<void>((r) => setTimeout(() => { voided = true; r(); }, 300));
    let settled = false;
    const p = t.chain.abandonOpen({ channel: "botball", windowId: 5, reason: "late" }).then(() => { settled = true; });
    const r = await t.chain.openCall({ channel: "botball", windowId: 6, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) });
    expect(r).toEqual({ lockAtMs: Number(t.lockAt) * 1000 });
    expect(voided).toBe(false);
    expect(settled).toBe(false);
    await p;
    expect(voided).toBe(true);
  });
});

describe("chain adapter: a voided window never gets a verdict (finding 13)", () => {
  it("settle() after voidCall() writes nothing, and the marker survives a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "house-void-"));
    const file = join(dir, "calls.json");
    const t = await mk(file);
    await t.chain.openCall({ channel: "botball", windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) });
    await t.chain.voidCall({ channel: "botball", windowId: 1, reason: "test" });
    await t.chain.drain();
    const before = t.sent.length;
    const msg = new Uint8Array(218);
    msg.set(new TextEncoder().encode("ONAIR/HOUSE/VERDICT/v1"), 0);
    await t.chain.settle({ channel: "botball", windowId: 1, outcome: "YES", verdictMsg: msg } as never);
    await t.chain.drain();
    expect(t.sent.length).toBe(before);
    expect(t.logs.some((l) => /voided by the runner/.test(l))).toBe(true);
    const again = await mk(file);
    expect(again.chain.callFor("botball", 1)).toBe(t.chain.callFor("botball", 1));
    expect((again.chain as any).voided.has(t.chain.callFor("botball", 1))).toBe(true);
  });
});

describe("feed server: connection caps (finding 12)", () => {
  it("refuses sockets past the per-IP and total caps and frees the slot on close", async () => {
    const store = new DiskStore(mkdtempSync(join(tmpdir(), "house-feed-")));
    const srv = new FeedServer({ store, hello: () => ({}), status: () => ({}), log: () => undefined }, { maxClients: 3, maxPerIp: 2 });
    const port = await srv.listen(0, "127.0.0.1");
    const open = () => new Promise<{ ws: WebSocket; code: number | null }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/feed`, { headers: { "x-forwarded-for": "9.9.9.9" } });
      let got = false;
      ws.on("message", () => { if (!got) { got = true; resolve({ ws, code: null }); } });
      ws.on("close", (code) => { if (!got) resolve({ ws, code }); });
    });
    const a = await open(), b = await open(), c = await open();
    expect(a.code).toBeNull();
    expect(b.code).toBeNull();
    expect(c.code).toBe(1013);
    a.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    const d = await open();
    expect(d.code).toBeNull();
    for (const x of [a, b, c, d]) x.ws.terminate();
    await srv.close();
  });
});
