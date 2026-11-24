/**
 * Audit (verify-sdk-proof). Assert the correct behaviour; fail on the audited code.
 *   OFF-PROOF-BRIDGE-3  one on-chain subject, three string spellings: the duplicate guard must be on the 32 bytes
 *   OFF-PROOF-BRIDGE-2  a relay-supplied call must not reach back into the past, and the relay clock must be bounded
 */
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.ts";
import { bytesToHex, pubkeyBytes, randomBytes } from "../src/bytes.ts";
import { MemoryLog } from "../src/log.ts";
import { LichessMapper } from "../src/sources/lichess.ts";
import { Outbox, RelayClient } from "../src/transport.ts";
import { digest, eventMessage, FeedChecker, KINDS, sessionMessage, type BridgeFrame, type SettleFrame } from "../src/protocol.ts";
import { canonicalJson } from "../src/bytes.ts";
import { Clock, FakeRelay, FakeSource, fixtureLines, subjectOf, testKey, tmp, waitFor } from "./helpers.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

function mk(clock: Clock, url?: string) {
  const dir = tmp(); const key = testKey(); const src = new FakeSource("lichess"); const sessionId = randomBytes(16);
  const transport = url ? new RelayClient({ url, feedKey: key.publicKeyBase58, sessionId: bytesToHex(sessionId), minBackoffMs: 20, maxBackoffMs: 100, outbox: new Outbox(join(dir, "outbox"), { sessionId: bytesToHex(sessionId), feedKey: key.publicKeyBase58, game: "lichess", recording: join(dir, "s.jsonl"), ackSeq: 0, lastSeq: 0, pendingSettles: [], closed: false }) }) : undefined;
  const logs = new MemoryLog(100);
  const bridge = new Bridge({ key, game: "lichess", source: src, mapper: new LichessMapper({ delayPlies: 3 }), transport: transport ?? { start() {}, send() {}, async stop() {} } as never, log: logs.log, clock: clock.now, tickMs: 60_000, sessionId });
  cleanups.push(async () => { await bridge.stop().catch(() => undefined); await transport?.stop(); });
  return { bridge, key };
}

describe("OFF-PROOF-BRIDGE-3", () => {
  it("refuses the same subject spelled in hex after it was opened as base58", async () => {
    const clock = new Clock(); const T = clock.t;
    const { bridge } = mk(clock);
    const b58 = subjectOf(9);
    const hex = bytesToHex(pubkeyBytes(b58));
    expect(bridge.openCall({ subject: b58, mode: 0, template: "chess.win", watchAt: T + 1000, watchEndsAt: T + 31_000 }, "relay").ok).toBe(true);
    expect(bridge.openCall({ subject: hex, mode: 0, template: "chess.queens_off", watchAt: T + 1000, watchEndsAt: T + 31_000 }, "relay").ok).toBe(false);
    expect(bridge.openCall({ subject: hex.toUpperCase(), mode: 0, template: "chess.queens_off", watchAt: T + 1000, watchEndsAt: T + 31_000 }, "relay").ok).toBe(false);
    expect(bridge.openCalls()).toHaveLength(1);
  });
});

describe("OFF-PROOF-BRIDGE-3 (end to end)", () => {
  it("never signs two settles for the same 32-byte subject", async () => {
    const GAME = fixtureLines("lichess-game.ndjson");
    const clock = new Clock(); const T = clock.t;
    const { bridge } = mk(clock);
    const src = (bridge as unknown as { o: { source: FakeSource } }).o.source;
    await bridge.start();
    src.push("status", JSON.stringify({ state: "up", detail: "test" }));
    src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    const b58 = subjectOf(9);
    bridge.openCall({ subject: b58, mode: 0, template: "chess.win", watchAt: T + 2500, watchEndsAt: T + 32_500 }, "relay");
    bridge.openCall({ subject: bytesToHex(pubkeyBytes(b58)), mode: 0, template: "chess.queens_off", watchAt: T + 2500, watchEndsAt: T + 32_500 }, "relay");
    for (let j = 0; j < GAME.length; j++) { clock.advance(1000); src.push("game:bgFx7Kq2", GAME[j]!); }
    const bySubject = new Map<string, number[]>();
    for (const st of bridge.settles) { const k = bytesToHex(pubkeyBytes(st.subject)); bySubject.set(k, [...(bySubject.get(k) ?? []), st.outcome]); }
    for (const [, outs] of bySubject) expect(outs.length).toBe(1);
  });
});

describe("OFF-PROOF-BRIDGE-2", () => {
  it("refuses a relay call whose window already ended long ago (retroactive judging)", async () => {
    const clock = new Clock(); const T = clock.t;
    const { bridge } = mk(clock);
    const r = bridge.openCall({ subject: subjectOf(5), mode: 1, template: "chess.win", watchAt: T - 3_600_000, watchEndsAt: T - 3_540_000 }, "relay");
    expect(r.ok).toBe(false);
  });
  it("does not adopt a relay clock that is hours off", async () => {
    const clock = new Clock(); const T = clock.t;
    const relay = new FakeRelay(testKey().publicKeyBase58, 0); await relay.ready; cleanups.push(() => relay.close());
    relay.serverTime = () => T + 6 * 3600_000;
    const { bridge } = mk(clock, relay.url);
    await bridge.start();
    await waitFor(() => relay.sessions.size === 1, 3000, "session");
    expect(Math.abs(bridge.now() - clock.now())).toBeLessThan(60_000);
  });
});

describe("OFF-PROOF-BRIDGE-13", () => {
  it("FeedChecker refuses a settle frame whose unsigned subject differs from the signed settle message", async () => {
    const GAME = fixtureLines("lichess-game.ndjson");
    const clock = new Clock(); const T = clock.t;
    const key = testKey(); const src = new FakeSource("lichess"); const frames: BridgeFrame[] = [];
    const bridge = new Bridge({ key, game: "lichess", source: src, mapper: new LichessMapper({ delayPlies: 3 }), transport: { start() {}, send: (f: BridgeFrame) => { frames.push(f); }, async stop() {} } as never, log: () => undefined, clock: clock.now, tickMs: 60_000, sessionId: randomBytes(16) });
    cleanups.push(async () => { await bridge.stop().catch(() => undefined); });
    await bridge.start();
    src.push("status", JSON.stringify({ state: "up", detail: "test" }));
    src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    bridge.openCall({ subject: subjectOf(3), mode: 0, template: "chess.win", watchAt: T + 2500, watchEndsAt: T + 32_500 }, "relay");
    for (let j = 0; j < GAME.length; j++) { clock.advance(1000); src.push("game:bgFx7Kq2", GAME[j]!); }
    const settle = frames.find((f): f is SettleFrame => f.type === "settle")!;
    expect(settle).toBeDefined();
    const nonce = randomBytes(32);
    const checker = new FeedChecker({ feedKey: key.publicKey, relayNonce: nonce });
    checker.accept(bridge.sessionFrame(nonce, 1, new Uint8Array(32)), Date.now() + 10 * 24 * 3600_000);
    for (const f of frames) if (f.type === "event") checker.accept(f, Date.now() + 10 * 24 * 3600_000);
    expect(() => checker.accept({ ...settle, subject: subjectOf(4) }, Date.now() + 10 * 24 * 3600_000)).toThrow();
  });
});

describe("OFF-PROOF-BRIDGE-4", () => {
  it("a resumed session cannot rewrite an event message the relay already holds (evidence leaves stay fixed)", async () => {
    const key = testKey();
    const PID = (await import("../src/protocol.ts")).programIdBytes();
    const sid = randomBytes(16); const ZERO = new Uint8Array(32);
    const now = Date.now() + 10 * 24 * 3600_000;
    const nonce1 = randomBytes(32);
    const checker = new FeedChecker({ feedKey: key.publicKey, relayNonce: nonce1 });
    const sess = (nonce: Uint8Array, nextSeq: bigint, prev: Uint8Array): BridgeFrame => {
      const m = sessionMessage({ programId: PID, sessionId: sid, game: 0, startedAtMs: 1000n, nextSeq, prevDigest: prev, relayNonce: nonce });
      return { type: "session", feedKey: key.publicKeyBase58, sessionId: bytesToHex(sid), game: "lichess", msg: bytesToHex(m), sig: bytesToHex(key.sign(m)), bridgeVersion: "t" } as BridgeFrame;
    };
    const ev = (seq: number, prev: Uint8Array, payload: unknown) => {
      const m = eventMessage({ sessionId: sid, seq: BigInt(seq), atMs: BigInt(1000 + seq), game: 0, kind: (KINDS as Record<string, number>).ply ?? 1, prevDigest: prev, payload: canonicalJson(payload) });
      return { frame: { type: "event", seq, msg: bytesToHex(m), sig: bytesToHex(key.sign(m)), event: { kind: "ply", atMs: 1000 + seq, payload } } as unknown as BridgeFrame, m };
    };
    checker.accept(sess(nonce1, 1n, ZERO), now);
    const e1 = ev(1, ZERO, { san: "e4" }); checker.accept(e1.frame, now);
    const e2 = ev(2, digest(e1.m), { san: "e5" }); checker.accept(e2.frame, now);
    const original = checker.messages.get(2)!;
    // the key holder resumes at seq 2 and signs a different event 2
    const nonce2 = randomBytes(32);
    const c2 = new FeedChecker({ feedKey: key.publicKey, relayNonce: nonce2, resume: { sessionId: sid, nextSeq: checker.nextSeq, prevDigest: checker.prevDigest } });
    for (const [k, v] of checker.messages) c2.messages.set(k, v);
    try {
      c2.accept(sess(nonce2, 2n, digest(e1.m)), now);
      c2.accept(ev(2, digest(e1.m), { san: "d5" }).frame, now);
    } catch { /* refusing the rewrite is the fix */ }
    expect(bytesToHex(c2.messages.get(2)!)).toBe(bytesToHex(original));
  });
});
