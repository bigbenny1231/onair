/**
 * Audit (verify-sdk-proof): relay BridgeHub.
 *   OFF-PROOF-BRIDGE-12  500-session cap lets unauthenticated sockets for a registered feed key evict a real session
 */
import { randomBytes as nodeRandom } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bytesToHex, canonicalJson, randomBytes, sha256, toBase58, utf8ToBytes } from "@onair/bridge/src/bytes.ts";
import { keyFromSeed } from "@onair/bridge/src/keystore.ts";
import { digest, ed25519InstructionData, evidenceRoot, eventMessage, programIdBytes, sessionMessage, settleMessage, ZERO32 } from "@onair/bridge/src/protocol.ts";
import { BridgeHub } from "../src/bridge.ts";
import type { IndexerClient } from "../src/indexer.ts";

const key = (label: string) => keyFromSeed(sha256(utf8ToBytes(`onair-relay-test-${label}`)));
const flush = () => new Promise((r) => setTimeout(r, 5));
class Sock {
  out: Record<string, unknown>[] = [];
  closed: [number?, string?] | null = null;
  send = (m: string) => void this.out.push(JSON.parse(m));
  close = (code?: number, reason?: string) => void (this.closed = [code, reason]);
}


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
  return { k, feedKey: toBase58(k.publicKey), sid: bytesToHex(sid), session, event, settle };
}


describe("OFF-PROOF-BRIDGE-12", () => {
  it("a flood of sockets with random sessionIds for a registered feed key does not evict a live session's resume state", async () => {
    const f0 = key("bridge");
    const feedKey = toBase58(f0.publicKey);
    const indexer = { enabled: true, base: "x", creatorByFeedKey: async (k: string) => (k === feedKey ? { id: "C".repeat(43), feedKey: k, authority: "A".repeat(43) } : undefined), streamsOf: async () => [], roomsFor: async () => ({ rooms: [], mode: "play" }) } as unknown as IndexerClient;
    const hub = new BridgeHub({ indexer, rooms: { publish: () => {} }, proofProgramId: "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q", log: () => {}, now: () => 2000 });
    const probe = feed("00".repeat(32));
    const s = new Sock();
    const on = (await hub.open(s, new URLSearchParams({ feedKey: probe.feedKey, sessionId: probe.sid })))!;
    const f = feed((s.out[0] as { nonce: string }).nonce);
    on(JSON.stringify(f.session));
    on(JSON.stringify(f.event(1, 11, { san: "e4" })));
    await flush();
    // the probe/feed share a key; the hub only knows probe.feedKey as a creator
    for (let i = 0; i < 501; i++) {
      const sid = bytesToHex(nodeRandom(16));
      await hub.open(new Sock(), new URLSearchParams({ feedKey: probe.feedKey, sessionId: sid }));
    }
    const again = new Sock();
    await hub.open(again, new URLSearchParams({ feedKey: probe.feedKey, sessionId: probe.sid }));
    expect(again.out[0]).toMatchObject({ type: "hello", resume: { nextSeq: 2 } });
  });
});
