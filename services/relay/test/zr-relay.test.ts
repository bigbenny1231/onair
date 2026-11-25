// Zero-residual round, relay: P5-06 (sign-in names the relay origin), P5-08 (house archive), P5-16 (fixture feed key).
import { describe, expect, it } from "vitest";
import { bytesToHex, randomBytes, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { authMessage, ChatHub, normalizeRelayOrigin } from "../src/chat.ts";
import { LoggingModerator } from "../src/moderation.ts";

const log = () => {};
function wallet() {
  const k = keyFromSeed(randomBytes(32));
  return { address: toBase58(k.publicKey), sign: (m: string) => bytesToHex(k.sign(utf8ToBytes(m))) };
}
function open(origin: string) {
  const hub = new ChatHub({ origin, moderator: new LoggingModerator(log), burst: 5, refillMs: 1000, maxLen: 100, log });
  const out: any[] = [];
  const on = hub.open({ ip: "1.1.1.1", send: (m) => void out.push(JSON.parse(m)) });
  return { hub, out, on };
}

describe("P5-06 chat sign-in names the relay origin", () => {
  it("hello announces the origin, and the signed message has four lines ending in relay: <origin>", async () => {
    const { out } = open("wss://onair.example.com");
    expect(out[0]).toMatchObject({ type: "hello", origin: "wss://onair.example.com" });
    expect(authMessage("W", "ab", "wss://onair.example.com")).toBe("ONAIR/CHAT/AUTH/v1\nwallet: W\nnonce: ab\nrelay: wss://onair.example.com");
  });
  it("a signature for another relay origin (or the old three line message) is refused; the right origin signs in", async () => {
    const { out, on } = open("wss://onair.example.com");
    const w = wallet();
    const nonce = out[0].nonce as string;
    await on(JSON.stringify({ type: "auth", wallet: w.address, sig: w.sign(authMessage(w.address, nonce, "wss://evil.example.net")) }));
    expect(out.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("does not match") });
    await on(JSON.stringify({ type: "auth", wallet: w.address, sig: w.sign(`ONAIR/CHAT/AUTH/v1\nwallet: ${w.address}\nnonce: ${nonce}`) }));
    expect(out.at(-1)).toMatchObject({ type: "error" });
    await on(JSON.stringify({ type: "auth", wallet: w.address, sig: w.sign(authMessage(w.address, nonce, "wss://onair.example.com")) }));
    expect(out.some((m) => m.type === "authed" || m.type === "signed_in" || (m.wallet === w.address && m.type !== "error"))).toBe(true);
  });
  it("the origin is normalized the way the browser reads it (URL.origin of the websocket address)", () => {
    expect(normalizeRelayOrigin("https://onair.example.com/relay/")).toBe("wss://onair.example.com");
    expect(normalizeRelayOrigin("wss://onair.example.com:8443/relay")).toBe("wss://onair.example.com:8443");
    expect(normalizeRelayOrigin("http://localhost:8795")).toBe("ws://localhost:8795");
    expect(normalizeRelayOrigin("nonsense")).toBe("");
    expect(normalizeRelayOrigin(undefined)).toBe("");
  });
});

/* ---------------- P5-08 house archive ---------------- */
import type { AddressInfo } from "node:net";
import { BridgeHub, FIXTURE_FEED_KEYS } from "../src/bridge.ts";
import { HouseHub } from "../src/house.ts";
import { createRelayServer } from "../src/server.ts";
import { sha256 } from "@onair/bridge/src/bytes.ts";

const batch = (events: Record<string, unknown>[]) => JSON.stringify({ type: "batch", t: 1, events });
const live = (tick: number, windowId = 4) => ({ type: "checkpoint", channel: "botball", windowId, tick, stateHash: `s${tick}`, prevDigest: `p${tick}`, sig: `g${tick}`, inWindow: false });

describe("P5-08 relay archives signed house events", () => {
  function window(h: HouseHub, id: number, extra: Record<string, unknown>[] = []) {
    h.onUpstream(batch([live(id * 100 + 1, id - 1), live(id * 100 + 2, id - 1)]));
    h.onUpstream(batch([{ type: "phase", channel: "botball", phase: "open", windowId: id, question: { id: 1, text: "Q?" }, secretHash: "aa", sig: "sig-open" }, { type: "frames", channel: "botball", tick: 1 }, ...extra]));
    h.onUpstream(batch([{ type: "checkpoint", channel: "botball", windowId: id, tick: 1, stateHash: "x", prevDigest: "y", sig: "z", inWindow: true }]));
  }
  it("stores the open phase, live checkpoints before it, the window's checkpoints and verdict; skips unsigned frames", () => {
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log });
    window(h, 5);
    h.onUpstream(batch([{ type: "verdict", channel: "botball", windowId: 5, outcome: "YES", sig: "v", call: "Call1" }]));
    const a = h.archiveOf("botball", 5)!;
    expect(a.settled).toBe(true);
    expect(a.live.map((e) => e.tick)).toEqual([501, 502]);
    expect(a.events.map((e) => e.type)).toEqual(["phase", "checkpoint", "verdict"]);
    expect(a.events[0]).toMatchObject({ sig: "sig-open" });
    expect(h.archiveOf("botball", 6)).toBeUndefined();
  });
  it("survives a restart: the archive is written to disk and a new hub reads it back (a corrupt file starts empty)", async () => {
    const { mkdtempSync, writeFileSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const archivePath = join(mkdtempSync(join(tmpdir(), "relay-archive-")), "sub", "archive.json");
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath });
    window(h, 5);
    h.onUpstream(batch([{ type: "verdict", channel: "botball", windowId: 5, outcome: "YES", sig: "v", call: "Call1" }]));
    h.stop(); // writes the snapshot now
    const again = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath });
    const a = again.archiveOf("botball", 5)!;
    expect(a.settled).toBe(true);
    expect(a.events.map((e) => e.type)).toEqual(["phase", "checkpoint", "verdict"]);
    expect(a.live.map((e) => e.tick)).toEqual([501, 502]);
    // the live tail came back too: the next window's anchor chain starts where it left off
    again.onUpstream(batch([{ type: "phase", channel: "botball", phase: "open", windowId: 6, question: { id: 1, text: "Q?" }, secretHash: "aa", sig: "s6" }]));
    expect(again.archiveOf("botball", 6)!.live.length).toBeGreaterThan(0);
    again.stop();
    // a damaged window file loses only that window
    const file = join(`${archivePath}.d`, "botball-5.json");
    writeFileSync(file, readFileSync(file, "utf8").slice(0, 20));
    const damaged = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath });
    expect(damaged.archiveOf("botball", 5)).toBeUndefined();
    expect(damaged.archiveOf("botball", 6)).toBeDefined();
  });
  it("writes only the windows that changed (one file per window), removes dropped ones, and migrates the older single-file snapshot", async () => {
    const { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    let t = 1_000;
    const archivePath = join(mkdtempSync(join(tmpdir(), "relay-archive-")), "archive.json");
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath, archiveMaxWindows: 2, now: () => t });
    window(h, 5); window(h, 6);
    h.saveArchive();
    const dir = `${archivePath}.d`;
    expect(readdirSync(dir).sort()).toEqual(["botball-5.json", "botball-6.json", "tail.json"]);
    // a sentinel in window 5's file survives a save that only touched window 6: window 5 is not rewritten
    writeFileSync(join(dir, "botball-5.json"), "SENTINEL");
    h.onUpstream(batch([{ type: "checkpoint", channel: "botball", windowId: 6, tick: 9, stateHash: "x", prevDigest: "y", sig: "z", inWindow: true }]));
    h.saveArchive();
    expect(readFileSync(join(dir, "botball-5.json"), "utf8")).toBe("SENTINEL");
    expect(JSON.parse(readFileSync(join(dir, "botball-6.json"), "utf8")).events.length).toBeGreaterThan(2);
    // a third window evicts the oldest: its file is removed on the next save
    window(h, 7);
    h.saveArchive();
    expect(existsSync(join(dir, "botball-5.json"))).toBe(false);
    expect(existsSync(join(dir, "botball-7.json"))).toBe(true);
    // the old single-file snapshot is read once, written into the directory and set aside
    const legacy = join(mkdtempSync(join(tmpdir(), "relay-archive-")), "archive.json");
    const src = new HouseHub({ feedUrl: "", httpUrl: "", log });
    window(src, 9);
    writeFileSync(legacy, JSON.stringify({ v: 1, windows: [(src as any).archive.get("botball:9")], liveTail: {} }));
    const mig = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath: legacy });
    expect(mig.archiveOf("botball", 9)).toBeDefined();
    mig.stop();
    expect(existsSync(join(`${legacy}.d`, "botball-9.json"))).toBe(true);
    expect(existsSync(legacy)).toBe(false);
    expect(new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath: legacy }).archiveOf("botball", 9)).toBeDefined();
  });
  it("is bounded: events per window, windows in all, and dropped after the retention", () => {
    let t = 1_000;
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log, archiveMaxEventsPerWindow: 5, archiveMaxWindows: 3, archiveRetentionMs: 10_000, now: () => t });
    window(h, 1);
    for (let i = 0; i < 20; i++) h.onUpstream(batch([{ type: "checkpoint", channel: "botball", windowId: 1, tick: i, stateHash: "x", prevDigest: "y", sig: "z", inWindow: true }]));
    const a = h.archiveOf("botball", 1)!;
    expect(a.events.length).toBe(5);
    expect(a.truncated).toBe(true);
    h.onUpstream(batch([{ type: "verdict", channel: "botball", windowId: 1, outcome: "NO", sig: "v" }])); // the verdict is always kept
    expect(h.archiveOf("botball", 1)!.events.at(-1)).toMatchObject({ type: "verdict" });
    for (const id of [2, 3, 4]) window(h, id);
    expect(h.archiveOf("botball", 1)).toBeUndefined(); // evicted: only 3 windows kept
    expect(h.archiveOf("botball", 4)).toBeDefined();
    t += 20_000;
    expect(h.archiveOf("botball", 4)).toBeUndefined(); // past the retention
    expect(h.archiveStats.windows).toBe(0);
    expect(h.archiveStats.bytes).toBe(0);
  });
  it("is served at /house/archive/<channel>/<windowId>.json (404 for unknown)", async () => {
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log });
    window(h, 7);
    const server = createRelayServer({ house: h, chat: new ChatHub({ origin: "wss://r.test", moderator: new LoggingModerator(log), burst: 5, refillMs: 1000, maxLen: 100, log }), bridge: new BridgeHub({ indexer: { enabled: false } as any, rooms: { publish: () => {} }, proofProgramId: "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q", log }), settleToken: "t", corsOrigin: "", maxSocketsPerIp: 8, log });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const ok = await fetch(`${base}/house/archive/botball/7.json`);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ channel: "botball", windowId: 7, events: [{ type: "phase" }, { type: "checkpoint" }] });
      expect((await fetch(`${base}/house/archive/botball/8.json`)).status).toBe(404);
      expect((await fetch(`${base}/house/archive/nope/7.json`)).status).toBe(404);
    } finally {
      server.close();
    }
  });
});

/* ---------------- P5-16 fixture feed key ---------------- */

describe("P5-16 the published fixture feed key", () => {
  it("is the key the Bridge test vectors derive from a public string", () => {
    const k = keyFromSeed(sha256(utf8ToBytes("onair-bridge-test-vector-seed-v1")));
    expect(FIXTURE_FEED_KEYS.has(toBase58(k.publicKey))).toBe(true);
  });
  function hub(allow?: boolean) {
    let asked = 0;
    const h = new BridgeHub({ allowFixtureKey: allow, indexer: { enabled: true, creatorByFeedKey: async () => (asked++, undefined) } as any, rooms: { publish: () => {} }, proofProgramId: "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q", log });
    return { h, asked: () => asked };
  }
  it("BridgeHub.open refuses it by default, before any indexer lookup", async () => {
    const { h, asked } = hub();
    const out: any[] = [];
    let closed: number | undefined;
    const handler = await h.open({ send: (m: string) => void out.push(JSON.parse(m)), close: (c: number) => void (closed = c) } as any, new URLSearchParams({ feedKey: [...FIXTURE_FEED_KEYS][0]!, sessionId: "ab".repeat(16) }));
    expect(handler).toBeUndefined();
    expect(out[0]).toMatchObject({ type: "error", message: expect.stringContaining("fixture") });
    expect(closed).toBe(1008);
    expect(asked()).toBe(0);
  });
  it("RELAY_ALLOW_FIXTURE_KEY=true lets it through to the normal checks (dev)", async () => {
    const { h, asked } = hub(true);
    const out: any[] = [];
    await h.open({ send: (m: string) => void out.push(JSON.parse(m)), close: () => {} } as any, new URLSearchParams({ feedKey: [...FIXTURE_FEED_KEYS][0]!, sessionId: "ab".repeat(16) }));
    expect(asked()).toBe(1);
    expect(out[0].message).toContain("not on any creator account");
  });
});

/* ---------------- P5-10 relay sends the indexer's internal token ---------------- */
import { IndexerClient } from "../src/indexer.ts";
describe("P5-10 relay -> indexer bearer token", () => {
  it("every read and the admin write carry INDEXER_INTERNAL_TOKEN when set", async () => {
    const seen: { url: string; auth?: string }[] = [];
    const f = (async (url: string, init?: any) => { seen.push({ url: String(url), auth: init?.headers?.authorization }); return new Response("[]", { status: 200 }); }) as unknown as typeof fetch;
    const ix = new IndexerClient("http://indexer:8080", "admin-token", f, 0, "internal-token");
    await ix.creatorByFeedKey("k", 0);
    await ix.putQuestion("ab".repeat(32), "text");
    expect(seen.map((s) => s.auth)).toEqual(["Bearer internal-token", "Bearer internal-token"]);
    const plain = new IndexerClient("http://indexer:8080", "admin-token", f, 0);
    seen.length = 0;
    await plain.creatorByFeedKey("k", 0);
    await plain.putQuestion("ab".repeat(32), "text");
    expect(seen.map((s) => s.auth)).toEqual([undefined, "Bearer admin-token"]);
  });
});
