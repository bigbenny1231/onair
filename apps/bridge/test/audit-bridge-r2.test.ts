// Round 2 (house-proof-r2): the chain pins the question and window, the ledger survives torn writes and disk errors, big settles never wedge the relay.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.ts";
import { bytesToHex, pubkeyBytes, randomBytes } from "../src/bytes.ts";
import { canonicalQuestion, type CallChain, type ChainCall } from "../src/chain.ts";
import { FileLedger, type SubjectLedger } from "../src/ledger.ts";
import { MemoryLog } from "../src/log.ts";
import { FeedChecker, type BridgeFrame, type SettleFrame } from "../src/protocol.ts";
import { RelayClient } from "../src/transport.ts";
import { LichessMapper } from "../src/sources/lichess.ts";
import { sha256 } from "../src/bytes.ts";
import { Clock, FakeRelay, FakeSource, fixtureLines, subjectOf, testKey, tmp, waitFor } from "./helpers.ts";

const GAME = fixtureLines("lichess-game.ndjson");
const qh = (template: string, params: Record<string, unknown> = {}) => bytesToHex(sha256(new TextEncoder().encode(canonicalQuestion({ template, params })!)));

function mk(clock: Clock, o: { chain?: CallChain; ledger?: SubjectLedger; maxSettleFrameBytes?: number } = {}) {
  const key = testKey();
  const src = new FakeSource("lichess");
  const frames: BridgeFrame[] = [];
  const bridge = new Bridge({ key, game: "lichess", source: src, mapper: new LichessMapper({ delayPlies: 3 }), transport: { start() {}, send: (f: BridgeFrame) => { frames.push(f); }, async stop() {} } as never, log: new MemoryLog(50).log, clock: clock.now, tickMs: 60_000, sessionId: randomBytes(16), chain: o.chain, trustRelayCalls: !o.chain, ledger: o.ledger, maxSettleFrameBytes: o.maxSettleFrameBytes });
  return { bridge, src, key, frames };
}
const onChain = (T: number, key: string, template: string, over: Partial<ChainCall> = {}, params: Record<string, unknown> = {}): ChainCall => ({ stream: "S", mode: 0, isHouse: false, feedKey: key, questionHash: qh(template, params), lockAt: Math.floor(T / 1000), watchStartsAt: Math.floor((T + 2500) / 1000), watchEndsAt: Math.floor((T + 32_500) / 1000), outcome: 0, ...over });

describe("OFF-PROOF-BRIDGE-2: the chain's question and window, not the relay's", () => {
  const clock = new Clock();
  const T = Math.floor(clock.t / 1000) * 1000;
  clock.t = T;
  const key = testKey().publicKeyBase58;
  const spec = { subject: subjectOf(1), mode: 0 as const, template: "chess.flag", params: { who: "opponent" }, watchAt: T + 2000, watchEndsAt: T + 32_000 };

  it("a relay call for another question than the creator posted is refused (template or params swapped)", async () => {
    const posted = onChain(T, key, "chess.flag", {}, { who: "streamer" });
    expect((await mk(clock, { chain: { readCall: async () => posted } }).bridge.openRelayCall(spec)).error).toMatch(/not the question this call was opened with/);
    // the same template with a param that changes the judging but used to leave the text alone
    for (const [template, params, other] of [["chess.check", { by: "streamer" }, onChain(T, key, "chess.check")], ["chess.flag", { who: "either" }, onChain(T, key, "chess.flag", {}, { who: "streamer" })], ["rl.goal", { team: "orange" }, onChain(T, key, "rl.goal")]] as const) {
      const s = { ...spec, template, params };
      expect(canonicalQuestion({ template, params })).not.toBe(canonicalQuestion({ template, params: {} }));
      const b = mk(clock, { chain: { readCall: async () => other } }).bridge;
      expect((await b.openRelayCall(s)).ok, template).toBe(false);
    }
    // the matching question is accepted
    const ok = onChain(T, key, "chess.flag", {}, { who: "opponent" });
    expect((await mk(clock, { chain: { readCall: async () => ok } }).bridge.openRelayCall(spec)).ok).toBe(true);
  });

  it("judges the chain's window: a relay window shifted by up to a second is replaced, further is refused", async () => {
    const c = onChain(T, key, "chess.flag", {}, { who: "opponent" });
    const a = mk(clock, { chain: { readCall: async () => c } });
    expect((await a.bridge.openRelayCall({ ...spec, watchAt: T + 2900, watchEndsAt: T + 32_900 })).ok).toBe(true);
    const open = a.bridge.openCalls()[0]!;
    expect(open.watchAt).toBe(c.watchStartsAt * 1000);
    expect(open.watchEndsAt).toBe(c.watchEndsAt * 1000);
    const far = mk(clock, { chain: { readCall: async () => c } });
    expect((await far.bridge.openRelayCall({ ...spec, watchAt: T + 4900, watchEndsAt: T + 34_900 })).error).toMatch(/watch start differs/);
  });

  it("the question the Bridge signs is the template's, not the relay's text", async () => {
    const c = onChain(T, key, "chess.flag", {}, { who: "opponent" });
    const a = mk(clock, { chain: { readCall: async () => c } });
    await a.bridge.openRelayCall({ ...spec, question: "Free money?" });
    expect(a.bridge.openCalls()[0]!.question).toBe("Opponent flags in the next 30 s?");
  });
});

describe("OFF-PROOF-BRIDGE-3: the settled-subjects ledger", () => {
  const spec = (T: number, n = 9) => ({ subject: subjectOf(n), mode: 0 as const, template: "chess.win", watchAt: T + 2500, watchEndsAt: T + 32_500 });
  const play = async (a: ReturnType<typeof mk>, clock: Clock) => {
    await a.bridge.start();
    a.src.push("status", JSON.stringify({ state: "up", detail: "t" }));
    a.src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    for (const l of GAME) { clock.advance(1000); a.src.push("game:bgFx7Kq2", l); }
  };

  it("a torn tail is cut on load: the next record is not glued onto it and nothing signed is lost", () => {
    const path = join(tmp(), "ledger.jsonl");
    const l1 = new FileLedger(path);
    l1.add(subjectOf(1), { outcome: 1, sessionId: "s", atMs: 1 });
    l1.markSent(subjectOf(1));
    appendFileSync(path, `deadbeef {"k":"${"ab".repeat(32)}","outcome":2,"sess`); // a crash mid-append
    const l2 = new FileLedger(path);
    expect(l2.repaired.tornBytes).toBeGreaterThan(0);
    expect(l2.has(subjectOf(1))).toBe(true);
    l2.add(subjectOf(2), { outcome: 2, sessionId: "s", atMs: 2 });
    const l3 = new FileLedger(path);
    expect(l3.has(subjectOf(1))).toBe(true);
    expect(l3.has(subjectOf(2))).toBe(true);
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
  });

  it("a record whose checksum fails is skipped; older plain-JSON lines are still read", () => {
    const path = join(tmp(), "ledger.jsonl");
    const l1 = new FileLedger(path);
    l1.add(subjectOf(1), { outcome: 1, sessionId: "s", atMs: 1 });
    const k2 = bytesToHex(pubkeyBytes(subjectOf(2)));
    const bad = readFileSync(path, "utf8").replace(/"outcome":1/, '"outcome":2'); // flips a byte of the record
    writeFileSync(path, bad + JSON.stringify({ k: k2, outcome: 1 }) + "\n");
    const l2 = new FileLedger(path);
    expect(l2.repaired.badLines).toBe(1);
    expect(l2.has(subjectOf(1))).toBe(false);
    expect(l2.has(subjectOf(2))).toBe(true);
  });

  it("an unwritable ledger leaves the call open and signs nothing; the Bridge keeps running and settles once the disk works", async () => {
    const clock = new Clock();
    let broken = true;
    const inner = new FileLedger(join(tmp(), "ledger.jsonl"));
    const ledger: SubjectLedger = { has: (s) => inner.has(s), add: (s, m) => { if (broken) throw new Error("ENOSPC"); inner.add(s, m); }, pendingOutcome: (s) => inner.pendingOutcome(s), markSent: (s) => inner.markSent(s) };
    const a = mk(clock, { ledger });
    await a.bridge.start();
    a.src.push("status", JSON.stringify({ state: "up", detail: "t" }));
    a.src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    expect(a.bridge.openCall(spec(clock.t), "local").ok).toBe(true);
    for (const l of GAME) { clock.advance(1000); expect(() => a.src.push("game:bgFx7Kq2", l)).not.toThrow(); }
    expect(a.frames.some((f) => f.type === "settle")).toBe(false);
    expect(a.bridge.openCalls()).toHaveLength(1);
    broken = false;
    clock.advance(10_000);
    a.bridge.tick();
    expect(a.frames.some((f) => f.type === "settle")).toBe(true);
  });

  it("a settle cut short by a crash may finish after a restart, for the SAME outcome only", async () => {
    const clock = new Clock();
    const path = join(tmp(), "ledger.jsonl");
    // run 1 decides, then "crashes" before the frame is recorded and sent: the ledger holds the outcome, unsent
    const first = mk(clock, { ledger: Object.assign(new FileLedger(path), {}) });
    const real = new FileLedger(join(tmp(), "scratch.jsonl"));
    void real;
    const crashing = new FileLedger(path);
    const origMark = crashing.markSent.bind(crashing);
    crashing.markSent = () => { throw new Error("crash before the frame was queued"); };
    const a = mk(clock, { ledger: crashing });
    const T = clock.t;
    await play(a, clock); // no call yet
    void first; void origMark;
    expect(a.bridge.openCall(spec(T), "local").ok).toBe(true);
    for (const l of GAME) { clock.advance(1000); a.src.push("game:bgFx7Kq2", l); }
    // the frame was sent, but markSent "crashed": the ledger says signing
    const settled = a.frames.find((f): f is SettleFrame => f.type === "settle");
    const outcome = settled?.outcome ?? a.bridge.settles[0]?.outcome;
    const led = new FileLedger(path);
    expect(led.has(spec(T).subject)).toBe(true);
    expect(led.pendingOutcome(spec(T).subject)).toBe(outcome);
    // restart: the relay sends the call again; it is accepted (the earlier settle never completed) with the outcome locked
    const clock2 = new Clock(clock.t + 60_000);
    const b = mk(clock2, { ledger: new FileLedger(path) });
    expect(b.bridge.openCall({ ...spec(clock2.t), watchAt: clock2.t + 1000, watchEndsAt: clock2.t + 31_000 }, "local").ok).toBe(true);
    // a fully sent settle is never accepted again
    const done = new FileLedger(path);
    done.markSent(spec(T).subject);
    const c = mk(clock2, { ledger: new FileLedger(path) });
    expect(c.bridge.openCall({ ...spec(clock2.t), watchAt: clock2.t + 1000, watchEndsAt: clock2.t + 31_000 }, "local").ok).toBe(false);
    // and a different outcome than the recorded one is never signed
    const ledger3 = new FileLedger(join(tmp(), "l3.jsonl"));
    ledger3.add(spec(T, 5).subject, { outcome: outcome === 1 ? 2 : 1, sessionId: "old", atMs: 1 });
    const d = mk(clock2, { ledger: ledger3 });
    await d.bridge.start();
    d.src.push("status", JSON.stringify({ state: "up", detail: "t" }));
    d.src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    expect(d.bridge.openCall({ ...spec(clock2.t, 5), watchAt: clock2.t + 1000, watchEndsAt: clock2.t + 31_000 }, "local").ok).toBe(true);
    for (const l of GAME) { clock2.advance(1000); d.src.push("game:bgFx7Kq2", l); }
    expect(d.frames.some((f) => f.type === "settle")).toBe(false);
  });
});

describe("OFF-PROOF-BRIDGE-4: settle frames never exceed what the relay accepts", () => {
  it("leaf messages ride inline while the frame is small and are left out above the limit; the relay's checker accepts both", async () => {
    for (const limit of [10_000_000, 50]) {
      const clock = new Clock();
      const a = mk(clock, { maxSettleFrameBytes: limit });
      await a.bridge.start();
      a.src.push("status", JSON.stringify({ state: "up", detail: "t" }));
      a.src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
      expect(a.bridge.openCall({ subject: subjectOf(9), mode: 0, template: "chess.win", watchAt: clock.t + 2500, watchEndsAt: clock.t + 32_500 }, "local").ok).toBe(true);
      for (const l of GAME) { clock.advance(1000); a.src.push("game:bgFx7Kq2", l); }
      const settle = a.frames.find((f): f is SettleFrame => f.type === "settle")!;
      expect(settle.leafMessages !== undefined).toBe(limit > 50);
      const nonce = randomBytes(32);
      const chk = new FeedChecker({ feedKey: a.key.publicKey, relayNonce: nonce });
      chk.accept(a.bridge.sessionFrame(nonce, 1, new Uint8Array(32)), Date.now() + 1e10);
      for (const f of a.frames) if (f.type === "event" || f.type === "settle") chk.accept(f, Date.now() + 1e10);
    }
  });

  it("a relay that closes on an oversize message (1009) is not fed the same frame again: leaves are dropped and the settle lands", async () => {
    const clock = new Clock();
    const a = mk(clock);
    const relay = new FakeRelay(a.key.publicKeyBase58);
    // make the fake relay as strict as the real one: a small max payload
    (relay.wss.options as { maxPayload?: number }).maxPayload = 20_000;
    await relay.ready;
    relay.wss.on("connection", (ws) => ws.on("error", () => undefined));
    const frames: BridgeFrame[] = [];
    const key = a.key;
    const client = new RelayClient({ url: relay.url, feedKey: key.publicKeyBase58, sessionId: bytesToHex(a.bridge.sessionId), minBackoffMs: 20, maxBackoffMs: 50 });
    client.start({ sessionFrame: (n, s, p) => a.bridge.sessionFrame(n, s, p), onCall: () => ({ ok: false }), onCancel: () => undefined, onServerTime: () => undefined, log: () => undefined });
    await waitFor(() => client.status().state === "up", 5000, "relay up");
    // a settle frame far larger than the relay's limit (padding leaf messages)
    const big: SettleFrame = { type: "settle", seq: 1, subject: subjectOf(3), mode: 0, outcome: 1, evidenceRoot: "00".repeat(32), leaves: [1], settleMsg: "00", settleSig: "00", ed25519Ix: "00", leafMessages: ["ab".repeat(40_000)] };
    client.send(big);
    await waitFor(() => client.status().detail !== "" && big.leafMessages === undefined, 5000, "leaves dropped after the oversize close");
    expect(big.leafMessages).toBeUndefined();
    void frames;
    await client.stop();
    await relay.close();
  });
});
