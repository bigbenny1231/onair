import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startApp } from "../src/app.ts";
import { Bridge } from "../src/bridge.ts";
import { bytesToHex, hexToBytes, pubkeyBytes, toBase58 } from "../src/bytes.ts";
import type { CallSpec } from "../src/calls.ts";
import { DEFAULTS, type BridgeConfig } from "../src/config.ts";
import { MemoryLog } from "../src/log.ts";
import { LichessMapper } from "../src/sources/lichess.ts";
import { RocketLeagueMapper } from "../src/sources/rocket-league.ts";
import { decodeSettleMessage, ed25519InstructionData, OUTCOME, programIdBytes, verifySig } from "../src/protocol.ts";
import { readSession, SessionRecorder, verifySession } from "../src/session.ts";
import { drainOutboxes, LogTransport, Outbox, RelayClient } from "../src/transport.ts";
import { Clock, FakeRelay, FakeSource, fixtureLines, subjectOf, testKey, tmp, waitFor } from "./helpers.ts";

const GAME = fixtureLines("lichess-game.ndjson");
const RL = fixtureLines("rocket-league.jsonl").map((l) => JSON.parse(l) as { dt: number; msg: unknown });
const relays: FakeRelay[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const r of relays.splice(0)) await r.close();
});

async function relay(port = 0): Promise<FakeRelay> {
  const r = new FakeRelay(testKey().publicKeyBase58, port);
  relays.push(r);
  await r.ready;
  return r;
}

function lichessBridge(o: { url?: string; dir?: string; clock: Clock }) {
  const dir = o.dir ?? tmp();
  const key = testKey();
  const src = new FakeSource("lichess");
  const logs = new MemoryLog(1000);
  const sessionId = new Uint8Array(16).fill(0xab);
  const recorder = new SessionRecorder(join(dir, "sessions", "s.jsonl"));
  const transport = o.url
    ? new RelayClient({ url: o.url, feedKey: key.publicKeyBase58, sessionId: bytesToHex(sessionId), minBackoffMs: 20, maxBackoffMs: 100, outbox: new Outbox(join(dir, "outbox"), { sessionId: bytesToHex(sessionId), feedKey: key.publicKeyBase58, game: "lichess", recording: recorder.path, ackSeq: 0, lastSeq: 0, pendingSettles: [], closed: false }) })
    : new LogTransport(join(dir, "relay-log", "s.jsonl"));
  const bridge = new Bridge({ key, game: "lichess", source: src, mapper: new LichessMapper({ delayPlies: 3 }), transport, recorder, log: logs.log, clock: o.clock.now, tickMs: 60_000, sessionId, trustRelayCalls: true });
  cleanups.push(async () => {
    await bridge.stop().catch(() => undefined);
    await transport.stop();
  });
  return { bridge, src, transport, recorder, logs, dir, key };
}

/** Play the fixture: line j arrives at T + (j+1) s. */
function play(src: FakeSource, clock: Clock, from = 0, to = GAME.length): void {
  for (let j = from; j < to; j++) {
    clock.advance(1000);
    src.push("game:bgFx7Kq2", GAME[j]!);
  }
}

describe("Bridge end to end (Lichess fixture, fake relay checking every frame)", () => {
  it("signs the chain, settles calls with the on-chain message, and the session verifies and replays", async () => {
    const r = await relay();
    const clock = new Clock();
    const T = clock.t;
    const { bridge, src, transport, recorder, key } = lichessBridge({ url: r.url, clock });
    await bridge.start();
    src.push("status", JSON.stringify({ state: "up", detail: "test" }));
    src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    await waitFor(() => r.sessions.size === 1, 3000, "relay session");
    const A: CallSpec = { subject: subjectOf(1), mode: 0, template: "chess.capture", watchAt: T + 2500, watchEndsAt: T + 5500 };
    const B: CallSpec = { subject: subjectOf(2), mode: 1, template: "chess.check", params: { by: "streamer" }, watchAt: T + 2500, watchEndsAt: T + 12_500 };
    const C: CallSpec = { subject: subjectOf(3), mode: 0, template: "chess.win", watchAt: T + 2500, watchEndsAt: T + 32_500 };
    for (const c of [A, B, C, { ...A, subject: subjectOf(4), template: "rl.goal" }]) r.sendCall(c);
    await waitFor(() => bridge.openCalls().length === 3 && r.errors.length === 1, 3000, "calls");
    expect(r.errors[0]).toMatch(/rejected: template rl.goal is for rocket-league/);

    play(src, clock, 0, 5); // through ply 3: exd5 arrives inside A's window but cannot be dated yet
    expect(bridge.settles).toHaveLength(0);
    play(src, clock, 5, 6); // ply 4 (Qxd5) arrives at T+6 s, dated T+3 s (when ply 1's line came): inside A's window
    expect(bridge.settles.map((s) => s.subject)).toEqual([A.subject]);
    expect(bridge.settles[0]!.outcome).toBe(OUTCOME.YES);
    play(src, clock, 6, 15); // through ply 13: watermark passes B's window end
    expect(bridge.settles.map((s) => [s.subject, s.outcome])).toEqual([[A.subject, OUTCOME.YES], [B.subject, OUTCOME.NO]]);
    play(src, clock, 15);
    expect(bridge.settles.map((s) => s.outcome)).toEqual([OUTCOME.YES, OUTCOME.NO, OUTCOME.NO]);
    expect(bridge.settles[2]!.reason).toMatch(/game_end/);

    await bridge.stop();
    expect(await transport.flush(3000)).toBe(true);
    // the relay accepted every frame in order with no errors besides the refused call
    const sess = [...r.sessions.values()][0]!;
    expect(r.errors).toHaveLength(1);
    expect(sess.frames.filter((f) => f.type === "event")).toHaveLength(bridge.lastSeq);
    expect(sess.settles).toHaveLength(3);
    for (const s of sess.settles) {
      const sm = hexToBytes(s.settleMsg);
      expect(verifySig(key.publicKey, sm, hexToBytes(s.settleSig))).toBe(true);
      const f = decodeSettleMessage(sm);
      expect(toBase58(f.subject)).toBe(s.subject);
      expect(f.grade).toBe(0);
      expect(f.programId).toEqual(programIdBytes());
      expect(s.ed25519Ix).toBe(bytesToHex(ed25519InstructionData(key.publicKey, hexToBytes(s.settleSig), sm)));
    }
    expect(decodeSettleMessage(hexToBytes(sess.settles[1]!.settleMsg)).mode).toBe(1);

    const v = verifySession(recorder.path, { replay: true, expectedFeedKey: key.publicKeyBase58 });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.settles).toBe(3);
    expect(v.rejudged).toBe(3);
    expect(v.replayed).toBe(29); // status + game_start + 20 moves + 4 captures + 2 checks + game_end
    expect(verifySession(recorder.path, { expectedFeedKey: toBase58(new Uint8Array(32).fill(1)) }).ok).toBe(false);

    // tampering: a changed raw line fails the replay; a changed signature fails the check
    const lines = readFileSync(recorder.path, "utf8").split("\n");
    const iRaw = lines.findIndex((l) => l.includes('\\"lm\\":\\"e4d5\\"'));
    const t1 = join(tmp(), "t1.jsonl");
    writeFileSync(t1, lines.map((l, i) => (i === iRaw ? l.replace("e4d5", "e4e5") : l)).join("\n"));
    expect(verifySession(t1, { replay: true }).errors.some((e) => e.startsWith("replay"))).toBe(true);
    const iEv = lines.findIndex((l) => l.startsWith('{"t":"event","seq":5,'));
    const t2 = join(tmp(), "t2.jsonl");
    const ev5 = JSON.parse(lines[iEv]!) as { sig: string };
    writeFileSync(t2, lines.map((l, i) => (i === iEv ? l.replace(ev5.sig, ev5.sig.replace(/^../, ev5.sig.startsWith("00") ? "01" : "00")) : l)).join("\n"));
    expect(verifySession(t2).errors).toContain("event 5: bad signature");
  });

  it("queues while the relay drops the connection and resumes where the relay is", async () => {
    const r = await relay();
    r.dropAfter = 6;
    const clock = new Clock();
    const { bridge, src, transport } = lichessBridge({ url: r.url, clock });
    await bridge.start();
    src.push("status", JSON.stringify({ state: "up", detail: "test" }));
    src.push("account", JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }));
    await waitFor(() => r.sessions.size === 1, 3000, "relay session");
    play(src, clock);
    await waitFor(() => transport.status().queued === 0 && transport.status().state === "up", 5000, "redelivery");
    const sess = [...r.sessions.values()][0]!;
    expect(r.errors).toEqual([]);
    expect(Number(sess.checker.nextSeq) - 1).toBe(bridge.lastSeq);
    const seqs = sess.frames.filter((f) => f.type === "event").map((f) => (f as { seq: number }).seq);
    expect(seqs).toEqual(Array.from({ length: bridge.lastSeq }, (_, i) => i + 1));
  });

  it("delivers after a relay that was down at start comes up, and an earlier session after a restart", async () => {
    const probe = await relay();
    const port = Number(new URL(probe.url).port);
    await probe.close();
    relays.splice(relays.indexOf(probe), 1);
    const dir = tmp();
    const clock = new Clock();
    const { bridge, src, transport, recorder } = lichessBridge({ url: `ws://127.0.0.1:${port}/bridge`, dir, clock });
    await bridge.start();
    src.push("status", JSON.stringify({ state: "up", detail: "test" }));
    play(src, clock, 0, 5);
    expect(transport.status().state).not.toBe("up");
    expect(transport.status().queued).toBe(bridge.lastSeq);
    // the Bridge stops before any relay was reachable: the outbox remembers the session
    await bridge.stop();
    (transport as RelayClient).close();
    await transport.stop();
    const left = Outbox.list(join(dir, "outbox"));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ ackSeq: 0, closed: true, recording: recorder.path });
    // next start: the relay is up and the earlier session is delivered from its recording
    const r = await relay(port);
    const key = testKey();
    const n = await drainOutboxes({
      dir: join(dir, "outbox"),
      url: r.url,
      feedKey: key.publicKeyBase58,
      log: () => undefined,
      timeoutMs: 3000,
      sessionFrame: (sid, game, startedAtMs) => (nonce, nextSeq, prev) => {
        const b = new Bridge({ key, game, source: new FakeSource(game), mapper: new LichessMapper(), transport: new LogTransport(join(tmp(), "x")), log: () => undefined, sessionId: hexToBytes(sid), clock: () => startedAtMs });
        return b.sessionFrame(nonce, nextSeq, prev);
      },
    });
    expect(n).toBe(1);
    expect(r.errors).toEqual([]);
    expect([...r.sessions.values()][0]!.frames).toHaveLength(readSession(recorder.path).filter((l) => l.t === "event").length);
    expect(existsSync(join(dir, "outbox", `${bytesToHex(new Uint8Array(16).fill(0xab))}.json`))).toBe(false);
  });
});

describe("Rocket League through the Bridge", () => {
  it("settles a goal call YES and a save call by the opponent NO", async () => {
    const clock = new Clock();
    const T = clock.t;
    const src = new FakeSource("rocket-league");
    const dir = tmp();
    const recorder = new SessionRecorder(join(dir, "s.jsonl"));
    const bridge = new Bridge({ key: testKey(), game: "rocket-league", source: src, mapper: new RocketLeagueMapper({ playerName: "Boostline" }), transport: new LogTransport(join(dir, "log.jsonl")), recorder, log: () => undefined, clock: clock.now, tickMs: 60_000 });
    await bridge.start();
    src.push("status", JSON.stringify({ state: "up", detail: "t" }));
    expect(bridge.openCall({ subject: subjectOf(7), mode: 0, template: "rl.goal", params: { team: "streamer" }, watchAt: T + 1000, watchEndsAt: T + 31_000 }, "local").ok).toBe(true);
    expect(bridge.openCall({ subject: subjectOf(8), mode: 0, template: "rl.save", params: { team: "opponent" }, watchAt: T + 1000, watchEndsAt: T + 6000 }, "local").ok).toBe(true);
    for (const x of RL) {
      clock.advance(x.dt);
      src.push("ws", JSON.stringify(x.msg));
    }
    expect(bridge.settles.map((s) => [s.subject, s.outcome])).toEqual([[subjectOf(7), OUTCOME.YES], [subjectOf(8), OUTCOME.NO]]);
    await bridge.stop();
    const v = verifySession(recorder.path, { replay: true });
    expect(v.errors).toEqual([]);
    expect(v.rejudged).toBe(2);
  });
});

describe("app wiring: logging fallback and local UI", () => {
  it("with no relay, frames go to a log file and the UI serves status but guards writes", async () => {
    const dir = tmp();
    const src = new FakeSource("rocket-league");
    const cfg: BridgeConfig = { ...DEFAULTS, game: "rocket-league", relayUrl: "", uiPort: 0 };
    const app = await startApp({ dir, config: cfg, secrets: { key: testKey(), backend: "file" }, log: () => undefined, source: src, uiPort: 0 });
    cleanups.push(() => app.stop());
    src.push("status", JSON.stringify({ state: "up", detail: "t" }));
    src.push("ws", JSON.stringify(RL[1]!.msg));
    const base = `http://127.0.0.1:${app.ui!.port}`;
    const st = (await (await fetch(`${base}/api/status`)).json()) as Record<string, unknown>;
    expect(st.feedKey).toBe(testKey().publicKeyBase58);
    expect(JSON.stringify(st)).not.toMatch(/seed|lip_/);
    expect((st.relay as { kind: string }).kind).toBe("log");
    const html = await (await fetch(`${base}/`)).text();
    expect(html).toContain("Pair with Onair Studio");
    // writes need the page token
    const no = await fetch(`${base}/api/test-call`, { method: "POST", body: JSON.stringify({ template: "rl.goal" }) });
    expect(no.status).toBe(403);
    const ok = await fetch(`${base}/api/test-call`, { method: "POST", headers: { "X-Bridge-Token": app.ui!.token }, body: JSON.stringify({ template: "rl.goal" }) });
    expect(ok.status).toBe(200);
    expect(app.bridge.openCalls()).toHaveLength(1);
    // a foreign Host header (DNS rebinding) is refused
    const { request } = await import("node:http");
    const code = await new Promise<number>((res) => request({ host: "127.0.0.1", port: app.ui!.port, path: "/api/status", headers: { Host: "evil.example:80" } }, (r) => res(r.statusCode ?? 0)).end());
    expect(code).toBe(421);
    await app.stop();
    cleanups.pop();
    const logged = readFileSync(join(dir, "relay-log", `${app.bridge.sessionHex.slice(0, 12)}.jsonl`), "utf8").trim().split("\n");
    expect(logged.length).toBe(app.bridge.lastSeq);
    expect(verifySession(app.sessionFile, { replay: true }).ok).toBe(true);
    expect(pubkeyBytes(testKey().publicKeyBase58)).toEqual(testKey().publicKey);
  });
});
