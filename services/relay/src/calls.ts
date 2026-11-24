/**
 * Calls placed on chain, as chat lines: the relay follows the indexer's `events` push topic and posts each
 * `CallPlaced` into the rooms of the call's stream (`{type:"call", side, amount, who}`), so the chat shows
 * real calls instead of sample ones. Amounts are in the mode's unit (points or SOL).
 */
import WebSocket from "ws";
import type { IndexerClient } from "./indexer.ts";
import type { RoomSink } from "./bridge.ts";

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export class CallFeed {
  private ws: WebSocket | null = null;
  private stopped = false;
  private backoff = 1000;
  private seen = new Set<string>();
  /** transaction signature -> the chat lines (room, line id) posted for it, so a fork can retract them */
  private posted_ = new Map<string, { room: string; id: string }[]>();
  posted = 0;

  private readonly o: { indexer: IndexerClient; rooms: RoomSink; log: (m: string, extra?: Record<string, unknown>) => void; WebSocketImpl?: typeof WebSocket };
  constructor(o: CallFeed["o"]) {
    this.o = o;
  }

  start(): void {
    if (!this.o.indexer.enabled) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.terminate();
  }

  private connect(): void {
    const url = `${this.o.indexer.base.replace(/^http/, "ws").replace(/\/$/, "")}/v1/ws`;
    const ws = new (this.o.WebSocketImpl ?? WebSocket)(url);
    this.ws = ws;
    ws.on("open", () => {
      this.backoff = 1000;
      ws.send(JSON.stringify({ subscribe: ["events"] }));
    });
    ws.on("message", (d) => void this.onPush(String(d)).catch(() => undefined));
    ws.on("close", () => {
      if (this.ws !== ws || this.stopped) return;
      setTimeout(() => this.connect(), this.backoff).unref();
      this.backoff = Math.min(15_000, this.backoff * 2);
    });
    ws.on("error", () => ws.terminate());
  }

  /** One indexer push (exported for tests). */
  async onPush(raw: string): Promise<void> {
    const m = JSON.parse(raw) as { topic?: string; data?: { retract?: string[]; signature?: string; seq?: number; name?: string; data?: Record<string, unknown> } };
    // The indexer saw a transaction forked out: take back the call lines posted for it.
    if (m.topic === "events" && Array.isArray(m.data?.retract)) {
      for (const sig of m.data.retract) {
        for (const l of this.posted_.get(sig) ?? []) this.o.rooms.publish({ type: "retract", room: l.room, id: l.id });
        this.posted_.delete(sig);
        for (const k of [...this.seen]) if (k.startsWith(`${sig}:`)) this.seen.delete(k);
      }
      return;
    }
    if (m.topic !== "events" || m.data?.name !== "CallPlaced" || !m.data.data) return;
    const id = `${m.data.signature}:${m.data.seq}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value!);
    const e = m.data.data;
    const call = await this.o.indexer.call(String(e.call));
    if (!call) return;
    const { rooms, mode } = await this.o.indexer.roomsFor(call.streamId);
    const base = Number(e.amount ?? 0);
    const amount = mode === "real" ? base / 1e9 : base / 1e6;
    const side = Number(e.side) === 1 ? "YES" : "NO";
    const owner = String(e.owner ?? "");
    const lines = rooms.map((room) => ({ room, id: `c${id}` }));
    for (const room of rooms) this.o.rooms.publish({ type: "call", room, id: `c${id}`, who: short(owner), wallet: owner, side, amount, mode: mode ?? "play", call: call.id, at: Date.now() });
    if (m.data.signature) {
      this.posted_.set(m.data.signature, [...(this.posted_.get(m.data.signature) ?? []), ...lines]);
      if (this.posted_.size > 5000) this.posted_.delete(this.posted_.keys().next().value!);
    }
    this.posted++;
  }
}
