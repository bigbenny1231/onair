/**
 * House feed fan-out (docs/build/HOUSE_FEED.md). One upstream connection to the house runner's /feed; every
 * browser gets the same protocol from the relay: `{type:"hello"}` once, then `{type:"batch", t, events}`,
 * filtered by `{type:"sub", channels}`. A browser that joins mid-window first gets a snapshot batch with
 * the window's phase events, the coach picks, the Higher or Lower question and the last verdicts, so it can
 * draw the current state at once. Nothing here is trusted by browsers beyond the house feed key signatures.
 *
 * The relay also learns which on-chain call each window settled (`call` on watch and verdict events) so
 * `/house/bundle/<call>` can hand out the replay bundle, and publishes question text to the indexer keyed by
 * the sha256 it computes itself.
 */
import { createHash } from "node:crypto";
import WebSocket from "ws";

export const CHANNELS = ["botball", "engine-room", "hilo"] as const;
export type Channel = (typeof CHANNELS)[number];
export type FeedEvent = { type: string; channel: Channel; [k: string]: unknown };

export interface HouseClient {
  send(msg: string): void;
  channels: Set<Channel>;
  /** Over this many buffered bytes a batch is skipped rather than queued. */
  buffered(): number;
}

interface ChannelState {
  phases: FeedEvent[];
  coach?: FeedEvent;
  hilo?: FeedEvent;
  pack?: FeedEvent;
  game?: FeedEvent;
  lastPly?: FeedEvent;
  verdicts: FeedEvent[];
}

export interface VerdictRef { channel: Channel; windowId: number; call: string; outcome: string; at: number }

export interface HouseOptions {
    feedUrl: string;
    httpUrl: string;
    log: (m: string, extra?: Record<string, unknown>) => void;
    onQuestion?: (hashHex: string, text: string) => void;
    WebSocketImpl?: typeof WebSocket;
  }

export class HouseHub {
  private ws: WebSocket | null = null;
  private hello: Record<string, unknown> | null = null;
  private clients = new Set<HouseClient>();
  private state = new Map<Channel, ChannelState>(CHANNELS.map((c) => [c, { phases: [], verdicts: [] }]));
  private byCall = new Map<string, VerdictRef>();
  private published = new Set<string>();
  private stopped = false;
  private backoff = 500;
  connected = false;
  received = 0;

  private readonly o: HouseOptions;
  constructor(o: HouseOptions) {
    this.o = o;
  }

  start(): void {
    if (!this.o.feedUrl) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.terminate();
  }

  private connect(): void {
    const Impl = this.o.WebSocketImpl ?? WebSocket;
    const ws = new Impl(this.o.feedUrl);
    this.ws = ws;
    ws.on("open", () => {
      this.connected = true;
      this.backoff = 500;
      this.o.log("house feed connected", { url: this.o.feedUrl });
    });
    ws.on("message", (data) => this.onUpstream(String(data)));
    const retry = () => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.ws = null;
      if (this.stopped) return;
      setTimeout(() => this.connect(), this.backoff).unref();
      this.backoff = Math.min(10_000, this.backoff * 2);
    };
    ws.on("close", retry);
    ws.on("error", () => ws.terminate());
  }

  /** One upstream message (exported for tests). */
  onUpstream(raw: string): void {
    let m: { type?: string; events?: FeedEvent[]; t?: number; [k: string]: unknown };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === "hello") {
      this.hello = m;
      const msg = JSON.stringify({ ...m, relay: true });
      for (const c of this.clients) c.send(msg);
      return;
    }
    if (m.type !== "batch" || !Array.isArray(m.events)) return;
    this.received += m.events.length;
    for (const e of m.events) this.track(e);
    this.fanOut(m.events, m.t ?? Date.now());
  }

  private track(e: FeedEvent): void {
    const st = this.state.get(e.channel);
    if (!st) return;
    switch (e.type) {
      case "phase":
        if (e.phase === "open") {
          st.phases = [e];
          st.coach = undefined;
          const q = e.question as { text?: unknown } | undefined;
          if (typeof q?.text === "string" && q.text) this.publishQuestion(q.text);
        } else st.phases.push(e);
        break;
      case "coach":
        st.coach = e;
        break;
      case "hilo":
        st.hilo = e;
        if (typeof (e.question as { text?: unknown })?.text === "string") this.publishQuestion((e.question as { text: string }).text);
        break;
      case "pack":
        st.pack = e;
        break;
      case "game":
        if (e.kind === "game_start") st.game = e;
        break;
      case "ply":
        st.lastPly = e;
        break;
      case "verdict": {
        st.phases = [];
        st.verdicts.push(e);
        if (st.verdicts.length > 20) st.verdicts.shift();
        if (typeof e.call === "string") {
          this.byCall.set(e.call, { channel: e.channel, windowId: Number(e.windowId), call: e.call, outcome: String(e.outcome), at: Number(e.at ?? Date.now()) });
          if (this.byCall.size > 2000) this.byCall.delete(this.byCall.keys().next().value!);
        }
        break;
      }
    }
  }

  private publishQuestion(text: string): void {
    if (!this.o.onQuestion) return;
    const h = createHash("sha256").update(text, "utf8").digest("hex");
    if (this.published.has(h)) return;
    this.published.add(h);
    if (this.published.size > 5000) this.published.delete(this.published.values().next().value!);
    this.o.onQuestion(h, text);
  }

  private fanOut(events: FeedEvent[], t: number): void {
    const cache = new Map<string, string>();
    for (const c of this.clients) {
      if (c.buffered() > 1_000_000) continue;
      const key = [...c.channels].sort().join(",");
      let msg = cache.get(key);
      if (msg === undefined) {
        const mine = events.filter((e) => c.channels.has(e.channel));
        msg = mine.length ? JSON.stringify({ type: "batch", t, events: mine }) : "";
        cache.set(key, msg);
      }
      if (msg) c.send(msg);
    }
  }

  /** What a browser that joins now needs to draw the current window (phase, coach, question, last verdicts). */
  snapshot(channels: Iterable<Channel>): FeedEvent[] {
    const out: FeedEvent[] = [];
    for (const ch of channels) {
      const st = this.state.get(ch);
      if (!st) continue;
      if (st.pack) out.push(st.pack);
      if (st.game) out.push(st.game);
      if (st.lastPly) out.push(st.lastPly);
      out.push(...st.verdicts.slice(-5));
      out.push(...st.phases);
      if (st.coach) out.push(st.coach);
      if (st.hilo) out.push(st.hilo);
    }
    return out;
  }

  addClient(c: HouseClient): () => void {
    this.clients.add(c);
    c.send(JSON.stringify(this.hello ? { ...this.hello, relay: true } : { type: "hello", relay: true, upstream: false }));
    const snap = this.snapshot(c.channels);
    if (snap.length) c.send(JSON.stringify({ type: "batch", t: Date.now(), snapshot: true, events: snap }));
    return () => this.clients.delete(c);
  }

  /** A client changed its channel filter: send the snapshot for the channels it just added. */
  resubscribe(c: HouseClient, channels: Channel[]): void {
    const added = channels.filter((ch) => !c.channels.has(ch));
    c.channels = new Set(channels);
    const snap = this.snapshot(added);
    if (snap.length) c.send(JSON.stringify({ type: "batch", t: Date.now(), snapshot: true, events: snap }));
  }

  get clientCount(): number {
    return this.clients.size;
  }

  verdictFor(call: string): VerdictRef | undefined {
    return this.byCall.get(call);
  }

  recentVerdicts(): VerdictRef[] {
    return [...this.byCall.values()].slice(-50).reverse();
  }

  /** The replay bundle for a settled house call, from the house runner's HTTP server. */
  async bundle(call: string, f: typeof fetch = fetch): Promise<{ status: number; body: string }> {
    const v = this.byCall.get(call);
    if (!v) return { status: 404, body: JSON.stringify({ error: "no settled house window for this call" }) };
    if (!this.o.httpUrl) return { status: 503, body: JSON.stringify({ error: "house runner HTTP is not configured" }) };
    try {
      const r = await f(`${this.o.httpUrl.replace(/\/$/, "")}/bundles/${v.channel}/${v.windowId}.json`, { signal: AbortSignal.timeout(10_000) });
      return { status: r.status, body: await r.text() };
    } catch (e) {
      return { status: 502, body: JSON.stringify({ error: `house runner unreachable: ${(e as Error).message}` }) };
    }
  }

  status(): Record<string, unknown> {
    return { upstream: this.connected, clients: this.clients.size, events: this.received, settledCalls: this.byCall.size };
  }
}
