import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Bridge } from "../src/bridge.ts";
import { bytesToHex, pubkeyBytes, randomBytes } from "../src/bytes.ts";
import { canonicalQuestion, type CallChain, type ChainCall } from "../src/chain.ts";
import { sha256 } from "../src/bytes.ts";
import { FileLedger } from "../src/ledger.ts";
import { MemoryLog } from "../src/log.ts";
import type { BridgeFrame, SettleFrame } from "../src/protocol.ts";
import { FeedChecker } from "../src/protocol.ts";
import { LichessMapper } from "../src/sources/lichess.ts";
import { Clock, FakeSource, fixtureLines, subjectOf, testKey, tmp } from "./helpers.ts";

const GAME = fixtureLines("lichess-game.ndjson");

function mk(clock: Clock, o: { chain?: CallChain; trust?: boolean; ledger?: FileLedger } = {}) {
  const key = testKey();
  const src = new FakeSource("lichess");
  const frames: BridgeFrame[] = [];
  const bridge = new Bridge({ key, game: "lichess", source: src, mapper: new LichessMapper({ delayPlies: 3 }), transport: { start() {}, send: (f: BridgeFrame) => { frames.push(f); }, async stop() {} } as never, log: new MemoryLog(50).log, clock: clock.now, tickMs: 60_000, sessionId: randomBytes(16), chain: o.chain, trustRelayCalls: o.trust, ledger: o.ledger });
  return { bridge, src, key, frames };
}
export const qhash = (template: string, params: Record<string, unknown> = {}): string => bytesToHex(sha256(new TextEncoder().encode(canonicalQuestion({ template, params })!)));
const onChain = (T: number, key: string, over: Partial<ChainCall> = {}): ChainCall => ({ stream: "S", questionHash: qhash("chess.win"), mode: 0, isHouse: false, feedKey: key, lockAt: Math.floor(T / 1000), watchStartsAt: Math.floor((T + 2500) / 1000), watchEndsAt: Math.floor((T + 32_500) / 1000), outcome: 0, ...over });

describe("relay calls are checked against the chain", () => {
  it("accepts a call the chain agrees with, refuses mismatches and unchecked relays", async () => {
    const clock = new Clock(); const T = Math.floor(clock.t / 1000) * 1000; clock.t = T;
    const key = testKey().publicKeyBase58;
    const spec = { subject: subjectOf(1), mode: 0 as const, template: "chess.win", watchAt: T + 2000, watchEndsAt: T + 32_000 };
    const cases: [string, ChainCall | null, boolean][] = [
      ["agrees", onChain(T, key), true],
      ["missing", null, false],
      ["other feed key", onChain(T, subjectOf(7)), false],
      ["other mode", onChain(T, key, { mode: 1 }), false],
      ["other window", onChain(T, key, { watchEndsAt: Math.floor(T / 1000) + 3000 }), false],
      ["house", onChain(T, key, { isHouse: true }), false],
      ["settled", onChain(T, key, { outcome: 1 }), false],
    ];
    for (const [name, c, ok] of cases) {
      const { bridge } = mk(clock, { chain: { readCall: async () => c } });
      expect((await bridge.openRelayCall(spec)).ok, name).toBe(ok);
    }
    expect((await mk(clock).bridge.openRelayCall(spec)).ok).toBe(false);
    expect((await mk(clock, { trust: true }).bridge.openRelayCall(spec)).ok).toBe(true);
  });
});

describe("persistent settle ledger and published leaves", () => {
  it("never signs a subject twice across restarts and publishes verifiable leaves", async () => {
    const clock = new Clock(); const T = clock.t; const path = join(tmp(), "ledger.jsonl");
    const a = mk(clock, { ledger: new FileLedger(path) });
    await a.bridge.start();
    a.src.push("status", JSON.stringify({ state: "up", detail: "t" }));
    a.src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    const spec = { subject: subjectOf(9), mode: 0 as const, template: "chess.win", watchAt: T + 2500, watchEndsAt: T + 32_500 };
    expect(a.bridge.openCall(spec, "local").ok).toBe(true);
    for (const l of GAME) { clock.advance(1000); a.src.push("game:bgFx7Kq2", l); }
    const settle = a.frames.find((f): f is SettleFrame => f.type === "settle")!;
    expect(settle.leafMessages).toHaveLength(settle.leaves.length);
    const nonce = randomBytes(32);
    const chk = new FeedChecker({ feedKey: a.key.publicKey, relayNonce: nonce });
    chk.accept(a.bridge.sessionFrame(nonce, 1, new Uint8Array(32)), Date.now() + 1e10);
    for (const f of a.frames) if (f.type === "event" || f.type === "settle") chk.accept(f, Date.now() + 1e10);
    expect(() => chk.accept({ ...settle, leafMessages: [...settle.leafMessages!.slice(1), "00"] }, Date.now() + 1e10)).toThrow();
    // restart: new Bridge, same ledger file, subject in another spelling
    const b = mk(clock, { ledger: new FileLedger(path) });
    expect(b.bridge.openCall({ ...spec, watchAt: clock.t + 1000, watchEndsAt: clock.t + 31_000, subject: bytesToHex(pubkeyBytes(spec.subject)) }, "local").ok).toBe(false);
  });
});
