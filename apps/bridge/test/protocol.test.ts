import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, canonicalJson, hexToBytes, randomBytes, sha256, toBase58 } from "../src/bytes.ts";
import {
  decodeEventMessage,
  decodeSessionMessage,
  decodeSettleMessage,
  digest,
  ed25519InstructionData,
  evidenceRoot,
  eventMessage,
  FeedChecker,
  merkleRoot,
  programIdBytes,
  PROOF_PROGRAM_ID,
  sessionMessage,
  settleMessage,
  verifySig,
  ZERO32,
  type EventFrame,
  type SessionFrame,
  type SettleFrame,
} from "../src/protocol.ts";
import { testKey } from "./helpers.ts";

const PID = programIdBytes();
const fill = (n: number, len = 32) => new Uint8Array(len).fill(n);

describe("settle message (docs/build/SIGNED_MESSAGES.md section 1)", () => {
  it("matches the Rust layout byte for byte (same inputs as proof.rs settle_message_layout_is_stable)", () => {
    const m = settleMessage({ programId: PID, grade: 2, mode: 1, subject: fill(2), outcome: 1, evidenceRoot: fill(3), drandRound: 0x0102030405060708n });
    expect(m.length).toBe(155);
    expect([...m.slice(123, 155)]).toEqual([...new Uint8Array(32)]);
    expect(new TextDecoder().decode(m.slice(0, 15))).toBe("ONAIR_SETTLE_V1");
    expect(m[15]).toBe(0);
    expect(toBase58(m.slice(16, 48))).toBe(PROOF_PROGRAM_ID);
    expect([m[48], m[49]]).toEqual([2, 1]);
    expect(m.slice(50, 82)).toEqual(fill(2));
    expect(m[82]).toBe(1);
    expect(m.slice(83, 115)).toEqual(fill(3));
    expect([...m.slice(115, 123)]).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    const d = decodeSettleMessage(m);
    expect(d.drandRound).toBe(0x0102030405060708n);
    expect(d.outcome).toBe(1);
  });

  it("refuses grades and outcomes settle_feed refuses", () => {
    const base = { programId: PID, mode: 0, subject: fill(1), evidenceRoot: fill(1), drandRound: 0n };
    expect(() => settleMessage({ ...base, grade: 1, outcome: 1 })).toThrow();
    expect(() => settleMessage({ ...base, grade: 3, outcome: 1 })).toThrow();
    expect(() => settleMessage({ ...base, grade: 0, outcome: 0 as 1 })).toThrow();
    expect(() => settleMessage({ ...base, grade: 0, mode: 2, outcome: 1 })).toThrow();
  });

  it("builds the Ed25519 precompile data onair_proof reads (offsets 16/48/112, indexes 0xFFFF)", () => {
    const k = testKey();
    const msg = settleMessage({ programId: PID, grade: 0, mode: 0, subject: fill(9), outcome: 2, evidenceRoot: fill(4), drandRound: 0n });
    const sig = k.sign(msg);
    const d = ed25519InstructionData(k.publicKey, sig, msg);
    const u16 = (o: number) => d[o]! | (d[o + 1]! << 8);
    expect([d[0], d[1]]).toEqual([1, 0]);
    expect([u16(2), u16(4), u16(6), u16(8), u16(10), u16(12), u16(14)]).toEqual([48, 0xffff, 16, 0xffff, 112, 155, 0xffff]);
    expect(d.slice(16, 48)).toEqual(k.publicKey);
    expect(d.slice(48, 112)).toEqual(sig);
    expect(d.slice(112)).toEqual(msg);
    expect(d.length).toBe(112 + 155);
    expect(ed25519.verify(sig, msg, k.publicKey)).toBe(true);
  });
});

describe("Bridge envelopes", () => {
  it("event and session messages round-trip and reject trailing bytes or non-canonical payloads", () => {
    const sid = randomBytes(16);
    const e = { sessionId: sid, seq: 7n, atMs: 1_795_521_600_123n, game: 0, kind: 11, prevDigest: fill(5), payload: canonicalJson({ b: 1, a: "x" }) };
    const m = eventMessage(e);
    expect(decodeEventMessage(m)).toEqual(e);
    expect(() => decodeEventMessage(new Uint8Array([...m, 0]))).toThrow();
    expect(() => decodeEventMessage(eventMessage({ ...e, payload: '{"b":1,"a":"x"}' }))).toThrow(/canonical/);
    const s = { programId: PID, sessionId: sid, game: 1, startedAtMs: 5n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: fill(8) };
    expect(decodeSessionMessage(sessionMessage(s))).toEqual(s);
  });

  it("canonical JSON sorts keys at every level", () => {
    expect(canonicalJson({ z: [{ b: 2, a: 1 }], a: null })).toBe('{"a":null,"z":[{"a":1,"b":2}]}');
  });

  it("Merkle root follows the house feed rule (leaf 0x00, node 0x01, odd node moves up)", () => {
    const items = [fill(1), fill(2), fill(3)];
    const l = items.map((i) => sha256(new Uint8Array([0, ...i])));
    const n01 = sha256(new Uint8Array([1, ...l[0]!, ...l[1]!]));
    expect(merkleRoot(items)).toEqual(sha256(new Uint8Array([1, ...n01, ...l[2]!])));
    expect(merkleRoot([fill(7)])).toEqual(sha256(new Uint8Array([0, ...fill(7)])));
    expect(() => merkleRoot([])).toThrow();
  });
});

/** Build a valid frame stream by hand. */
function stream(n: number, nonce: Uint8Array) {
  const k = testKey();
  const sid = randomBytes(16);
  const sm = sessionMessage({ programId: PID, sessionId: sid, game: 0, startedAtMs: 1000n, nextSeq: 1n, prevDigest: ZERO32, relayNonce: nonce });
  const session: SessionFrame = { type: "session", feedKey: k.publicKeyBase58, sessionId: bytesToHex(sid), game: "lichess", msg: bytesToHex(sm), sig: bytesToHex(k.sign(sm)), bridgeVersion: "t" };
  const events: EventFrame[] = [];
  const msgs: Uint8Array[] = [];
  let prev: Uint8Array = ZERO32;
  for (let i = 1; i <= n; i++) {
    const m = eventMessage({ sessionId: sid, seq: BigInt(i), atMs: BigInt(1000 + i), game: 0, kind: 11, prevDigest: prev, payload: canonicalJson({ ply: i }) });
    prev = digest(m);
    msgs.push(m);
    events.push({ type: "event", seq: i, msg: bytesToHex(m), sig: bytesToHex(k.sign(m)), event: { kind: "move", atMs: 1000 + i, payload: { ply: i } } });
  }
  return { k, sid, session, events, msgs };
}

describe("FeedChecker (relay side)", () => {
  it("accepts a clean stream and a matching settle", () => {
    const nonce = randomBytes(32);
    const { k, session, events, msgs, sid } = stream(4, nonce);
    const c = new FeedChecker({ feedKey: k.publicKey, relayNonce: nonce });
    c.accept(session, 1e13);
    for (const e of events) c.accept(e, 1e13);
    // a settle decision event that records the settle message
    const root = evidenceRoot(msgs.slice(0, 3));
    const sm = settleMessage({ programId: PID, grade: 0, mode: 0, subject: fill(6), outcome: 1, evidenceRoot: root, drandRound: 0n });
    const dm = eventMessage({ sessionId: sid, seq: 5n, atMs: 2000n, game: 0, kind: 2, prevDigest: digest(msgs[3]!), payload: canonicalJson({ settleMsg: bytesToHex(sm) }) });
    c.accept({ type: "event", seq: 5, msg: bytesToHex(dm), sig: bytesToHex(k.sign(dm)), event: { kind: "settle", atMs: 2000, payload: {} } }, 1e13);
    const sig = k.sign(sm);
    const sf: SettleFrame = { type: "settle", seq: 5, subject: toBase58(fill(6)), mode: 0, outcome: 1, evidenceRoot: bytesToHex(root), leaves: [1, 2, 3], settleMsg: bytesToHex(sm), settleSig: bytesToHex(sig), ed25519Ix: bytesToHex(ed25519InstructionData(k.publicKey, sig, sm)) };
    c.accept(sf, 1e13);
    expect(() => c.accept({ ...sf, leaves: [1, 2] }, 1e13)).toThrow(/root/);
    expect(() => c.accept({ ...sf, settleSig: bytesToHex(k.sign(new Uint8Array(3))) }, 1e13)).toThrow(/signature/);
  });

  it("rejects replays, gaps, forks, wrong keys, stale nonces and backwards time", () => {
    const nonce = randomBytes(32);
    const { k, session, events } = stream(3, nonce);
    const fresh = () => {
      const c = new FeedChecker({ feedKey: k.publicKey, relayNonce: nonce });
      c.accept(session, 1e13);
      return c;
    };
    expect(() => new FeedChecker({ feedKey: k.publicKey, relayNonce: randomBytes(32) }).accept(session, 1e13)).toThrow(/nonce/);
    expect(() => new FeedChecker({ feedKey: randomBytes(32), relayNonce: nonce }).accept(session, 1e13)).toThrow(/signature/);
    let c = fresh();
    c.accept(events[0]!, 1e13);
    expect(() => c.accept(events[0]!, 1e13)).toThrow(/replayed/);
    c = fresh();
    expect(() => c.accept(events[1]!, 1e13)).toThrow(/gap/);
    c = fresh();
    expect(() => c.accept({ ...events[0]!, sig: events[1]!.sig }, 1e13)).toThrow(/signature/);
    expect(() => c.accept(events[0]!, 1000)).not.toThrow(); // within skew of "now"
    c = fresh();
    expect(() => c.accept(events[0]!, 1001 - 40_000)).toThrow(/future/);
    // fork: a different event 2 with the right seq but another chain link
    const { events: other } = stream(2, nonce);
    c = fresh();
    c.accept(events[0]!, 1e13);
    expect(() => c.accept(other[1]!, 1e13)).toThrow();
    expect(verifySig(k.publicKey, hexToBytes(events[0]!.msg), hexToBytes(events[0]!.sig))).toBe(true);
  });
});

describe("settle message cluster tag (P1-14)", () => {
  it("carries the tag at 123..155 and decodes it back", () => {
    const tag = fill(0xab);
    const m = settleMessage({ programId: PID, grade: 0, mode: 0, subject: fill(9), outcome: 2, evidenceRoot: fill(4), drandRound: 0n, clusterTag: tag });
    expect(m.length).toBe(155);
    expect(m.slice(123, 155)).toEqual(tag);
    expect(decodeSettleMessage(m).clusterTag).toEqual(tag);
  });
});
