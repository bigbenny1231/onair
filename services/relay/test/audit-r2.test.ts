/** Round 2 fixes for the relay: settle poisoning, memory bounds, append-only store (judge-off-a). */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
const PID = "EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ";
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



const CREATOR_B = "CreatorBBB1111111111111111111111111111111111";
/** Two creators with their own feed keys; the call at `callOwner[subject]` belongs to a stream of that creator. */
function mkTwo(opts: Record<string, unknown> = {}, owner: () => string = () => CREATOR) {
  const kA = key("bridge");
  const kB = key("attacker");
  const fkA = toBase58(kA.publicKey);
  const fkB = toBase58(kB.publicKey);
  const indexer: any = {
    creatorByFeedKey: async (k: string) => (k === fkA ? { id: CREATOR, feedKey: k, authority: "A" } : k === fkB ? { id: CREATOR_B, feedKey: k, authority: "B" } : undefined),
    streamsOf: async () => [],
    roomsFor: async () => ({ rooms: [] }),
    bridgeCalls: async () => [],
    call: async (id: string) => ({ id, streamId: "StreamA" }),
    stream: async (id: string) => ({ id, creatorId: owner(), mode: "play" }),
  };
  const hub = new BridgeHub({ indexer, rooms: { publish: () => {} }, proofProgramId: PID, log, now: () => 2000, ...opts });
  return { hub, fkA, fkB };
}
async function connectAs(hub: BridgeHub, label: string, fk: string) {
  const s = new Sock();
  const probe = feed("00".repeat(32), label);
  const on = (await hub.open(s, new URLSearchParams({ feedKey: fk, sessionId: probe.sid })))!;
  const f = feed((s.out[0] as any).nonce, label);
  on(JSON.stringify(f.session));
  on(JSON.stringify(f.event(1, 1, { subject: f.subject })));
  return { s, on, f };
}
const sendSettle = async (c: Awaited<ReturnType<typeof connectAs>>, seq = 2, leaves = [1]) => {
  const { decision, frame } = c.f.settle(seq, leaves);
  c.on(JSON.stringify(decision));
  c.on(JSON.stringify(frame));
  await flush();
  return frame;
};

describe("settle poisoning (judge-off-a, HIGH)", () => {
  it("a creator cannot settle, poison or block another creator's call; the victim's real settle still reaches the settler and chain", async () => {
    const { hub, fkA, fkB } = mkTwo();
    const got: any[] = [];
    hub.addSettler({ send: (m) => void got.push(JSON.parse(m)) });
    // the attacker (creator B, call owned by creator A) signs a call event + settle naming the victim's call
    const att = await connectAs(hub, "attacker", fkB);
    const evil = await sendSettle(att);
    expect(att.s.closed?.[1]).toMatch(/does not belong/);
    expect(got).toHaveLength(0);
    expect(hub.status()).toMatchObject({ queuedSettles: 0 });
    expect(hub.leavesOf(evil.subject)).toBeUndefined();
    // a report for the attacker's key cannot finish anything, and the victim is unaffected
    const vic = await connectAs(hub, "bridge", fkA);
    const real = await sendSettle(vic);
    expect(real.subject).toBe(evil.subject); // same subject, different feed key
    expect(got).toHaveLength(1);
    expect(got[0].feedKey).toBe(fkA);
    hub.report({ type: "rejected", subject: real.subject, feedKey: fkB, reason: "wrong key" });
    expect(vic.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(0);
    expect(hub.status()).toMatchObject({ queuedSettles: 1 });
    hub.report({ type: "settled", subject: real.subject, feedKey: fkA, signature: "S" });
    expect(vic.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(1);
    expect(hub.leavesOf(real.subject)).toMatchObject({ leaves: [1] });
  });

  it("a rejection stored for one feed key never answers another key's settle of the same subject (store keyed by feed key + subject)", async () => {
    // both keys own the call (an indexer that says so), so both settles are stored separately
    const { hub, fkA, fkB } = mkTwo({}, () => "ANY");
    const lookup = (hub as any).o.indexer;
    lookup.creatorByFeedKey = async (k: string) => (k === fkA ? { id: "ANY", feedKey: k, authority: "A" } : { id: "ANY", feedKey: k, authority: "B" });
    const got: any[] = [];
    hub.addSettler({ send: (m) => void got.push(JSON.parse(m)) });
    const b = await connectAs(hub, "attacker", fkB);
    const fb = await sendSettle(b);
    hub.report({ type: "rejected", subject: fb.subject, feedKey: fkB, reason: "not the creator's key" });
    const a = await connectAs(hub, "bridge", fkA);
    await sendSettle(a);
    expect(got.filter((m) => m.feedKey === fkA)).toHaveLength(1); // delivered, not answered from B's rejection
    expect(a.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(0);
    expect(hub.leavesOf(fb.subject)).toBeUndefined(); // rejected and pending entries serve no leaves
  });

  it("holds back (no store, no ack) a settle whose call the indexer does not know yet, and closes so the Bridge resends", async () => {
    const { hub, fkA } = mkTwo();
    (hub as any).o.indexer.call = async () => undefined;
    const c = await connectAs(hub, "bridge", fkA);
    await sendSettle(c);
    expect(c.s.closed?.[0]).toBe(1013);
    expect(hub.status()).toMatchObject({ queuedSettles: 0 });
    expect(c.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(0);
  });
});

describe("relay memory bounds (judge-off-a)", () => {
  it("refuses a duplicate or oversized leaf list", async () => {
    const { hub, fkA } = mkTwo({ maxLeaves: 3 });
    const c = await connectAs(hub, "bridge", fkA);
    const { decision, frame } = c.f.settle(2, [1, 1]);
    c.on(JSON.stringify(decision));
    c.on(JSON.stringify(frame));
    await flush();
    expect(c.s.closed?.[1]).toMatch(/distinct/);
    expect(hub.status()).toMatchObject({ queuedSettles: 0 });
  });

  it("a full per-key queue refuses the newcomer and never finishes or evicts an earlier pending settle", () => {
    const store = new SettleStore(undefined, { maxPendingPerKey: 2, maxPending: 3 });
    const d = (fk: string, n: number) => ({ creator: "C", feedKey: fk, sessionId: "s", at: 1, leafMessages: ["aa"], frame: { subject: `S${n}`, leaves: [1] } as any });
    expect(store.add(d("k1", 1)).fresh).toBe(true);
    expect(store.add(d("k1", 2)).fresh).toBe(true);
    expect(store.add(d("k1", 3)).refused).toBe("feed_key_full");
    expect(store.add(d("k2", 4)).fresh).toBe(true);
    expect(store.add(d("k3", 5)).refused).toBe("queue_full");
    expect(store.get("S1", "k1")?.state).toBe("pending");
    expect(store.get("S2", "k1")?.state).toBe("pending");
    expect(store.pendingTotal).toBe(3);
  });

  it("the hub tells the Bridge when its settle is not queued and acks nothing", async () => {
    const { hub, fkA } = mkTwo({ store: new SettleStore(undefined, { maxPendingPerKey: 0 }) });
    const c = await connectAs(hub, "bridge", fkA);
    await sendSettle(c);
    expect(c.s.out.some((m) => m.type === "error" && /not queued/.test(String(m.message)))).toBe(true);
    expect(c.s.out.filter((m) => m.type === "settle_ack")).toHaveLength(0);
  });

  it("keeps kept event bytes per session bounded and refuses an oversized event message", async () => {
    const { hub, fkA } = mkTwo({ maxSessionBytes: 600, maxEventBytes: 400 });
    const s = new Sock();
    const probe = feed("00".repeat(32));
    const on = (await hub.open(s, new URLSearchParams({ feedKey: fkA, sessionId: probe.sid })))!;
    const f = feed((s.out[0] as any).nonce);
    on(JSON.stringify(f.session));
    for (let i = 1; i <= 20; i++) on(JSON.stringify(f.event(i, 1, { n: i })));
    await flush();
    const kept = [...(hub as any).sessions.values()][0];
    expect(kept.bytes).toBeLessThanOrEqual(600);
    expect(kept.checker.messages.size).toBeLessThan(20);
    expect((hub as any).totalBytes).toBe(kept.bytes);
    on(JSON.stringify(f.event(21, 1, { big: "x".repeat(2000) })));
    await flush();
    expect(String(s.closed?.[1])).toMatch(/too large/);
  });

  it("closes a socket that sends no valid session frame in time", async () => {
    const { hub, fkA } = mkTwo({ authDeadlineMs: 30 });
    const s = new Sock();
    await hub.open(s, new URLSearchParams({ feedKey: fkA, sessionId: "ab".repeat(16) }));
    await new Promise((r) => setTimeout(r, 80));
    expect(String(s.closed?.[1])).toMatch(/in time/);
  });
});

describe("append-only settle store", () => {
  const delivery = (n: number) => ({ creator: "C", feedKey: "K", sessionId: "s", at: 1, leafMessages: ["aabb"], frame: { subject: `Sub${n}`, leaves: [1], evidenceRoot: "00" } as any });
  it("appends one row per change, survives a restart, and compacts", () => {
    const path = join(mkdtempSync(join(tmpdir(), "store-")), "q.log");
    const a = new SettleStore(path);
    for (let i = 0; i < 5; i++) a.add(delivery(i));
    a.finish("Sub1", "K", "settled", { signature: "S" });
    a.finish("Sub2", "K", "rejected", { reason: "no" });
    const rows = readFileSync(path, "utf8").trim().split("\n");
    expect(rows).toHaveLength(7); // 5 adds + 2 fins, nothing rewritten
    const b = new SettleStore(path);
    expect(b.pendingTotal).toBe(3);
    expect(b.get("Sub1", "K")).toMatchObject({ state: "settled", signature: "S" });
    expect(b.get("Sub2", "K")?.delivery.leafMessages).toBeUndefined();
    expect(b.settledFor("Sub1")).toHaveLength(1);
    expect(b.settledFor("Sub2")).toHaveLength(0);
  });
  it("reads a torn last line and the legacy JSON array format", () => {
    const dir = mkdtempSync(join(tmpdir(), "store-"));
    const torn = join(dir, "t.log");
    writeFileSync(torn, `${JSON.stringify({ op: "add", e: { delivery: delivery(1), state: "pending" } })}\n{"op":"add","e":{"deliv`);
    expect(new SettleStore(torn).pendingTotal).toBe(1);
    const legacy = join(dir, "l.json");
    writeFileSync(legacy, JSON.stringify([{ delivery: delivery(7), state: "pending" }]));
    const l = new SettleStore(legacy);
    expect(l.get("Sub7", "K")?.state).toBe("pending");
    expect(readFileSync(legacy, "utf8").startsWith("[")).toBe(false); // converted
  });
});
