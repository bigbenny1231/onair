/** Final off-chain round, relay side: the creator's signed scoreboard is recorded per call for the Grade F cross-check feed. */
import { describe, expect, it } from "vitest";
import { bytesToHex, canonicalJson, randomBytes, sha256, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { digest, ed25519InstructionData, evidenceRoot, eventMessage, programIdBytes, sessionMessage, settleMessage, ZERO32 } from "@onair/bridge/src/protocol.ts";
import { BridgeHub } from "../src/bridge.ts";
import { isScoreEvent, rememberScore, scoreForSettle } from "../src/feed-value.ts";

const PID = "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q";
const CREATOR = "Creator111111111111111111111111111111111111";
const key = keyFromSeed(sha256(utf8ToBytes("onair-relay-fin-off")));
const flush = () => new Promise((r) => setTimeout(r, 10));
class Sock {
  out: Record<string, unknown>[] = [];
  closed: [number?, string?] | null = null;
  ip = "1.1.1.1";
  send = (m: string) => void this.out.push(JSON.parse(m));
  close = (code?: number, reason?: string) => void (this.closed = [code, reason]);
}

/** A Bridge for `game` (0 lichess, 1 rocket-league, 2 cs2): signs a session, events and a settle with `key`. */
function bridge(nonceHex: string, game: number) {
  const sid = randomBytes(16);
  const nonce = Uint8Array.from(Buffer.from(nonceHex, "hex"));
  const sm = sessionMessage({ programId: programIdBytes(), sessionId: sid, game, startedAtMs: 1000n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: nonce });
  const names = ["lichess", "rocket-league", "cs2"];
  const session = { type: "session", feedKey: toBase58(key.publicKey), sessionId: bytesToHex(sid), game: names[game], msg: bytesToHex(sm), sig: bytesToHex(key.sign(sm)), bridgeVersion: "test" };
  const msgs: Uint8Array[] = [];
  let prev: Uint8Array = ZERO32;
  const event = (seq: number, kind: number, payload: unknown) => {
    const m = eventMessage({ sessionId: sid, seq: BigInt(seq), atMs: BigInt(1000 + seq), game, kind, prevDigest: prev, payload: canonicalJson(payload) });
    prev = digest(m) as Uint8Array<ArrayBuffer>;
    msgs[seq] = m;
    return { type: "event", seq, msg: bytesToHex(m), sig: bytesToHex(key.sign(m)), event: { kind: "x", atMs: 1000 + seq, payload } };
  };
  const subject = sha256(utf8ToBytes("subject")).slice(0, 32);
  const settle = (seq: number, leaves: number[]) => {
    const root = evidenceRoot(leaves.map((q) => msgs[q]!));
    const stm = settleMessage({ programId: programIdBytes(), grade: 0, mode: 0, subject, outcome: 1, evidenceRoot: root, drandRound: 0n });
    const sig = key.sign(stm);
    return {
      decision: event(seq, 2, { settleMsg: bytesToHex(stm) }),
      frame: { type: "settle", seq, subject: toBase58(subject), mode: 0, outcome: 1, evidenceRoot: bytesToHex(root), leaves, settleMsg: bytesToHex(stm), settleSig: bytesToHex(sig), ed25519Ix: bytesToHex(ed25519InstructionData(key.publicKey, sig, stm)) },
    };
  };
  return { session, event, settle, subject: toBase58(subject), msgs };
}

function setup(putFeedValue: (s: string, m: string, g: string) => Promise<boolean>) {
  const feedKey = toBase58(key.publicKey);
  const indexer: any = {
    creatorByFeedKey: async (k: string) => (k === feedKey ? { id: CREATOR, feedKey: k, authority: "A" } : undefined),
    streamsOf: async () => [{ id: "Stream1" }],
    roomsFor: async () => ({ rooms: ["r"] }),
    bridgeCalls: async () => [],
    call: async (id: string) => ({ id, streamId: "Stream1" }),
    stream: async (id: string) => ({ id, creatorId: CREATOR, mode: "play" }),
    putFeedValue,
  };
  const hub = new BridgeHub({ indexer, rooms: { publish: () => {} }, proofProgramId: PID, log: () => {}, now: () => 2000 });
  return { hub, feedKey };
}
async function connect(hub: BridgeHub, feedKey: string, game: number) {
  const s = new Sock();
  const probe = bridge("00".repeat(32), game);
  const on = (await hub.open(s, new URLSearchParams({ feedKey, sessionId: probe.session.sessionId })))!;
  const b = bridge((s.out[0] as any).nonce, game);
  on(JSON.stringify(b.session));
  return { s, on, b };
}

describe("Grade F cross-check feed: the relay records the creator's signed scoreboard", () => {
  it("posts the latest score event BEFORE the settle (not one that arrives after it), with the Bridge's signature", async () => {
    const posted: { subject: string; message: string; signature: string }[] = [];
    const { hub, feedKey } = setup(async (subject, message, signature) => (posted.push({ subject, message, signature }), true));
    const { on, b } = await connect(hub, feedKey, 2);
    on(JSON.stringify(b.event(1, 1, { subject: b.subject })));
    const r1 = b.event(2, 31, { round: 1, winTeam: "CT", side: "ct", ct: 1, t: 0 });
    const r2 = b.event(3, 31, { round: 2, winTeam: "T", side: "t", ct: 1, t: 1 });
    on(JSON.stringify(r1));
    on(JSON.stringify(r2));
    const { decision, frame } = b.settle(4, [1, 2, 3]);
    on(JSON.stringify(decision));
    on(JSON.stringify(b.event(5, 31, { round: 3, winTeam: "CT", side: "ct", ct: 2, t: 1 }))); // after the decision: never used
    on(JSON.stringify(frame));
    await flush();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual({ subject: b.subject, message: r2.msg, signature: r2.sig });
    expect(hub.queue[0]!.feed).toEqual({ message: r2.msg, signature: r2.sig });
  });

  it("a Lichess call has no scoreboard: nothing is posted", async () => {
    const posted: unknown[] = [];
    const { hub, feedKey } = setup(async (...a) => (posted.push(a), true));
    const { on, b } = await connect(hub, feedKey, 0);
    on(JSON.stringify(b.event(1, 1, { subject: b.subject })));
    on(JSON.stringify(b.event(2, 14, { gameId: "g", status: "mate", winner: "white" })));
    const { decision, frame } = b.settle(3, [1, 2]);
    on(JSON.stringify(decision));
    on(JSON.stringify(frame));
    await flush();
    expect(posted).toHaveLength(0);
    expect(hub.queue[0]!.feed).toBeUndefined();
  });

  it("an indexer that is down does not fail the settle; the value is posted again when the chain result arrives", async () => {
    let up = false;
    const posted: string[] = [];
    const { hub, feedKey } = setup(async (_s, m) => (up ? (posted.push(m), true) : false));
    const { s, on, b } = await connect(hub, feedKey, 1);
    on(JSON.stringify(b.event(1, 1, { subject: b.subject })));
    const end = b.event(2, 24, { matchGuid: "g", winnerTeam: 0, team: 0, side: "streamer", score: [3, 1], abandoned: false });
    on(JSON.stringify(end));
    const { decision, frame } = b.settle(3, [1, 2]);
    on(JSON.stringify(decision));
    on(JSON.stringify(frame));
    await flush();
    expect(hub.queue).toHaveLength(1);
    expect(posted).toHaveLength(0);
    up = true;
    hub.report({ type: "settled", subject: b.subject, feedKey, signature: "S" });
    await flush();
    expect(posted).toEqual([end.msg]);
    expect(s.out.filter((m) => m.type === "settle_ack")).toHaveLength(1);
    // already published: a second report does not post again
    hub.report({ type: "settled", subject: b.subject, feedKey, signature: "S" });
    await flush();
    expect(posted).toHaveLength(1);
  });

  it("selection helpers: only scoreboard events count, the list is bounded, the settle takes the highest seq below it", () => {
    const b = bridge("11".repeat(32), 1);
    const goal = b.event(1, 20, { team: 0 });
    const end = b.event(2, 24, { score: [2, 0], abandoned: false });
    const bad = b.event(3, 24, { score: [-1, 0] });
    expect(isScoreEvent(b.msgs[1]!)).toBe(false);
    expect(isScoreEvent(b.msgs[2]!)).toBe(true);
    expect(isScoreEvent(b.msgs[3]!)).toBe(false);
    void goal; void end; void bad;
    const list: any[] = [];
    for (let i = 1; i <= 12; i++) rememberScore(list, { seq: i * 2, msg: "m", sig: "s" });
    expect(list).toHaveLength(8);
    expect(scoreForSettle(list, 15)?.seq).toBe(14);
    expect(scoreForSettle(list, 10)).toBeUndefined();
    // fin-off2: only an event AFTER the call's own event counts (the previous match's final is below it)
    expect(scoreForSettle(list, 15, 14)).toBeUndefined();
    expect(scoreForSettle(list, 15, 13)?.seq).toBe(14);
    expect(scoreForSettle(list, 25, 20)?.seq).toBe(24);
  });
});
