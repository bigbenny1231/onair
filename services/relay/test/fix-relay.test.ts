/** Fix tests for the relay side of OFF-INDEX-RELAY-1/2/8/10 and OFF-PROOF-BRIDGE-1/12/13. */
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { bytesToHex, canonicalJson, randomBytes, sha256, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { digest, ed25519InstructionData, evidenceRoot, eventMessage, programIdBytes, sessionMessage, settleMessage, ZERO32 } from "@onair/bridge/src/protocol.ts";
import { BridgeHub } from "../src/bridge.ts";
import { authMessage, ChatHub } from "../src/chat.ts";
const TEST_ORIGIN = "wss://relay.test";
import { HouseHub } from "../src/house.ts";
import { LoggingModerator } from "../src/moderation.ts";
import { originAllowed, createRelayServer } from "../src/server.ts";
import { SettleStore } from "../src/settle-store.ts";

const key = (label: string) => keyFromSeed(sha256(utf8ToBytes(`onair-relay-test-${label}`)));
const flush = () => new Promise((r) => setTimeout(r, 10));
class Sock {
  out: Record<string, unknown>[] = [];
  closed: [number?, string?] | null = null;
  ip = "1.1.1.1";
  send = (m: string) => void this.out.push(JSON.parse(m));
  close = (code?: number, reason?: string) => void (this.closed = [code, reason]);
}
const PID = "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q";
const CREATOR = "Creator111111111111111111111111111111111111";
const log = () => {};

function feed(nonceHex: string, label = "bridge") {
  const k = key(label);
  const PID = programIdBytes();
  const sid = randomBytes(16);
  const nonce = Uint8Array.from(Buffer.from(nonceHex, "hex"));
  const sm = sessionMessage({ programId: PID, sessionId: sid, game: 0, startedAtMs: 1000n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: nonce });
  const session = { type: "session", feedKey: toBase58(k.publicKey), sessionId: bytesToHex(sid), game: "lichess", msg: bytesToHex(sm), sig: bytesToHex(k.sign(sm)), bridgeVersion: "test" };
  const msgs: Uint8Array[] = [];
  let prev: Uint8Array = ZERO32;
  const event = (seq: number, kind: number, payload: unknown) => {
    const m = eventMessage({ sessionId: sid, seq: BigInt(seq), atMs: BigInt(1000 + seq), game: 0, kind, prevDigest: prev, payload: canonicalJson(payload) });
    prev = digest(m) as Uint8Array<ArrayBuffer>;
    msgs[seq] = m;
    return { type: "event", seq, msg: bytesToHex(m), sig: bytesToHex(k.sign(m)), event: { kind: "ply", atMs: 1000 + seq, payload } };
  };
  const settle = (seq: number, leaves: number[]) => {
    const root = evidenceRoot(leaves.map((q) => msgs[q]!));
    const subject = sha256(utf8ToBytes("subject")).slice(0, 32);
    const stm = settleMessage({ programId: PID, grade: 0, mode: 0, subject, outcome: 1, evidenceRoot: root, drandRound: 0n });
    const sig = k.sign(stm);
    const decision = event(seq, 2, { settleMsg: bytesToHex(stm) });
    const frame = { type: "settle", seq, subject: toBase58(subject), mode: 0, outcome: 1, evidenceRoot: bytesToHex(root), leaves, settleMsg: bytesToHex(stm), settleSig: bytesToHex(sig), ed25519Ix: bytesToHex(ed25519InstructionData(k.publicKey, sig, stm)) };
    return { decision, frame };
  };
  const subject = toBase58(sha256(utf8ToBytes("subject")).slice(0, 32));
  return { k, feedKey: toBase58(k.publicKey), sid: bytesToHex(sid), session, event, settle, subject };
}


function mkHub(opts: Record<string, unknown> = {}, calls: any[] = []) {
  const f0 = key("bridge");
  const feedKey = toBase58(f0.publicKey);
  const lines: Record<string, unknown>[] = [];
  const indexer: any = {
    creatorByFeedKey: async (k: string) => (k === feedKey ? { id: CREATOR, feedKey: k, authority: "A" } : undefined),
    streamsOf: async () => [{ id: "Stream1" }],
    roomsFor: async () => ({ rooms: ["botball"] }),
    bridgeCalls: async () => calls,
    call: async (id: string) => ({ id, streamId: "Stream1" }),
    stream: async (id: string) => ({ id, creatorId: CREATOR, mode: "play" }),
  };
  const hub = new BridgeHub({ indexer, rooms: { publish: (l) => void lines.push(l) }, proofProgramId: PID, log, now: () => 2000, ...opts });
  return { hub, lines, feedKey };
}
async function connect(hub: BridgeHub, feedKey: string, sid?: string) {
  const s = new Sock();
  const probe = feed("00".repeat(32));
  const on = (await hub.open(s, new URLSearchParams({ feedKey, sessionId: sid ?? probe.sid })))!;
  const f = feed((s.out[0] as any).nonce);
  return { s, on, f, probe };
}
const CALL = { subject: "Call1111111111111111111111111111111111111", streamId: "Stream1", mode: 0, questionHash: "ab", template: "chess.win", params: {}, watchAt: 1, watchEndsAt: 2 };

describe("durable settle queue and ack after chain", () => {
  it("survives a relay restart, hands the settle to the settler again, and acks only on the settler's report", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "relay-")), "q.json");
    const a = mkHub({ store: new SettleStore(path) });
    const c = await connect(a.hub, a.feedKey);
    c.on(JSON.stringify(c.f.session));
    c.on(JSON.stringify(c.f.event(1, 1, { subject: c.f.subject })));
    const { decision, frame } = c.f.settle(2, [1]);
    c.on(JSON.stringify(decision));
    c.on(JSON.stringify(frame));
    await flush();
    expect(existsSync(path)).toBe(true);
    expect(c.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(0);
    // restart: a new hub on the same file
    const b = mkHub({ store: new SettleStore(path) });
    expect(b.hub.queue).toHaveLength(1);
    const got: any[] = [];
    b.hub.addSettler({ send: (m) => void got.push(JSON.parse(m)) });
    expect(got[0]).toMatchObject({ type: "settle", frame: { subject: frame.subject } });
    expect(got[0].leafMessages).toHaveLength(1);
    b.hub.report({ type: "settled", subject: frame.subject, feedKey: b.feedKey, signature: "S" });
    expect(new SettleStore(path).get(frame.subject, b.feedKey)?.state).toBe("settled");
    expect(b.hub.leavesOf(frame.subject)).toMatchObject({ subject: frame.subject, leaves: [1] });
  });

  it("acks a settle the chain refused for good, and tells the rooms", async () => {
    const { hub, lines, feedKey } = mkHub();
    const c = await connect(hub, feedKey);
    c.on(JSON.stringify(c.f.session));
    c.on(JSON.stringify(c.f.event(1, 1, { subject: c.f.subject })));
    const { decision, frame } = c.f.settle(2, [1]);
    c.on(JSON.stringify(decision));
    c.on(JSON.stringify(frame));
    await flush();
    hub.report({ type: "rejected", subject: frame.subject, feedKey, reason: "BadMode" });
    await flush();
    expect(c.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(1);
    expect(lines.some((l) => l.type === "system" && /could not be recorded/.test(String(l.text)))).toBe(true);
  });

  it("refuses a settle frame whose unsigned subject differs from the signed message (OFF-PROOF-BRIDGE-13)", async () => {
    const { hub, feedKey } = mkHub();
    const c = await connect(hub, feedKey);
    c.on(JSON.stringify(c.f.session));
    c.on(JSON.stringify(c.f.event(1, 1, { subject: c.f.subject })));
    const { decision, frame } = c.f.settle(2, [1]);
    c.on(JSON.stringify(decision));
    c.on(JSON.stringify({ ...frame, subject: toBase58(sha256(utf8ToBytes("other")).slice(0, 32)) }));
    await flush();
    expect(String(c.s.closed?.[1])).toMatch(/subject/);
    expect(hub.queue).toHaveLength(0);
  });
});

describe("call frames to the Bridge (OFF-PROOF-BRIDGE-1)", () => {
  it("sends the chain's open calls once per connection, skips ones with no template, never repeats a refused one", async () => {
    const { hub, lines, feedKey } = mkHub({}, [CALL, { ...CALL, subject: "NoTpl11111111111111111111111111111111111111", template: undefined }]);
    const c = await connect(hub, feedKey);
    expect(await hub.pushCalls()).toBe(0); // not authenticated yet: no session kept
    c.on(JSON.stringify(c.f.session));
    await flush();
    expect(await hub.pushCalls()).toBe(1);
    expect(await hub.pushCalls()).toBe(0);
    expect(c.s.out.filter((m) => m.type === "call")).toEqual([{ type: "call", call: { subject: CALL.subject, mode: 0, template: "chess.win", params: {}, watchAt: 1, watchEndsAt: 2 } }]);
    // "already open" from the Bridge is silent; a real refusal reaches the rooms and is not retried
    c.on(JSON.stringify({ type: "call_rejected", subject: CALL.subject, reason: "call already open or settled" }));
    await flush();
    expect(lines.filter((l) => l.type === "system")).toHaveLength(0);
    c.on(JSON.stringify({ type: "call_rejected", subject: CALL.subject, reason: "unknown template x" }));
    await flush();
    expect(lines.filter((l) => l.type === "system")).toHaveLength(1);
    // a new connection of the same session gets the calls again (the Bridge may have restarted) except the refused one
    const again = new Sock();
    const on2 = (await hub.open(again, new URLSearchParams({ feedKey, sessionId: c.probe.sid })))!;
    const f2 = feed((again.out[0] as any).nonce);
    void on2; void f2;
    expect(await hub.pushCalls()).toBe(0);
  });
});

describe("Bridge session table (OFF-PROOF-BRIDGE-12, OFF-INDEX-RELAY-8)", () => {
  it("refuses a flood of frames per second", async () => {
    const { hub, feedKey } = mkHub({ frameBurst: 3, frameRatePerSec: 0.001 });
    const c = await connect(hub, feedKey);
    c.on(JSON.stringify(c.f.session));
    for (let i = 1; i <= 6; i++) c.on(JSON.stringify(c.f.event(i, 11, { i })));
    await flush();
    expect(String(c.s.closed?.[1])).toMatch(/too many frames/);
  });
  it("never evicts a session with a live socket; evicts an idle one", async () => {
    const { hub, feedKey } = mkHub({ maxSessions: 1 });
    const a = await connect(hub, feedKey, "aa".repeat(16));
    a.on(JSON.stringify(a.f.session));
    await flush();
    const b = await connect(hub, feedKey, "bb".repeat(16));
    b.on(JSON.stringify(b.f.session));
    await flush();
    expect(String(b.s.closed?.[1])).toMatch(/session limit/);
    hub.closed(a.s);
    const c = await connect(hub, feedKey, "cc".repeat(16));
    c.on(JSON.stringify(c.f.session));
    await flush();
    expect(c.s.closed).toBeNull();
    expect(hub.status()).toMatchObject({ sessions: 1 });
  });
});

describe("chat limits (OFF-INDEX-RELAY-2)", () => {
  it("lets a socket re-auth as the same wallet but not another, and shares a bucket per IP", async () => {
    const hub = new ChatHub({ origin: TEST_ORIGIN, moderator: new LoggingModerator(log), burst: 2, refillMs: 60_000, maxLen: 50, log, now: () => 1000 });
    const auth = async (on: any, s: Sock, k: any) => {
      const w = toBase58(k.publicKey);
      await on(JSON.stringify({ type: "auth", wallet: w, sig: bytesToHex(k.sign(utf8ToBytes(authMessage(w, [...s.out].reverse().find((m) => m.nonce)!.nonce as string, TEST_ORIGIN)))) }));
    };
    const s = new Sock();
    const on = hub.open(s);
    await auth(on, s, key("w1"));
    await auth(on, s, key("w1"));
    await auth(on, s, key("w2"));
    expect(s.out.filter((m) => m.type === "authed")).toHaveLength(2);
    expect(String(s.out.at(-1)!.message)).toMatch(/another wallet/);
    // many sockets and wallets behind one IP share a budget (burst * 10 = 20 lines)
    let shown = 0;
    for (let i = 0; i < 15; i++) {
      const t = new Sock();
      const o = hub.open(t);
      await o(JSON.stringify({ type: "join", room: "r" }));
      await auth(o, t, key(`ip${i}`));
      for (let j = 0; j < 2; j++) await o(JSON.stringify({ type: "msg", room: "r", text: `m ${i} ${j}` }));
      shown += t.out.filter((m) => m.type === "msg").length;
    }
    expect(shown).toBeLessThanOrEqual(20);
  });
});

describe("origins and the settlers socket", () => {
  it("allows same host and loopback by default, only listed origins otherwise", () => {
    expect(originAllowed("https://onair.example", "onair.example", "")).toBe(true);
    expect(originAllowed("http://localhost:5173", "relay:8795", "")).toBe(true);
    expect(originAllowed("https://evil.example", "onair.example", "")).toBe(false);
    expect(originAllowed("https://a.example", "x", "https://a.example, https://b.example")).toBe(true);
    expect(originAllowed("https://evil.example", "x", "https://a.example")).toBe(false);
    expect(originAllowed("https://evil.example", "x", "*")).toBe(true);
  });

  it("takes the settler token from the Authorization header, and a settler's report acks the Bridge; serves leaves publicly", async () => {
    const { hub, feedKey } = mkHub();
    const server = createRelayServer({ house: new HouseHub({ feedUrl: "", httpUrl: "", log }), chat: new ChatHub({ origin: TEST_ORIGIN, moderator: new LoggingModerator(log), burst: 5, refillMs: 1000, maxLen: 100, log }), bridge: hub, settleToken: "secret-token", corsOrigin: "", maxSocketsPerIp: 8, log });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const c = await connect(hub, feedKey);
      c.on(JSON.stringify(c.f.session));
      c.on(JSON.stringify(c.f.event(1, 1, { subject: c.f.subject })));
      const { decision, frame } = c.f.settle(2, [1]);
      c.on(JSON.stringify(decision));
      c.on(JSON.stringify(frame));
      await flush();
      const bad = new WebSocket(`ws://127.0.0.1:${port}/settlers`, { headers: { authorization: "Bearer nope" } });
      expect(await new Promise<number>((r) => bad.on("close", (code) => r(code)))).toBe(1008);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/settlers`, { headers: { authorization: "Bearer secret-token" } });
      const first = await new Promise<any>((r) => ws.on("message", (d) => r(JSON.parse(String(d)))));
      expect(first).toMatchObject({ type: "settle", frame: { subject: frame.subject } });
      ws.send(JSON.stringify({ type: "settled", subject: frame.subject, feedKey, signature: "S" }));
      await new Promise((r) => setTimeout(r, 100));
      expect(c.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(1);
      const r = await fetch(`http://127.0.0.1:${port}/settles/${frame.subject}/leaves`);
      expect(await r.json()).toMatchObject({ subject: frame.subject, leaves: [1] });
      expect((await fetch(`http://127.0.0.1:${port}/settles/${CREATOR}/leaves`)).status).toBe(404);
      ws.close();
    } finally {
      server.close();
    }
  });
});
