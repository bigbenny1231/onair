/**
 * Delivery of signed frames to the Onair relay over WebSocket (protocol in docs/build/BRIDGE_FEED.md, modelled
 * on the house runner feed). Every frame of the session stays queued until the relay acknowledges it, and a
 * small outbox file records how far the relay got, so a session is still delivered after a network drop or a
 * Bridge restart. With no relay configured, frames go to a local log file instead.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { bytesToHex, hexToBytes } from "./bytes.ts";
import type { CallSpec } from "./calls.ts";
import type { Log } from "./log.ts";
import { decodeEventMessage, digest, kindName, ZERO32, type EventFrame, type GameId, type SessionFrame, type SettleFrame } from "./protocol.ts";
import { readSession } from "./session.ts";

export type OutFrame = EventFrame | SettleFrame;

/** The relay's /bridge socket closes (1009) on a message larger than 256 KB; a frame is never sent above this. */
export const MAX_FRAME_BYTES = 192 * 1024;

export interface TransportHooks {
  /** sign a session frame for this relay nonce and resume point */
  sessionFrame(nonce: Uint8Array, nextSeq: number, prevDigest: Uint8Array): SessionFrame;
  onCall(c: CallSpec): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  onCancel(subject: string): void;
  onServerTime(serverTimeMs: number): void;
  log: Log;
}

export interface TransportStatus {
  kind: "relay" | "log";
  state: "connecting" | "up" | "down" | "logging" | "stopped";
  detail: string;
  queued: number;
  ackSeq: number;
  url?: string;
}

export interface Transport {
  start(h: TransportHooks): void;
  send(f: OutFrame): void;
  status(): TransportStatus;
  stop(): Promise<void>;
  /** resolves once every frame sent so far is acknowledged (or the timeout passes: false) */
  flush(timeoutMs: number): Promise<boolean>;
}

/* ---------------- outbox (delivery progress on disk) ---------------- */

export interface OutboxState {
  sessionId: string;
  feedKey: string;
  game: GameId;
  recording: string;
  ackSeq: number;
  lastSeq: number;
  pendingSettles: string[];
  closed: boolean;
}

export class Outbox {
  readonly dir: string;
  private s: OutboxState;
  constructor(dir: string, s: OutboxState) {
    this.dir = dir;
    this.s = s;
    mkdirSync(dir, { recursive: true });
  }
  get state(): OutboxState {
    return this.s;
  }
  get path(): string {
    return join(this.dir, `${this.s.sessionId}.json`);
  }
  update(p: Partial<OutboxState>): void {
    this.s = { ...this.s, ...p };
    if (this.done()) {
      if (existsSync(this.path)) rmSync(this.path);
      return;
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.s), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  done(): boolean {
    return this.s.closed && this.s.ackSeq >= this.s.lastSeq && this.s.pendingSettles.length === 0;
  }
  static list(dir: string): OutboxState[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as OutboxState);
  }
}

/* ---------------- relay client ---------------- */

type RelayMsg =
  | { type: "hello"; nonce: string; serverTimeMs?: number; resume?: { sessionId: string; nextSeq: number } }
  | { type: "ack"; seq: number }
  | { type: "settle_ack"; subject: string }
  | { type: "call"; call: CallSpec }
  | { type: "cancel"; subject: string }
  | { type: "error"; message: string };

export interface RelayClientOptions {
  url: string;
  feedKey: string;
  sessionId: string; // hex
  outbox?: Outbox;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** frames already produced (draining an earlier session) */
  initial?: OutFrame[];
}

export class RelayClient implements Transport {
  private o: RelayClientOptions & { minBackoffMs: number; maxBackoffMs: number };
  private frames: OutFrame[] = [];
  private digests = new Map<number, Uint8Array>(); // seq -> digest of that event message
  private ackSeq = 0;
  private settleAcked = new Set<string>();
  private ws: WebSocket | null = null;
  private h: TransportHooks | null = null;
  private live = false; // session accepted on this connection
  private sentUpTo = -1; // index into frames already sent on this connection
  private backoff: number;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private st: TransportStatus;
  private waiters: (() => void)[] = [];

  constructor(o: RelayClientOptions) {
    this.o = { minBackoffMs: 500, maxBackoffMs: 30_000, ...o };
    this.backoff = this.o.minBackoffMs;
    this.st = { kind: "relay", state: "connecting", detail: "", queued: 0, ackSeq: 0, url: o.url };
    for (const f of o.initial ?? []) this.track(f);
    if (o.outbox) this.ackSeq = o.outbox.state.ackSeq;
    if (o.outbox) for (const f of this.frames) if (f.type === "settle" && !o.outbox.state.pendingSettles.includes(f.subject)) this.settleAcked.add(f.subject);
  }

  private track(f: OutFrame): void {
    this.frames.push(f);
    if (f.type === "event") this.digests.set(f.seq, digest(hexToBytes(f.msg)));
  }

  private lastSeq(): number {
    let n = 0;
    for (const f of this.frames) if (f.type === "event") n = f.seq;
    return n;
  }

  private pending(): OutFrame[] {
    return this.frames.filter((f) => (f.type === "event" ? f.seq > this.ackSeq : !this.settleAcked.has(f.subject)));
  }

  status(): TransportStatus {
    return { ...this.st, queued: this.pending().length, ackSeq: this.ackSeq };
  }

  start(h: TransportHooks): void {
    this.h = h;
    this.connect();
  }

  send(f: OutFrame): void {
    this.track(f);
    this.o.outbox?.update({ lastSeq: this.lastSeq(), pendingSettles: this.frames.filter((x): x is SettleFrame => x.type === "settle" && !this.settleAcked.has(x.subject)).map((x) => x.subject) });
    if (this.live && this.ws?.readyState === WebSocket.OPEN) this.pump();
  }

  private pump(): void {
    for (let i = this.sentUpTo + 1; i < this.frames.length; i++) {
      const f = this.frames[i]!;
      const skip = f.type === "event" ? f.seq <= this.resumeFloor : this.settleAcked.has(f.subject);
      if (!skip) {
        if (f.type === "settle" && this.stripLeaves) this.stripSettle(f);
        let payload = JSON.stringify(f);
        if (payload.length > MAX_FRAME_BYTES && f.type === "settle" && f.leafMessages) {
          this.stripSettle(f);
          payload = JSON.stringify(f);
        }
        if (payload.length > MAX_FRAME_BYTES) this.h?.log(`[relay] frame ${f.type} ${f.type === "event" ? f.seq : f.subject} is ${payload.length} bytes, over the relay's limit; not sent`);
        else this.ws!.send(payload);
      }
      this.sentUpTo = i;
    }
  }

  private resumeFloor = 0;
  /** Set once the relay closed on an oversize message: from then on settle frames go without inline leaf messages. */
  private stripLeaves = false;

  /** The relay keeps the leaf messages itself (from the event frames it checked), so dropping them from a frame loses nothing. */
  private stripSettle(f: SettleFrame): void {
    if (f.leafMessages) delete f.leafMessages;
  }

  private connect(): void {
    if (this.stopped || !this.h) return;
    const h = this.h;
    const u = new URL(this.o.url);
    u.searchParams.set("feedKey", this.o.feedKey);
    u.searchParams.set("sessionId", this.o.sessionId);
    this.st = { ...this.st, state: "connecting", detail: `connecting to ${this.o.url}` };
    this.live = false;
    this.sentUpTo = -1;
    const ws = new WebSocket(u.toString());
    this.ws = ws;
    ws.on("message", (raw) => {
      let m: RelayMsg;
      try {
        m = JSON.parse(raw.toString()) as RelayMsg;
      } catch {
        return;
      }
      this.onMessage(m, ws);
    });
    ws.on("error", (e) => {
      this.st = { ...this.st, state: "down", detail: e.message };
    });
    ws.on("close", (code) => {
      if (this.ws === ws) this.ws = null;
      this.live = false;
      if (this.stopped) return;
      if (code === 1009) {
        // The relay refused a message as too big: never replay the same oversize frame; drop the inline leaf messages from every settle.
        this.stripLeaves = true;
        for (const f of this.frames) if (f.type === "settle") this.stripSettle(f);
        h.log("[relay] the relay closed on an oversize message; settle frames now go without inline leaf messages");
      }
      this.st = { ...this.st, state: "down", detail: `relay unreachable; retrying in ${Math.round(this.backoff / 100) / 10} s (${this.pending().length} frames queued)` };
      this.timer = setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, this.o.maxBackoffMs);
      h.log(`[relay] ${this.st.detail}`);
    });
  }

  private onMessage(m: RelayMsg, ws: WebSocket): void {
    const h = this.h!;
    switch (m.type) {
      case "hello": {
        if (typeof m.serverTimeMs === "number") h.onServerTime(m.serverTimeMs);
        const last = this.lastSeq();
        // resume where the relay is, if it knows this session and has nothing we lack
        let next = 1;
        if (m.resume && m.resume.sessionId === this.o.sessionId && m.resume.nextSeq >= 1 && m.resume.nextSeq <= last + 1) next = m.resume.nextSeq;
        const prev = next === 1 ? ZERO32 : (this.digests.get(next - 1) ?? ZERO32);
        if (next > 1 && !this.digests.has(next - 1)) next = 1;
        const sf = h.sessionFrame(hexToBytes(m.nonce), next, next === 1 ? ZERO32 : prev);
        ws.send(JSON.stringify(sf));
        this.resumeFloor = next - 1;
        if (next - 1 > this.ackSeq) {
          // the relay already holds everything before its resume point
          this.ackSeq = next - 1;
          this.o.outbox?.update({ ackSeq: this.ackSeq });
        }
        this.live = true;
        this.backoff = this.o.minBackoffMs;
        this.st = { ...this.st, state: "up", detail: next > 1 ? `connected, resumed at seq ${next}` : "connected" };
        h.log(`[relay] ${this.st.detail}`);
        this.pump();
        break;
      }
      case "ack":
        if (m.seq > this.ackSeq) {
          this.ackSeq = m.seq;
          this.o.outbox?.update({ ackSeq: this.ackSeq });
          this.wake();
        }
        break;
      case "settle_ack":
        this.settleAcked.add(m.subject);
        this.o.outbox?.update({ pendingSettles: (this.o.outbox.state.pendingSettles ?? []).filter((s) => s !== m.subject) });
        this.wake();
        break;
      case "call": {
        void Promise.resolve()
          .then(() => h.onCall(m.call))
          .catch((e: unknown) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }))
          .then((r) => {
            if (!r.ok && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "call_rejected", subject: m.call?.subject, reason: r.error }));
          });
        break;
      }
      case "cancel":
        h.onCancel(m.subject);
        break;
      case "error":
        h.log(`[relay] error from relay: ${m.message}`);
        break;
    }
  }

  private wake(): void {
    if (this.pending().length > 0) return;
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  flush(timeoutMs: number): Promise<boolean> {
    if (this.pending().length === 0) return Promise.resolve(true);
    return new Promise((res) => {
      const t = setTimeout(() => res(false), timeoutMs);
      this.waiters.push(() => (clearTimeout(t), res(true)));
    });
  }

  close(): void {
    this.o.outbox?.update({ closed: true, lastSeq: this.lastSeq() });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const ws = this.ws;
    if (ws && ws.readyState !== WebSocket.CLOSED) await new Promise<void>((res) => (ws.once("close", () => res()), ws.close()));
    this.st = { ...this.st, state: "stopped", detail: "stopped" };
  }
}

/* ---------------- logging fallback ---------------- */

export class LogTransport implements Transport {
  private n = 0;
  private file: string;
  constructor(file: string) {
    this.file = file;
  }
  private h: TransportHooks | null = null;
  start(h: TransportHooks): void {
    this.h = h;
    mkdirSync(join(this.file, ".."), { recursive: true });
    h.log(`[relay] no relay configured: signed frames go to ${this.file}`);
  }
  send(f: OutFrame): void {
    this.n++;
    appendFileSync(this.file, JSON.stringify(f) + "\n", { mode: 0o600 });
    if (f.type === "event") {
      const e = decodeEventMessage(hexToBytes(f.msg));
      this.h?.log(`[feed] #${f.seq} ${kindName(e.kind)} ${e.payload.length > 160 ? e.payload.slice(0, 157) + "..." : e.payload}`);
    } else this.h?.log(`[feed] settle ${f.subject} outcome ${f.outcome} root ${f.evidenceRoot.slice(0, 16)}...`);
  }
  status(): TransportStatus {
    return { kind: "log", state: "logging", detail: `no relay configured; ${this.n} frames logged to ${this.file}`, queued: 0, ackSeq: 0 };
  }
  async flush(): Promise<boolean> {
    return true;
  }
  async stop(): Promise<void> {}
}

/* ---------------- delivering earlier sessions ---------------- */

/** Frames of a recorded session, rebuilt from its recording file (in the order they were made). */
export function framesFromRecording(path: string): OutFrame[] {
  const out: OutFrame[] = [];
  const events = new Map<number, { kind: string; atMs: number; payload: unknown }>();
  for (const l of readSession(path)) {
    if (l.t === "event") {
      const e = decodeEventMessage(hexToBytes(l.msg));
      const ev = { kind: kindName(e.kind) ?? "status", atMs: Number(e.atMs), payload: JSON.parse(e.payload) as unknown };
      events.set(l.seq, ev);
      out.push({ type: "event", seq: l.seq, msg: l.msg, sig: l.sig, event: ev as EventFrame["event"] });
    } else if (l.t === "settle") {
      const p = events.get(l.seq)?.payload as { mode: number; outcome: 1 | 2 | 3; evidenceRoot: string } | undefined;
      if (!p) continue;
      out.push({ type: "settle", seq: l.seq, subject: l.subject, mode: p.mode, outcome: p.outcome, evidenceRoot: p.evidenceRoot, leaves: l.leaves, settleMsg: l.settleMsg, settleSig: l.settleSig, ed25519Ix: l.ed25519Ix });
    }
  }
  return out;
}

/** Deliver every earlier session the relay has not acknowledged. Gives the number fully delivered. */
export async function drainOutboxes(o: {
  dir: string;
  url: string;
  feedKey: string;
  sessionFrame: (sessionId: string, game: GameId, startedAtMs: number) => TransportHooks["sessionFrame"];
  log: Log;
  timeoutMs?: number;
}): Promise<number> {
  let delivered = 0;
  for (const st of Outbox.list(o.dir)) {
    if (st.feedKey !== o.feedKey || !existsSync(st.recording)) continue;
    const head = readSession(st.recording)[0];
    if (!head || head.t !== "header") continue;
    const ob = new Outbox(o.dir, { ...st, closed: true });
    const client = new RelayClient({ url: o.url, feedKey: o.feedKey, sessionId: st.sessionId, outbox: ob, initial: framesFromRecording(st.recording) });
    client.start({
      sessionFrame: o.sessionFrame(st.sessionId, head.game, head.startedAtMs),
      onCall: () => ({ ok: false, error: "this connection only delivers an earlier session" }),
      onCancel: () => undefined,
      onServerTime: () => undefined,
      log: o.log,
    });
    const ok = await client.flush(o.timeoutMs ?? 15_000);
    await client.stop();
    if (ok) {
      ob.update({ ackSeq: Math.max(ob.state.ackSeq, ob.state.lastSeq), pendingSettles: [] });
      delivered++;
      o.log(`[relay] delivered earlier session ${st.sessionId}`);
    } else o.log(`[relay] earlier session ${st.sessionId} still has frames queued; will retry next start`);
  }
  return delivered;
}

export const sessionIdHex = (b: Uint8Array): string => bytesToHex(b);
