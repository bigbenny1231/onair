/** Red-team fixes in the relay: RT-D-1/2/3/5/13, RT-C-3/8/9/14. Each asserts the SAFE behaviour. */
import { mkdtempSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { bytesToHex, canonicalJson, randomBytes, sha256, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { eventMessage, programIdBytes, sessionMessage, ZERO32 } from "@onair/bridge/src/protocol.ts";
import { BridgeHub } from "../src/bridge.ts";
import { authMessage, ChatHub } from "../src/chat.ts";
const TEST_ORIGIN = "wss://relay.test";
import { clientIp, ipKey, parseTarget } from "../src/net.ts";
import { LoggingModerator } from "../src/moderation.ts";
import { createRelayServer } from "../src/server.ts";
import { SettleStore } from "../src/settle-store.ts";

const PID = "EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ";
const key = (l: string) => keyFromSeed(sha256(utf8ToBytes(`rt-fix-${l}`)));
const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
class Sock {
  out: any[] = [];
  closed: [number?, string?] | null = null;
  send = (m: string) => void this.out.push(JSON.parse(m));
  close = (c?: number, r?: string) => void (this.closed = [c, r]);
}
function sessionFrame(k: ReturnType<typeof key>, nonceHex: string, sid = randomBytes(16)) {
  const sm = sessionMessage({ programId: programIdBytes(), sessionId: sid, game: 0, startedAtMs: 1000n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: Uint8Array.from(Buffer.from(nonceHex, "hex")) });
  return { type: "session", feedKey: toBase58(k.publicKey), sessionId: bytesToHex(sid), game: "lichess", msg: bytesToHex(sm), sig: bytesToHex(k.sign(sm)), bridgeVersion: "t" };
}

describe("RT-D-1 malformed request targets", () => {
  const stubs: any = {
    house: { status: () => ({}), recentVerdicts: () => [], bundle: async () => ({ status: 404, body: "{}" }) },
    chat: { socketCount: 0, presence: () => ({}) },
    bridge: { status: () => ({}), live: () => ({}), leavesOf: () => undefined },
    settleToken: "x", corsOrigin: "", maxSocketsPerIp: 5, log: () => {},
  };
  const raw = (port: number, line: string) =>
    new Promise<string>((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      let got = "";
      s.on("data", (d) => (got += d));
      s.on("error", () => resolve(got));
      s.on("close", () => resolve(got));
      s.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`);
      setTimeout(() => { s.destroy(); resolve(got); }, 400);
    });
  it("parseTarget never throws and keeps a path", () => {
    for (const t of ["///", "//[", "//%", "//:80", "//host:99999", "", undefined, "/health?x=%zz"]) expect(() => parseTarget(t as string)).not.toThrow();
    expect(parseTarget("///")?.pathname).toBe("///");
    expect(parseTarget("/health")?.pathname).toBe("/health");
  });
  it("the real server answers hostile targets (HTTP and upgrade) and keeps serving", async () => {
    const server = createRelayServer(stubs);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      for (const t of ["///", "//[", "//%", "//:80", "//host:99999"]) {
        expect(await raw(port, `GET ${t} HTTP/1.1`)).toMatch(/^HTTP\/1\.1 (400|404)/);
        expect(await raw(port, `GET ${t} HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13`)).toMatch(/^HTTP\/1\.1 (400|403)/);
      }
      expect(await raw(port, "GET /health HTTP/1.1")).toMatch(/200/);
    } finally {
      server.close();
    }
  });
});

describe("RT-D-13 / RT-C-14 client address", () => {
  const req = (peer: string, xff?: string) => ({ socket: { remoteAddress: peer }, headers: xff ? { "x-forwarded-for": xff } : {} }) as any;
  it("takes the LAST element from a private peer, the socket address from anyone else", () => {
    expect(clientIp(req("172.18.0.5", "6.6.6.6, 203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(req("172.18.0.5", "203.0.113.9"))).toBe("203.0.113.9");
    expect(clientIp(req("198.51.100.7", "6.6.6.6"))).toBe("198.51.100.7");
  });
  it("buckets IPv6 by /64", () => {
    expect(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(ipKey("2001:db8:1:2::1"));
    expect(ipKey("2001:db8:1:3::1")).not.toBe(ipKey("2001:db8:1:2::1"));
    expect(ipKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(clientIp(req("172.18.0.5", "2001:db8:1:2:1:2:3:4"))).toBe(clientIp(req("172.18.0.5", "2001:db8:1:2:ffff::9")));
  });
});

describe("RT-D-2 one feed key cannot pin the Bridge session table", () => {
  it("a key holding many live sessions replaces its own oldest; an honest creator still gets in", async () => {
    const attacker = key("attacker"), honest = key("honest");
    const aKey = toBase58(attacker.publicKey), hKey = toBase58(honest.publicKey);
    const indexer: any = {
      creatorByFeedKey: async (k: string) => (k === aKey ? { id: "CreatorA", feedKey: k, authority: "A" } : k === hKey ? { id: "CreatorH", feedKey: k, authority: "H" } : undefined),
      streamsOf: async () => [], roomsFor: async () => ({ rooms: [] }), bridgeCalls: async () => [],
    };
    const hub = new BridgeHub({ indexer, rooms: { publish() {} }, proofProgramId: PID, log: () => {}, now: () => 2000, maxSessions: 20 });
    const socks: Sock[] = [];
    for (let i = 0; i < 40; i++) {
      const s = new Sock();
      const on = (await hub.open(s, new URLSearchParams({ feedKey: aKey, sessionId: bytesToHex(randomBytes(16)) })))!;
      on(JSON.stringify(sessionFrame(attacker, s.out[0].nonce)));
      socks.push(s);
      await flush(2);
    }
    await flush(100);
    expect((hub.status() as any).sessions).toBeLessThanOrEqual(8);
    expect(socks.filter((s) => s.closed === null).length).toBeLessThanOrEqual(8);
    const hs = new Sock();
    const on = (await hub.open(hs, new URLSearchParams({ feedKey: hKey, sessionId: bytesToHex(randomBytes(16)) })))!;
    on(JSON.stringify(sessionFrame(honest, hs.out[0].nonce)));
    await flush(50);
    expect(hs.closed).toBeNull();
  }, 30_000);
});

describe("RT-D-3 settle store byte caps", () => {
  const big = (k: string, i: number, parts = 127) => ({ creator: "C", feedKey: k, sessionId: "s", at: 1, leafMessages: Array.from({ length: parts }, () => "ab".repeat(8192)), frame: { subject: `S${k}-${i}`, mode: 0, outcome: 1, evidenceRoot: "00".repeat(32), leaves: Array.from({ length: parts }, (_, j) => j), settleMsg: "", settleSig: "", ed25519Ix: "", type: "settle", seq: 1 } as any });
  it("bounds the bytes of unfinished settles per key and in total", () => {
    const store = new SettleStore(undefined, { maxPendingBytes: 20 * 1024 * 1024 });
    const refused: string[] = [];
    for (let k = 0; k < 4; k++) for (let i = 0; i < 50; i++) { const r = store.add(big(`F${k}`, i)); if (r.refused) refused.push(r.refused); }
    // per key 8 MB => 3 entries of ~2 MB (not 50); the total cap 20 MB stops the rest
    expect(store.pendingTotal).toBeLessThanOrEqual(10);
    expect(refused).toContain("bytes_full");
  });
  it("reloads a big log without reading it as one string, and drops what no longer fits", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-fix-"));
    const path = join(dir, "q.log");
    const lines: string[] = [];
    for (let k = 0; k < 6; k++) for (let i = 0; i < 6; i++) lines.push(JSON.stringify({ op: "add", e: { delivery: big(`F${k}`, i), state: "pending" } }));
    writeFileSync(path, `${lines.join("\n")}\n`);
    expect(statSync(path).size).toBeGreaterThan(60 * 1024 * 1024);
    const store = new SettleStore(path, { maxPendingBytes: 64 * 1024 * 1024 });
    expect(store.pendingTotal).toBeGreaterThan(0);
    expect(store.pendingTotal).toBeLessThan(36);
    expect(store.pendingTotal * 2 * 1024 * 1024).toBeLessThan(70 * 1024 * 1024);
  }, 60_000);
});

describe("RT-C-9 fair share of the settle queue", () => {
  it("100 keys x 50 cannot fill the queue: a victim's settle still gets in", () => {
    const store = new SettleStore(undefined, { maxPending: 5000, maxPendingPerKey: 50 });
    const add = (k: string, i: number) => store.add({ creator: k, feedKey: k, sessionId: "s", at: 1, frame: { subject: `${k}-${i}`, mode: 0, outcome: 1, evidenceRoot: "00".repeat(32), leaves: [1], settleMsg: "", settleSig: "", ed25519Ix: "", type: "settle", seq: 1 } as any });
    for (let k = 0; k < 100; k++) for (let i = 0; i < 50; i++) add(`ATK${k}`, i);
    expect(store.pendingTotal).toBeLessThan(5000);
    const victim = add("VICTIM", 0);
    expect(victim.refused).toBeUndefined();
    expect(victim.fresh).toBe(true);
  });
});

describe("RT-C-9 (R2): fair share of the settle queue BYTES", () => {
  it("8 sybil keys with large parked settles cannot fill the byte budget: a small victim still gets in", () => {
    const store = new SettleStore(undefined, { maxPending: 5000, maxPendingPerKey: 50, maxPendingBytes: 64 * 1024 * 1024, maxPendingBytesPerKey: 8 * 1024 * 1024 });
    const big = "ab".repeat(250 * 1024); // ~500 KB per settle
    const add = (k: string, i: number, leaf = big) => store.add({ creator: k, feedKey: k, sessionId: "s", at: 1, leafMessages: [leaf], frame: { subject: `${k}-${i}`, mode: 0, outcome: 1, evidenceRoot: "00".repeat(32), leaves: [1], settleMsg: "", settleSig: "", ed25519Ix: "", type: "settle", seq: 1 } as any });
    for (let k = 0; k < 8; k++) for (let i = 0; i < 16; i++) add(`ATK${k}`, i);
    // Without a byte fair share, 8 keys x 8 MB would hold the whole 64 MB; now each key stops at its share once the store is 80% full.
    expect(store.pendingBytesTotal).toBeLessThan(60 * 1024 * 1024);
    const victim = add("VICTIM", 0, "cd".repeat(1000));
    expect(victim.refused).toBeUndefined();
    expect(victim.fresh).toBe(true);
    // a key that already holds its share is refused once the store is past the soft fraction
    expect(add("ATK0", 99).refused).toBe("bytes_full");
  });
});

describe("RT-C-3 call_rejected is bounded", () => {
  it("ignores refusals of calls the relay never sent and bounds the rest", async () => {
    const k = key("rejecter");
    const fk = toBase58(k.publicKey);
    const published: any[] = [];
    const subjects = Array.from({ length: 700 }, (_, i) => toBase58(sha256(utf8ToBytes(`call${i}`))));
    const indexer: any = {
      creatorByFeedKey: async (key: string) => (key === fk ? { id: "CreatorX", feedKey: key, authority: "A" } : undefined),
      streamsOf: async () => [{ id: "S" }], roomsFor: async () => ({ rooms: ["room"] }),
      bridgeCalls: async () => subjects.map((s) => ({ subject: s, streamId: "S", mode: 0, questionHash: "", template: "t", watchAt: 1, watchEndsAt: 2 })),
    };
    const hub = new BridgeHub({ indexer, rooms: { publish: (l) => void published.push(l) }, proofProgramId: PID, log: () => {}, now: () => 2000, frameRatePerSec: 1e9, frameBurst: 1e9 });
    const sock = new Sock();
    const sid = randomBytes(16);
    const on = (await hub.open(sock, new URLSearchParams({ feedKey: fk, sessionId: bytesToHex(sid) })))!;
    on(JSON.stringify(sessionFrame(k, sock.out[0].nonce, sid)));
    const m1 = eventMessage({ sessionId: sid, seq: 1n, atMs: 1001n, game: 0, kind: 1, prevDigest: ZERO32, payload: canonicalJson({ x: 1 }) });
    on(JSON.stringify({ type: "event", seq: 1, msg: bytesToHex(m1), sig: bytesToHex(k.sign(m1)), event: { kind: "status", atMs: 1001, payload: { x: 1 } } }));
    await flush(100);
    expect(sock.closed).toBeNull();
    await hub.pushCalls();
    const sess = (hub as any).sessions.get(`${fk}:${bytesToHex(sid)}`);
    const before = published.length;
    // attacker strings: never sent by the relay -> ignored, not kept, not published
    for (let i = 0; i < 200; i++) on(JSON.stringify({ type: "call_rejected", subject: `${i}${"A".repeat(150_000)}`, reason: "x" }));
    await flush(200);
    expect(sess.callsRefused.size).toBe(0);
    expect(published.length).toBe(before);
    // real refusals are kept but capped
    for (const s of subjects) on(JSON.stringify({ type: "call_rejected", subject: s, reason: "bad template" }));
    await flush(300);
    expect(sess.callsRefused.size).toBeLessThanOrEqual(512);
    expect(sess.callsRefused.size).toBeGreaterThan(0);
  }, 30_000);
});

describe("RT-D-5 chat flood", () => {
  it("per-socket frame and join limits, and cached badge lookups", async () => {
    let badgeCalls = 0;
    const indexer: any = {
      enabled: true,
      streamFor: async () => undefined,
      badges: async () => { badgeCalls++; return { wallet: "w", holder: false, coins: [], resolver: false, creator: false }; },
    };
    const hub = new ChatHub({ origin: TEST_ORIGIN, moderator: new LoggingModerator(() => {}), indexer, burst: 5, refillMs: 2000, maxLen: 280, log: () => {} });
    const out: any[] = [];
    const on = hub.open({ ip: "9.9.9.9", send: (m) => void out.push(JSON.parse(m)) });
    const k = key("chat");
    const wallet = toBase58(k.publicKey);
    await on(JSON.stringify({ type: "auth", wallet, sig: bytesToHex(k.sign(utf8ToBytes(authMessage(wallet, out[0].nonce, TEST_ORIGIN)))) }));
    for (let i = 0; i < 2000; i++) {
      const room = toBase58(sha256(utf8ToBytes(`room${i}`)));
      await on(JSON.stringify({ type: "join", room }));
      await on(JSON.stringify({ type: "leave", room }));
    }
    expect(badgeCalls).toBeLessThanOrEqual(12);
    expect(out.filter((m) => m.type === "error" && m.code === "rate").length).toBeGreaterThan(1900);
  });
});

describe("RT-C-8 a copied feed key does not lock the owner out", () => {
  it("accepts the owner's settle for the call whose stream belongs to the owner's creator", async () => {
    const k = key("owner");
    const fk = toBase58(k.publicKey);
    const indexer: any = {
      creatorsByFeedKey: async () => [{ id: "Attacker", feedKey: fk, authority: "X" }, { id: "Owner", feedKey: fk, authority: "A" }],
      creatorByFeedKey: async () => undefined,
      streamsOf: async (id: string) => [{ id: `Stream-${id}` }], roomsFor: async () => ({ rooms: [] }), bridgeCalls: async () => [],
      call: async (id: string) => ({ id, streamId: id === "OwnCall" ? "StreamOwner" : "StreamAttacker" }),
      stream: async (id: string) => ({ id, creatorId: id === "StreamOwner" ? "Owner" : id === "StreamAttacker" ? "Attacker" : "Stranger", mode: "play" }),
    };
    const hub = new BridgeHub({ indexer, rooms: { publish() {} }, proofProgramId: PID, log: () => {}, now: () => 2000 });
    const sock = new Sock();
    const on = await hub.open(sock, new URLSearchParams({ feedKey: fk, sessionId: bytesToHex(randomBytes(16)) }));
    expect(on).toBeTypeOf("function");
    expect(sock.closed).toBeNull();
    // ownership is per call: a call on neither creator's stream is "other"; both duplicates' streams are "own"
    const owner = (hub as any).subjectOwner.bind(hub);
    const s = { creators: [{ id: "Attacker" }, { id: "Owner" }] };
    expect(await owner(s, "OwnCall")).toEqual({ owner: "own", creator: "Owner" });
    expect(await owner(s, "TheirCall")).toEqual({ owner: "own", creator: "Attacker" });
    expect((await owner({ creators: [{ id: "Someone" }] }, "OwnCall")).owner).toBe("other");
  });
});
