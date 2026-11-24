import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { bytesToHex, hexToBytes, randomBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { CallSpec } from "../src/calls.ts";
import { keyFromSeed } from "../src/keystore.ts";
import { FeedChecker, type BridgeFrame, type SettleFrame } from "../src/protocol.ts";
import type { GameSource, RawRecord, SourceHooks, SourceStatus } from "../src/sources/source.ts";
import { pubkeyBytes, toBase58 } from "../src/bytes.ts";

export const tmp = (): string => mkdtempSync(join(tmpdir(), "onair-bridge-"));
export const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
export const fixtureLines = (name: string): string[] => fixture(name).split("\n").filter((l) => l.trim());

/** Deterministic test key (never a real key). */
export const testKey = () => keyFromSeed(sha256(utf8ToBytes("onair-bridge-test-vector-seed-v1")));

export class Clock {
  t: number;
  constructor(t = 1_795_521_600_000) {
    this.t = t;
  }
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

/** A source the test drives by hand. */
export class FakeSource implements GameSource {
  readonly game;
  h: SourceHooks | null = null;
  constructor(game: GameSource["game"]) {
    this.game = game;
  }
  async start(h: SourceHooks): Promise<void> {
    this.h = h;
  }
  async stop(): Promise<void> {}
  status(): SourceStatus {
    return { state: "up", detail: "fake" };
  }
  push(ch: string, data: string): RawRecord {
    const r = { atMs: this.h!.now(), ch, data };
    this.h!.raw(r);
    return r;
  }
}

export interface RelaySession {
  checker: FeedChecker;
  frames: BridgeFrame[];
  settles: SettleFrame[];
}

/** A relay that checks every frame with FeedChecker exactly as a real relay should. */
export class FakeRelay {
  wss: WebSocketServer;
  sessions = new Map<string, RelaySession>();
  errors: string[] = [];
  sockets = new Set<WebSocket>();
  /** close the connection after this many accepted frames (once) */
  dropAfter: number | null = null;
  private accepted = 0;
  private feedKey: Uint8Array;
  onSession: ((ws: WebSocket, sessionId: string) => void) | null = null;
  ready: Promise<void>;
  /** relay clock sent in hello (none by default, so a manual test clock is kept) */
  serverTime: (() => number) | null = null;
  constructor(feedKeyBase58: string, port = 0) {
    this.feedKey = pubkeyBytes(feedKeyBase58);
    this.wss = new WebSocketServer({ port, host: "127.0.0.1" });
    this.ready = new Promise((r) => this.wss.once("listening", () => r()));
    this.wss.on("connection", (ws, req) => {
      this.sockets.add(ws);
      ws.on("close", () => this.sockets.delete(ws));
      const u = new URL(req.url ?? "/", "http://x");
      const sid = u.searchParams.get("sessionId") ?? "";
      if (u.searchParams.get("feedKey") !== feedKeyBase58) {
        ws.close();
        return;
      }
      const nonce = randomBytes(32);
      const known = this.sessions.get(sid);
      const checker = new FeedChecker({
        feedKey: this.feedKey,
        relayNonce: nonce,
        resume: known ? { sessionId: hexToBytes(sid), nextSeq: known.checker.nextSeq, prevDigest: known.checker.prevDigest } : undefined,
      });
      if (known) for (const [k, v] of known.checker.messages) checker.messages.set(k, v);
      const sess: RelaySession = known ? { ...known, checker } : { checker, frames: [], settles: [] };
      ws.send(JSON.stringify({ type: "hello", nonce: bytesToHex(nonce), serverTimeMs: this.serverTime?.(), resume: known ? { sessionId: sid, nextSeq: Number(known.checker.nextSeq) } : undefined }));
      ws.on("message", (raw) => {
        const f = JSON.parse(raw.toString()) as BridgeFrame | { type: "call_rejected"; reason: string };
        if (f.type === "call_rejected") {
          this.errors.push(`rejected: ${f.reason}`);
          return;
        }
        try {
          checker.accept(f, Date.now() + 10 * 24 * 3600_000);
        } catch (e) {
          this.errors.push((e as Error).message);
          ws.close();
          return;
        }
        if (f.type === "session") {
          this.sessions.set(sid, sess);
          this.onSession?.(ws, sid);
          return;
        }
        sess.frames.push(f);
        if (f.type === "event") ws.send(JSON.stringify({ type: "ack", seq: f.seq }));
        else {
          sess.settles.push(f);
          ws.send(JSON.stringify({ type: "settle_ack", subject: f.subject }));
        }
        this.accepted++;
        if (this.dropAfter !== null && this.accepted >= this.dropAfter) {
          this.dropAfter = null;
          ws.terminate();
        }
      });
    });
  }
  get url(): string {
    const a = this.wss.address();
    return `ws://127.0.0.1:${typeof a === "object" && a ? a.port : 0}/bridge`;
  }
  sendCall(c: CallSpec): void {
    for (const ws of this.sockets) ws.send(JSON.stringify({ type: "call", call: c }));
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
  }
}

export const waitFor = async (cond: () => boolean, ms = 5000, what = "condition"): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

export const subjectOf = (n: number): string => {
  const b = new Uint8Array(32);
  b.fill(n);
  return toBase58(b);
};
