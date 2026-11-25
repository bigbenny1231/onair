import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { bytesToHex, canonicalJson, randomBytes, sha256, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { digest, ed25519InstructionData, evidenceRoot, eventMessage, programIdBytes, sessionMessage, settleMessage, ZERO32 } from "@onair/bridge/src/protocol.ts";
import { BridgeHub } from "../src/bridge.ts";
import { CallFeed } from "../src/calls.ts";
import { authMessage, ChatHub } from "../src/chat.ts";
const TEST_ORIGIN = "wss://relay.test";
import { loadConfig } from "../src/config.ts";
import { HouseHub } from "../src/house.ts";
import type { IndexerClient } from "../src/indexer.ts";
import { GatewayModerator, LoggingModerator, type Moderator } from "../src/moderation.ts";
import { createRelayServer } from "../src/server.ts";

const log = () => {};
const key = (label: string) => keyFromSeed(sha256(utf8ToBytes(`onair-relay-test-${label}`)));
const STREAM = "Stream1111111111111111111111111111111111111";
const CALL = "Ca11111111111111111111111111111111111111111";

function fakeIndexer(feedKey?: string, extra: Partial<Record<string, unknown>> = {}): IndexerClient & { questions: [string, string][] } {
  const questions: [string, string][] = [];
  return {
    enabled: true,
    base: "http://indexer",
    questions,
    creatorByFeedKey: async (k: string) => (k === feedKey ? { id: "Creator111111111111111111111111111111111111", feedKey: k, authority: "Auth1111111111111111111111111111111111111111" } : undefined),
    streamsOf: async () => [{ id: STREAM }],
    roomsFor: async () => ({ rooms: ["botball", STREAM], mode: "play" }),
    streamFor: async () => STREAM,
    badges: async (wallet: string) => ({ wallet, holder: true, coins: [{ mint: "M", sym: "BOLT" }], resolver: false, creator: false }),
    call: async (id: string) => ({ id, streamId: STREAM }),
    stream: async (id: string) => ({ id, creatorId: "Creator111111111111111111111111111111111111", mode: "play" }),
    putQuestion: async (h: string, t: string) => (questions.push([h, t]), true),
    ...extra,
  } as unknown as IndexerClient & { questions: [string, string][] };
}

class Sock {
  out: Record<string, unknown>[] = [];
  closed: [number?, string?] | null = null;
  ip = "1.1.1.1";
  send = (m: string) => void this.out.push(JSON.parse(m));
  close = (code?: number, reason?: string) => void (this.closed = [code, reason]);
  last(type?: string) {
    const l = type ? this.out.filter((m) => m.type === type) : this.out;
    return l[l.length - 1];
  }
}

const flush = () => new Promise((r) => setTimeout(r, 5));

/* ---------------- house feed ---------------- */

describe("house feed fan-out", () => {
  it("re-sends hello, filters by channel, snapshots the open window and publishes question text", () => {
    const qs: [string, string][] = [];
    const h = new HouseHub({ feedUrl: "", httpUrl: "http://house", log, onQuestion: (a, b) => qs.push([a, b]) });
    h.onUpstream(JSON.stringify({ type: "hello", v: 1, channels: ["botball", "engine-room", "hilo"] }));
    const text = "Red scores in the next 20 seconds?";
    h.onUpstream(
      JSON.stringify({
        type: "batch",
        t: 1,
        events: [
          { type: "phase", channel: "botball", phase: "open", windowId: 7, question: { id: "q", text } },
          { type: "coach", channel: "botball", windowId: 7, picks: [{ team: 0, card: "press", reason: "r", source: "ai" }] },
          { type: "frames", channel: "botball", frames: [] },
          { type: "ply", channel: "engine-room", ply: { san: "e4" }, fen: "x" },
        ],
      }),
    );
    expect(qs).toEqual([[createHash("sha256").update(text).digest("hex"), text]]);

    const got: Record<string, unknown>[] = [];
    const c = { channels: new Set(["botball"] as const) as Set<"botball" | "engine-room" | "hilo">, send: (m: string) => void got.push(JSON.parse(m)), buffered: () => 0 };
    h.addClient(c);
    expect(got[0]).toMatchObject({ type: "hello", relay: true, v: 1 });
    expect(got[1]).toMatchObject({ type: "batch", snapshot: true });
    expect((got[1]!.events as { type: string }[]).map((e) => e.type)).toEqual(["phase", "coach"]);

    h.onUpstream(JSON.stringify({ type: "batch", t: 2, events: [{ type: "ply", channel: "engine-room" }] }));
    expect(got).toHaveLength(2); // other channel filtered out
    h.onUpstream(JSON.stringify({ type: "batch", t: 3, events: [{ type: "phase", channel: "botball", phase: "lock", windowId: 7 }] }));
    expect(got).toHaveLength(3);

    h.resubscribe(c, ["botball", "engine-room"]);
    expect((got[3]!.events as { type: string }[]).map((e) => e.type)).toEqual(["ply"]);
  });

  it("maps a verdict's call to its bundle on the house runner", async () => {
    const h = new HouseHub({ feedUrl: "", httpUrl: "http://house:8790/", log });
    h.onUpstream(JSON.stringify({ type: "batch", t: 1, events: [{ type: "verdict", channel: "botball", windowId: 9, outcome: "YES", call: CALL, at: 5 }] }));
    expect(h.verdictFor(CALL)).toMatchObject({ channel: "botball", windowId: 9, outcome: "YES" });
    let asked = "";
    const r = await h.bundle(CALL, (async (u: string) => ((asked = u), new Response('{"v":1}'))) as unknown as typeof fetch);
    expect(asked).toBe("http://house:8790/bundles/botball/9.json");
    expect(r).toEqual({ status: 200, body: '{"v":1}' });
    expect((await h.bundle("Other111111111111111111111111111111111111111")).status).toBe(404);
  });
});

/* ---------------- chat ---------------- */

function chat(moderator: Moderator = new LoggingModerator(log), now = () => 1000) {
  return new ChatHub({ origin: TEST_ORIGIN, moderator, indexer: fakeIndexer(), burst: 2, refillMs: 2000, maxLen: 20, log, now });
}

async function signIn(hub: ChatHub, label = "w") {
  const k = key(label);
  const wallet = toBase58(k.publicKey);
  const s = new Sock();
  const on = hub.open(s);
  const nonce = s.out[0]!.nonce as string;
  await on(JSON.stringify({ type: "auth", wallet, sig: bytesToHex(k.sign(utf8ToBytes(authMessage(wallet, nonce, TEST_ORIGIN)))) }));
  return { s, on, wallet, k, nonce };
}

describe("room chat", () => {
  it("signs in with a wallet signature over the socket's nonce, once", async () => {
    const hub = chat();
    const { s, on, wallet, k, nonce } = await signIn(hub);
    expect(s.last()).toMatchObject({ type: "authed", wallet });
    // the same signature does not sign in again: the nonce rotated
    await on(JSON.stringify({ type: "auth", wallet, sig: bytesToHex(k.sign(utf8ToBytes(authMessage(wallet, nonce, TEST_ORIGIN)))) }));
    expect(s.last()).toMatchObject({ type: "error" });
    // another wallet's signature is refused
    const other = new Sock();
    const on2 = hub.open(other);
    await on2(JSON.stringify({ type: "auth", wallet, sig: bytesToHex(key("x").sign(utf8ToBytes(authMessage(wallet, other.out[0]!.nonce as string, TEST_ORIGIN)))) }));
    expect(other.last()).toMatchObject({ type: "error" });
  });

  it("lets anyone watch, only signed-in wallets post, with badges, rate limit, repeat filter and length cap", async () => {
    const hub = chat();
    const watcher = new Sock();
    const w = hub.open(watcher);
    await w(JSON.stringify({ type: "join", room: "botball" }));
    expect(watcher.last()).toMatchObject({ type: "joined", room: "botball", wallet: null, viewers: 1 });
    await w(JSON.stringify({ type: "msg", room: "botball", text: "hi" }));
    expect(watcher.last()).toMatchObject({ type: "error", message: expect.stringMatching(/sign in/) });

    const { s, on, wallet } = await signIn(hub);
    await on(JSON.stringify({ type: "msg", room: "botball", text: "hi" }));
    expect(s.last()).toMatchObject({ type: "error", message: expect.stringMatching(/join/) });
    await on(JSON.stringify({ type: "join", room: "botball" }));
    expect(s.last()).toMatchObject({ type: "joined", badges: { holder: true, coins: ["BOLT"] }, viewers: 2 });
    await on(JSON.stringify({ type: "msg", room: "botball", text: "go red", id: "c1" }));
    expect(watcher.last()).toMatchObject({ type: "msg", room: "botball", wallet, text: "go red", clientId: "c1", badges: { holder: true } });
    await on(JSON.stringify({ type: "msg", room: "botball", text: "GO RED" }));
    expect(s.last()).toMatchObject({ code: "repeat" });
    await on(JSON.stringify({ type: "msg", room: "botball", text: "x".repeat(21) }));
    expect(s.last()).toMatchObject({ message: expect.stringMatching(/20 characters/) });
    await on(JSON.stringify({ type: "msg", room: "botball", text: "two" }));
    await on(JSON.stringify({ type: "msg", room: "botball", text: "three" }));
    expect(s.last()).toMatchObject({ code: "rate" });
    expect(hub.presence()).toEqual({ botball: 2 });
    hub.close(watcher);
    expect(hub.presence()).toEqual({ botball: 1 });
  });

  it("moderation through the gateway hides or holds lines, and falls back when the gateway is down", async () => {
    const calls: unknown[] = [];
    const answer = (action: string) =>
      new GatewayModerator({
        url: "http://gw/",
        token: "t",
        deadlineMs: 100,
        onError: "hold",
        log,
        fetch: (async (u: string, init: RequestInit) => (calls.push([u, JSON.parse(String(init.body))]), new Response(JSON.stringify({ output: { action, verdict: "x", categories: [] } })))) as unknown as typeof fetch,
      });
    for (const [action, reply] of [["hide", "hidden"], ["hold", "held"]] as const) {
      const hub = chat(answer(action));
      const { s, on } = await signIn(hub);
      await on(JSON.stringify({ type: "join", room: "botball" }));
      await on(JSON.stringify({ type: "msg", room: "botball", text: "bad", id: "z" }));
      expect(s.last()).toMatchObject({ type: reply, id: "z" });
      expect(s.out.some((m) => m.type === "msg")).toBe(false);
    }
    expect(calls[0]).toEqual(["http://gw/v1/run", { job: "chat_moderation", input: { text: "bad", streamId: "botball", userId: expect.any(String) }, deadlineMs: 100 }]);
    const down = new GatewayModerator({ url: "http://gw", token: "", deadlineMs: 100, onError: "hold", log, fetch: (async () => { throw new Error("refused"); }) as unknown as typeof fetch });
    expect(await down.check("x", "r", "w")).toEqual({ action: "hold", source: "fallback" });
  });
});

/* ---------------- Bridge feeds ---------------- */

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

describe("Bridge feeds", () => {
  const setup = (opts: Partial<ConstructorParameters<typeof BridgeHub>[0]> = {}) => {
    const f0 = key("bridge");
    const lines: Record<string, unknown>[] = [];
    const hub = new BridgeHub({ indexer: fakeIndexer(toBase58(f0.publicKey)), rooms: { publish: (l) => void lines.push(l) }, proofProgramId: "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q", log, now: () => 2000, ...opts });
    return { hub, lines };
  };

  it("refuses a feed key that is on no creator account, and malformed queries", async () => {
    const { hub } = setup();
    const s = new Sock();
    expect(await hub.open(s, new URLSearchParams({ feedKey: toBase58(key("stranger").publicKey), sessionId: "00".repeat(16) }))).toBeUndefined();
    expect(s.closed?.[0]).toBe(1008);
    const s2 = new Sock();
    expect(await hub.open(s2, new URLSearchParams({ feedKey: "nope" }))).toBeUndefined();
    expect(hub.status()).toMatchObject({ rejected: 2 });
  });

  it("accepts a checked stream, acks and forwards events to the creator's rooms, hands settles to settlers once", async () => {
    const { hub, lines } = setup();
    const s = new Sock();
    const probe = feed("00".repeat(32));
    const on = (await hub.open(s, new URLSearchParams({ feedKey: probe.feedKey, sessionId: probe.sid })))!;
    const hello = s.out[0]!;
    expect(hello).toMatchObject({ type: "hello", serverTimeMs: 2000 });
    const f = feed(hello.nonce as string);
    on(JSON.stringify(f.session));
    on(JSON.stringify(f.event(1, 11, { san: "e4" })));
    on(JSON.stringify(f.event(2, 11, { san: "e5" })));
    await flush();
    expect(s.out.filter((m) => m.type === "ack").map((m) => m.seq)).toEqual([1, 2]);
    expect(lines.filter((l) => l.room === "botball").map((l) => (l.payload as { san: string }).san)).toEqual(["e4", "e5"]);
    expect(lines[0]).toMatchObject({ type: "bridge", kind: "move", seq: 1 });
    expect(hub.live(probe.feedKey)).toEqual({ connected: true, game: "lichess", lastEventAt: 2000 });
    expect(hub.live(toBase58(key("stranger").publicKey))).toEqual({ connected: false });

    // no settler yet: queued, then delivered when one subscribes
    on(JSON.stringify(f.event(3, 1, { subject: f.subject }))); // the call event: always the first leaf
    const { decision, frame } = f.settle(4, [3, 1, 2]);
    on(JSON.stringify(decision));
    on(JSON.stringify(frame));
    on(JSON.stringify(frame)); // the same settle again is not queued twice
    await flush();
    // queued is not settled: the Bridge is not acked until the chain has the verdict
    expect(s.out.filter((m) => m.type === "settle_ack")).toHaveLength(0);
    expect(hub.status()).toMatchObject({ queuedSettles: 1 });
    const got: Record<string, unknown>[] = [];
    hub.addSettler({ send: (m) => void got.push(JSON.parse(m)) });
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: "settle", frame: { subject: frame.subject, outcome: 1 } });
    hub.report({ type: "settled", subject: frame.subject, feedKey: f.feedKey, signature: "5ig" });
    expect(s.out.filter((m) => m.type === "settle_ack")).toEqual([{ type: "settle_ack", subject: frame.subject }]);
    expect(hub.status()).toMatchObject({ queuedSettles: 0 });
    on(JSON.stringify(frame)); // a resend of a settle that is already on chain is acked straight away, not delivered again
    await flush();
    expect(s.out.filter((m) => m.type === "settle_ack")).toHaveLength(2);
    expect(got).toHaveLength(1);
    hub.closed(s);
    expect(hub.live(probe.feedKey)).toMatchObject({ connected: false, game: "lichess" });
  });

  it("closes on a replayed or out-of-order event and on a forged settle", async () => {
    const { hub } = setup();
    const s = new Sock();
    const f0 = feed("00".repeat(32));
    const on = (await hub.open(s, new URLSearchParams({ feedKey: f0.feedKey, sessionId: f0.sid })))!;
    const f = feed(s.out[0]!.nonce as string);
    on(JSON.stringify(f.session));
    const e1 = f.event(1, 11, { a: 1 });
    on(JSON.stringify(e1));
    on(JSON.stringify(e1));
    await flush();
    expect(s.closed).toEqual([1008, "event 1: replayed"]);

    const s2 = new Sock();
    const on2 = (await hub.open(s2, new URLSearchParams({ feedKey: f0.feedKey, sessionId: "11".repeat(16) })))!;
    const g = feed(s2.out[0]!.nonce as string);
    on2(JSON.stringify(g.session));
    g.event(1, 11, {});
    on2(JSON.stringify(g.event(2, 11, {})));
    await flush();
    expect(String(s2.closed?.[1])).toMatch(/gap/);

    const s3 = new Sock();
    const on3 = (await hub.open(s3, new URLSearchParams({ feedKey: f0.feedKey, sessionId: "22".repeat(16) })))!;
    const h = feed(s3.out[0]!.nonce as string);
    on3(JSON.stringify(h.session));
    on3(JSON.stringify(h.event(1, 1, { subject: h.subject })));
    const { decision, frame } = h.settle(2, [1]);
    on3(JSON.stringify(decision));
    on3(JSON.stringify({ ...frame, leaves: [] }));
    await flush();
    expect(String(s3.closed?.[1])).toMatch(/Merkle|root/);
  });

  it("posts settles to the HTTP settle target with its bearer token", async () => {
    const posts: [string, RequestInit][] = [];
    const { hub } = setup({ settleUrl: "http://keeper/settle", settleToken: "tok", fetch: (async (u: string, i: RequestInit) => (posts.push([u, i]), new Response(JSON.stringify({ settled: true, signature: "5ig" })))) as unknown as typeof fetch });
    const s = new Sock();
    const f0 = feed("00".repeat(32));
    const on = (await hub.open(s, new URLSearchParams({ feedKey: f0.feedKey, sessionId: f0.sid })))!;
    const f = feed(s.out[0]!.nonce as string);
    on(JSON.stringify(f.session));
    on(JSON.stringify(f.event(1, 1, { subject: f.subject })));
    const { decision, frame } = f.settle(2, [1]);
    on(JSON.stringify(decision));
    on(JSON.stringify(frame));
    await flush();
    expect(posts).toHaveLength(1);
    expect(posts[0]![0]).toBe("http://keeper/settle");
    expect((posts[0]![1].headers as Record<string, string>).authorization).toBe("Bearer tok");
    // the HTTP settler confirmed in its answer: the settle is finished and the Bridge is acked
    expect(hub.status()).toMatchObject({ queuedSettles: 0 });
    expect(s.out.filter((m) => m.type === "settle_ack")).toHaveLength(1);
  });
});

/* ---------------- calls placed ---------------- */

describe("calls placed", () => {
  it("posts each CallPlaced into the stream's rooms once, in the mode's unit", async () => {
    const lines: Record<string, unknown>[] = [];
    const feedOf = new CallFeed({ indexer: fakeIndexer(), rooms: { publish: (l) => void lines.push(l) }, log });
    const push = JSON.stringify({ topic: "events", data: { signature: "sig", seq: 0, name: "CallPlaced", data: { call: CALL, owner: "Owner11111111111111111111111111111111111111", side: 1, amount: 2_500_000 } } });
    await feedOf.onPush(push);
    await feedOf.onPush(push);
    expect(lines.map((l) => l.room)).toEqual(["botball", STREAM]);
    expect(lines[0]).toMatchObject({ type: "call", side: "YES", amount: 2.5, mode: "play", call: CALL });
  });
});

/* ---------------- server ---------------- */

describe("relay server", () => {
  it("serves health, house fan-out over WebSocket, and refuses settlers without the token", async () => {
    const house = new HouseHub({ feedUrl: "", httpUrl: "", log });
    house.onUpstream(JSON.stringify({ type: "hello", v: 1 }));
    const server = createRelayServer({
      house,
      chat: chat(),
      bridge: setup0(),
      settleToken: "secret",
      corsOrigin: "*",
      maxSocketsPerIp: 4,
      log,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ ok: true });
      const ws = new WebSocket(`ws://127.0.0.1:${port}/house`);
      const msgs: Record<string, unknown>[] = [];
      await new Promise<void>((r) => ws.on("message", (d) => (msgs.push(JSON.parse(String(d))), msgs.length === 1 && r())));
      expect(msgs[0]).toMatchObject({ type: "hello", relay: true });
      house.onUpstream(JSON.stringify({ type: "batch", t: 1, events: [{ type: "phase", channel: "hilo", phase: "open", windowId: 1 }] }));
      await new Promise((r) => setTimeout(r, 50));
      expect(msgs[1]).toMatchObject({ type: "batch", events: [{ channel: "hilo" }] });
      ws.close();

      const st = new WebSocket(`ws://127.0.0.1:${port}/settlers?token=wrong`);
      const code = await new Promise<number>((r) => st.on("close", (c) => r(c)));
      expect(code).toBe(1008);
      const status = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
      expect(status).toMatchObject({ house: { upstream: false }, bridge: { sessions: 0 } });
    } finally {
      server.close();
    }
  });

  it("reads its config from the environment with safe defaults", () => {
    const c = loadConfig({ HOUSE_FEED_URL: "ws://house:8790/feed" } as NodeJS.ProcessEnv);
    expect(c.port).toBe(8795);
    expect(c.houseHttpUrl).toBe("http://house:8790");
    expect(c.moderation).toBe("gateway");
    expect(c.corsOrigin).toBe("");
    expect(c.moderationOnError).toBe("hold");
  });
});

function setup0() {
  return new BridgeHub({ indexer: fakeIndexer(), rooms: { publish: () => {} }, proofProgramId: "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q", log });
}
