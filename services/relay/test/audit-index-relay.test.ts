/**
 * Audit (verify-ir): reproductions for OFF-INDEX-RELAY findings in the relay and deploy files.
 * Each test asserts the CORRECT behaviour: it FAILS on b877d9a and passes once fixed.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bytesToHex, canonicalJson, randomBytes, sha256, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { eventMessage, programIdBytes, sessionMessage, ZERO32 } from "@onair/bridge/src/protocol.ts";
import { BridgeHub } from "../src/bridge.ts";
import { authMessage, ChatHub } from "../src/chat.ts";
const TEST_ORIGIN = "wss://relay.test";
import { loadConfig } from "../src/config.ts";
import { IndexerClient } from "../src/indexer.ts";
import { LoggingModerator } from "../src/moderation.ts";

const REPO = resolve(__dirname, "../../..");
const log = () => {};
const key = (label: string) => keyFromSeed(sha256(utf8ToBytes(`audit-ir-${label}`)));
const flush = () => new Promise((r) => setTimeout(r, 5));
class Sock {
  out: Record<string, unknown>[] = [];
  closed: [number?, string?] | null = null;
  ip = "9.9.9.9";
  send = (m: string) => void this.out.push(JSON.parse(m));
  close = (code?: number, reason?: string) => void (this.closed = [code, reason]);
}
const PID = "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q";

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    if (f === "node_modules" || f === "target" || f === ".git" || f === "dist") continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js|sh|yml|yaml|json)$/.test(f)) out.push(p);
  }
  return out;
}

describe("OFF-INDEX-RELAY-1: nothing submits Bridge (Grade F) settles", () => {
  it("some shipped service consumes the relay's /settlers feed or exposes the RELAY_SETTLE_URL endpoint", () => {
    const hits: string[] = [];
    for (const root of ["services", "apps", "scripts", "deploy"]) {
      for (const f of walk(join(REPO, root))) {
        const rel = f.slice(REPO.length + 1);
        if (rel.startsWith("services/relay/") || /\.test\.|\/test\//.test(rel) || rel.endsWith(".md") || rel.endsWith(".example")) continue;
        const t = readFileSync(f, "utf8");
        // a consumer: connects to the relay's /settlers socket, or serves the POST target that RELAY_SETTLE_URL points at
        if (/\/settlers\b/.test(t) && /WebSocket|ws:|wss:/.test(t) && !/RELAY_SETTLE_TOKEN/.test(rel)) hits.push(rel);
        if (/settle_feed|settleFeed/.test(t) && /settlers|relay/i.test(t) && /ed25519Ix/.test(t) && rel.startsWith("services/") && !rel.includes("/chain/")) hits.push(rel);
      }
    }
    expect(hits, "files that receive relay settles and submit settle_feed").not.toEqual([]); // currently []
  });

  it("the relay does not ack a settle that nobody received and that only sits in its in-memory queue", async () => {
    const f0 = key("bridge");
    const hub = new BridgeHub({
      indexer: { creatorByFeedKey: async (k: string) => ({ id: "Cr", feedKey: k, authority: "A" }), streamsOf: async () => [], roomsFor: async () => ({ rooms: [] }) } as any,
      rooms: { publish: () => {} }, proofProgramId: PID, log, now: () => 2000,
    });
    const s = new Sock();
    const sid = randomBytes(16);
    const on = (await hub.open(s, new URLSearchParams({ feedKey: toBase58(f0.publicKey), sessionId: bytesToHex(sid) })))!;
    const nonce = Uint8Array.from(Buffer.from(s.out[0]!.nonce as string, "hex"));
    const sm = sessionMessage({ programId: programIdBytes(), sessionId: sid, game: 0, startedAtMs: 1000n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: nonce });
    on(JSON.stringify({ type: "session", feedKey: toBase58(f0.publicKey), sessionId: bytesToHex(sid), game: "lichess", msg: bytesToHex(sm), sig: bytesToHex(f0.sign(sm)), bridgeVersion: "t" }));
    const m1 = eventMessage({ sessionId: sid, seq: 1n, atMs: 1001n, game: 0, kind: 11, prevDigest: ZERO32, payload: canonicalJson({ san: "e4" }) });
    on(JSON.stringify({ type: "event", seq: 1, msg: bytesToHex(m1), sig: bytesToHex(f0.sign(m1)), event: { kind: "move", atMs: 1001, payload: { san: "e4" } } }));
    await flush();
    // the unit under test is deliver(): with no settler and no URL it must not report success to the Bridge
    const delivered: unknown[] = [];
    await (hub as any).deliver({ creator: "Cr", feedKey: "k", sessionId: "s", frame: { subject: "X" }, at: 1 });
    expect(hub.status()).toMatchObject({ settlers: 0 });
    // fix: deliver() returns/throws "undelivered" so onFrame withholds settle_ack; here: the queue must be durable or the ack withheld
    expect((hub as any).queue.length === 0 || typeof (hub as any).persist === "function", "settle kept only in an in-memory array").toBe(true);
    void delivered;
  });
});

describe("OFF-INDEX-RELAY-2: chat rate limit is per fresh wallet", () => {
  it("one socket cannot get unlimited lines by signing in with new throwaway keypairs", async () => {
    const hub = new ChatHub({ origin: TEST_ORIGIN, moderator: new LoggingModerator(log), indexer: { enabled: false } as any, burst: 2, refillMs: 60_000, maxLen: 50, log, now: () => 1000 });
    const s = new Sock();
    const on = hub.open(s);
    await on(JSON.stringify({ type: "join", room: "botball" }));
    let accepted = 0;
    for (let i = 0; i < 30; i++) {
      const k = key(`spam${i}`);
      const wallet = toBase58(k.publicKey);
      const nonce = [...s.out].reverse().find((m) => m.nonce)!.nonce as string;
      await on(JSON.stringify({ type: "auth", wallet, sig: bytesToHex(k.sign(utf8ToBytes(authMessage(wallet, nonce, TEST_ORIGIN)))) }));
      for (let j = 0; j < 3; j++) await on(JSON.stringify({ type: "msg", room: "botball", text: `spam ${i} ${j}` }));
    }
    accepted = s.out.filter((m) => m.type === "msg").length;
    expect(accepted).toBeLessThanOrEqual(4); // per-socket cap; currently burst(2) x 30 wallets = 60
  });
});

describe("OFF-INDEX-RELAY-7: duplicate feed keys", () => {
  it("creatorByFeedKey refuses an ambiguous key instead of picking the first row", async () => {
    const rows = [{ id: "Attacker", feedKey: "K", authority: "a" }, { id: "Victim", feedKey: "K", authority: "v" }];
    const idx = new IndexerClient("http://indexer", "", (async () => new Response(JSON.stringify(rows))) as unknown as typeof fetch);
    expect(await idx.creatorByFeedKey("K")).toBeUndefined(); // currently returns the first row (Attacker)
  });
});

describe("OFF-INDEX-RELAY-8: Bridge sessions", () => {
  it("opening 600 junk sessions for a known feed key does not evict a live session", async () => {
    const f0 = key("victim");
    const feedKey = toBase58(f0.publicKey);
    const hub = new BridgeHub({
      indexer: { creatorByFeedKey: async (k: string) => ({ id: "Cr", feedKey: k, authority: "A" }), streamsOf: async () => [], roomsFor: async () => ({ rooms: [] }) } as any,
      rooms: { publish: () => {} }, proofProgramId: PID, log, now: () => 2000,
    });
    const victimSid = "aa".repeat(16);
    const v = new Sock();
    const onV = (await hub.open(v, new URLSearchParams({ feedKey, sessionId: victimSid })))!;
    // (changed from the verifier's version: a session now exists only after a valid session frame, so the victim sends one)
    const vSid = Uint8Array.from(Buffer.from(victimSid, "hex"));
    const vNonce = Uint8Array.from(Buffer.from(v.out[0]!.nonce as string, "hex"));
    const vsm = sessionMessage({ programId: programIdBytes(), sessionId: vSid, game: 0, startedAtMs: 1000n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: vNonce });
    onV(JSON.stringify({ type: "session", feedKey, sessionId: victimSid, game: "lichess", msg: bytesToHex(vsm), sig: bytesToHex(f0.sign(vsm)), bridgeVersion: "t" }));
    await flush();
    for (let i = 0; i < 600; i++) await hub.open(new Sock(), new URLSearchParams({ feedKey, sessionId: i.toString(16).padStart(32, "0") }));
    expect((hub as any).sessions.has(`${feedKey}:${victimSid}`)).toBe(true); // currently evicted by the FIFO cap
  });

  it("does not create a session (nor re-query the indexer's full creator list) before a valid session frame", async () => {
    const f0 = key("victim2");
    const hub = new BridgeHub({
      indexer: { creatorByFeedKey: async (k: string) => ({ id: "Cr", feedKey: k, authority: "A" }), streamsOf: async () => [], roomsFor: async () => ({ rooms: [] }) } as any,
      rooms: { publish: () => {} }, proofProgramId: PID, log, now: () => 2000,
    });
    await hub.open(new Sock(), new URLSearchParams({ feedKey: toBase58(f0.publicKey), sessionId: "bb".repeat(16) }));
    expect((hub as any).sessions.size).toBe(0); // currently 1 before any frame is verified
  });
});

describe("OFF-INDEX-RELAY-9 / 10: deploy defaults", () => {
  const compose = readFileSync(join(REPO, "deploy/docker-compose.yml"), "utf8");
  it("no service mounts the whole shared ./keys directory", () => {
    expect(compose.match(/- \.\/keys:\/keys:ro/g) ?? []).toEqual([]); // currently 4 services
  });
  it("relay config rejects the permissive defaults in production (moderation off, CORS *)", () => {
    const cfg = loadConfig({} as any);
    expect(cfg.moderation).toBe("gateway");
    expect(cfg.corsOrigin).not.toBe("*");
  });
});
