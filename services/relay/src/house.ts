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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import WebSocket from "ws";
import { DigestLedger, windowLeaf } from "./archive-digest.ts";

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

/** Event types kept in the dispute archive: everything the operator signed that a disputer may need (P5-08). */
const ARCHIVED = new Set(["phase", "checkpoint", "input", "verdict", "hilo"]);

/** One window's signed events, as the house runner emitted them, plus the live checkpoints before its open. */
export interface WindowArchive {
  channel: Channel;
  windowId: number;
  /** Signed live checkpoints that preceded the window's open (oldest first): the chain its anchor hangs off. */
  live: FeedEvent[];
  /** The window's own phase / checkpoint / input / hilo / verdict events in arrival order. */
  events: FeedEvent[];
  /** True once the verdict (or a VOID) was seen. */
  settled: boolean;
  /** Set when the per window caps stopped it recording (the archive is then a prefix, flagged so nobody trusts it as complete). */
  truncated: boolean;
  firstAt: number;
  lastAt: number;
}

interface ArchiveEntry extends WindowArchive { bytes: number; settledAt?: number; /** leaf of the sealed window (archive-digest.ts); no event is recorded after it */ sealed?: string }

export interface VerdictRef { channel: Channel; windowId: number; call: string; outcome: string; at: number }

export interface HouseOptions {
    feedUrl: string;
    httpUrl: string;
    /** HOUSE_VIEWERS_TOKEN: when set (with httpUrl), the viewer heartbeat to the house runner's POST /viewers runs. */
    viewersToken?: string;
    /** Heartbeat period in ms (default 10 000). */
    viewersEveryMs?: number;
    log: (m: string, extra?: Record<string, unknown>) => void;
    onQuestion?: (hashHex: string, text: string) => void;
    WebSocketImpl?: typeof WebSocket;
    /** Dispute archive bounds (P5-08). Windows kept, events and bytes per window, bytes in all, and how long after the verdict. */
    archiveMaxWindows?: number;
    archiveMaxEventsPerWindow?: number;
    archiveMaxBytesPerWindow?: number;
    archiveMaxTotalBytes?: number;
    archiveRetentionMs?: number;
    /**
     * P5-08: where the archive is kept on disk. `archivePath` names the legacy single-file snapshot (still read, then migrated); the windows live one file each in
     * `<archivePath>.d/` (`<channel>-<windowId>.json`, written atomically, only the windows that changed) plus `tail.json`. Unset: memory only, lost on restart.
     */
    archivePath?: string;
    /** A window is sealed this long after its verdict: later events are not recorded and its leaf joins the day's digest (default 30000 ms). */
    archiveSealMs?: number;
    /** How long after a change the changed windows are written (default 5000 ms; a stop writes at once). */
    archiveSaveMs?: number;
    now?: () => number;
  }

export class HouseHub {
  private ws: WebSocket | null = null;
  private hello: Record<string, unknown> | null = null;
  private clients = new Set<HouseClient>();
  private state = new Map<Channel, ChannelState>(CHANNELS.map((c) => [c, { phases: [], verdicts: [] }]));
  private byCall = new Map<string, VerdictRef>();
  private published = new Set<string>();
  /** `${channel}:${windowId}` -> that window's signed events (P5-08), oldest first. */
  private archive = new Map<string, ArchiveEntry>();
  private archiveBytes = 0;
  /** Recent out-of-window signed checkpoints per channel: copied into a window's archive when it opens. */
  private liveTail = new Map<Channel, FeedEvent[]>(CHANNELS.map((c) => [c, []]));
  private stopped = false;
  private backoff = 500;
  connected = false;
  received = 0;

  private readonly o: HouseOptions;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** The per-day ledger of sealed windows (archive-digest.ts): what the daily on-chain digest is computed from. */
  readonly digests: DigestLedger;
  constructor(o: HouseOptions) {
    this.o = o;
    this.digests = new DigestLedger(o.archivePath ? `${o.archivePath}.digests.jsonl` : undefined, () => this.nowMs());
    this.loadArchive();
    // a window whose seal time passed while the relay was down is sealed now
    for (const [k, a] of this.archive) if (a.settled && !a.sealed) this.sealLater(k, 0);
  }

  private sealTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sealLater(key: string, ms: number): void {
    if (this.sealTimers.has(key)) return;
    const t = setTimeout(() => { this.sealTimers.delete(key); this.seal(key); }, ms);
    t.unref?.();
    this.sealTimers.set(key, t);
  }
  /** Seals a settled window: its leaf is fixed, recorded in the day's ledger, and nothing more is added to it. */
  seal(key: string): void {
    const a = this.archive.get(key);
    if (!a || a.sealed || !a.settled) return;
    a.sealed = windowLeaf(a);
    this.digests.add(a.channel, a.windowId, a.sealed, this.nowMs());
    this.scheduleSave(key);
  }

  private get archiveDir(): string | undefined { return this.o.archivePath ? `${this.o.archivePath}.d` : undefined; }
  /** Windows changed (or dropped) since the last write. */
  private dirty = new Set<string>();
  private tailDirty = false;
  private static fileOf(key: string): string { return `${key.replace(":", "-")}.json`; }

  private restoreWindow(a: ArchiveEntry): boolean {
    if (!a || !CHANNELS.includes(a.channel) || !Number.isSafeInteger(a.windowId) || !Array.isArray(a.events) || !Array.isArray(a.live) || !Number.isFinite(a.bytes)) return false;
    const key = `${a.channel}:${a.windowId}`;
    if (this.archive.has(key)) return false;
    this.archive.set(key, a);
    this.archiveBytes += a.bytes;
    return true;
  }

  /**
   * Restores the archive written before a restart: one file per window (a damaged file loses only that window), the live tail, and the older
   * single-file snapshot when one is still there (its windows are written into the directory by the next save). Windows past their retention are dropped by the first gc.
   */
  private loadArchive(): void {
    const path = this.o.archivePath;
    if (!path) return;
    const dir = this.archiveDir!;
    let bad = 0;
    try {
      if (existsSync(dir)) {
        for (const f of readdirSync(dir)) {
          if (f === "tail.json") {
            try {
              const t = JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, FeedEvent[]>;
              for (const c of CHANNELS) if (Array.isArray(t[c])) this.liveTail.set(c, t[c]!.slice(-32));
            } catch { bad++; }
          } else if (f.endsWith(".json")) {
            try { if (!this.restoreWindow(JSON.parse(readFileSync(join(dir, f), "utf8")) as ArchiveEntry)) bad++; } catch { bad++; }
          }
        }
      }
      if (existsSync(path)) {
        try {
          const d = JSON.parse(readFileSync(path, "utf8")) as { v?: number; windows?: ArchiveEntry[]; liveTail?: Record<string, FeedEvent[]> };
          if (d.v !== 1 || !Array.isArray(d.windows)) throw new Error("unknown format");
          for (const a of d.windows) if (this.restoreWindow(a)) this.dirty.add(`${a.channel}:${a.windowId}`);
          for (const c of CHANNELS) if (Array.isArray(d.liveTail?.[c]) && !(this.liveTail.get(c)?.length)) this.liveTail.set(c, d.liveTail![c]!.slice(-32));
          this.tailDirty = true;
          this.migrateLegacy = true;
        } catch (e) {
          this.o.log("dispute archive snapshot unreadable; starting from the window files", { error: String(e) });
        }
      }
      this.gcArchive();
      this.o.log("dispute archive restored", { windows: this.archive.size, unreadableFiles: bad });
    } catch (e) {
      this.o.log("dispute archive unreadable; starting empty", { error: String(e) });
    }
  }
  private migrateLegacy = false;

  /** Writes the changed windows soon (one pass per burst of events). */
  private scheduleSave(key?: string): void {
    if (!this.o.archivePath) return;
    if (key) this.dirty.add(key); else this.tailDirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveArchive(); }, this.o.archiveSaveMs ?? 5000);
    this.saveTimer.unref?.();
  }

  /** Atomic writes (temp file and rename) of only the windows that changed, removal of the ones dropped, and the live tail. */
  saveArchive(): void {
    const dir = this.archiveDir;
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      const write = (file: string, text: string) => { const tmp = join(dir, `${file}.tmp`); writeFileSync(tmp, text); renameSync(tmp, join(dir, file)); };
      for (const key of [...this.dirty]) {
        const a = this.archive.get(key);
        if (a) write(HouseHub.fileOf(key), JSON.stringify(a));
        else { try { unlinkSync(join(dir, HouseHub.fileOf(key))); } catch { /* already gone */ } }
        this.dirty.delete(key);
      }
      if (this.tailDirty) { write("tail.json", JSON.stringify(Object.fromEntries(this.liveTail))); this.tailDirty = false; }
      if (this.migrateLegacy && this.o.archivePath) { try { renameSync(this.o.archivePath, `${this.o.archivePath}.migrated`); } catch { /* keep it */ } this.migrateLegacy = false; }
    } catch (e) {
      this.o.log("could not write the dispute archive", { error: String(e) });
    }
  }

  start(): void {
    if (!this.o.feedUrl) return;
    this.stopped = false;
    this.connect();
    if (this.o.viewersToken && this.o.httpUrl) {
      this.viewersTimer = setInterval(() => void this.postViewers(), this.o.viewersEveryMs ?? 10_000);
      this.viewersTimer.unref?.();
    }
  }

  private viewersTimer: ReturnType<typeof setInterval> | null = null;
  private lastViewersTotal = 0;

  /** Browsers subscribed to each house channel right now (the house runner pauses a channel nobody watches). */
  viewerCounts(): Record<Channel, number> {
    const out = Object.fromEntries(CHANNELS.map((c) => [c, 0])) as Record<Channel, number>;
    for (const c of this.clients) for (const ch of c.channels) out[ch]++;
    return out;
  }

  /** One heartbeat: skipped without a token, and while nobody is subscribed (one trailing all-zero post tells the runner the room emptied). */
  async postViewers(f: typeof fetch = fetch): Promise<boolean> {
    if (!this.o.viewersToken || !this.o.httpUrl) return false;
    const channels = this.viewerCounts();
    const total = Object.values(channels).reduce((a, b) => a + b, 0);
    if (total === 0 && this.lastViewersTotal === 0) return false;
    try {
      const r = await f(`${this.o.httpUrl.replace(/\/$/, "")}/viewers`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.o.viewersToken}` },
        body: JSON.stringify({ channels }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!r.ok) { this.o.log("viewer heartbeat refused", { status: r.status }); return false; }
      this.lastViewersTotal = total;
      return true;
    } catch (e) {
      this.o.log("viewer heartbeat failed", { error: (e as Error).message });
      return false;
    }
  }

  stop(): void {
    this.stopped = true;
    this.ws?.terminate();
    if (this.viewersTimer) { clearInterval(this.viewersTimer); this.viewersTimer = null; }
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    for (const t of this.sealTimers.values()) clearTimeout(t);
    this.sealTimers.clear();
    this.saveArchive();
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
    this.record(e);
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

  /* ---------------- dispute archive (P5-08) ---------------- */

  private nowMs(): number {
    return (this.o.now ?? Date.now)();
  }

  /**
   * Keeps the signed phase / checkpoint / input / hilo / verdict events of every window, so a disputer who did not record
   * the live feed can still show the operator's own signatures (equivocation in the open message or the live anchor).
   * Bounded per window (events, bytes), in all (windows, bytes) and in time (dropped after the dispute window).
   */
  private record(e: FeedEvent): void {
    if (!ARCHIVED.has(e.type)) return;
    const ch = e.channel;
    const wid = Number(e.windowId);
    const t = this.nowMs();
    const text = JSON.stringify(e);
    // An out-of-window checkpoint: it joins the channel's live tail (the chain the next window's anchor hangs off) and the
    // window it is stamped with, if that window is archived.
    if (e.type === "checkpoint" && e.inWindow !== true) {
      const tail = this.liveTail.get(ch)!;
      tail.push(e);
      if (tail.length > 32) tail.shift();
      this.scheduleSave();
    }
    if (!Number.isSafeInteger(wid) || wid < 0) return;
    const key = `${ch}:${wid}`;
    let a = this.archive.get(key);
    if (!a) {
      // Only a window's open opens its archive; events of a window nobody saw open are not guessed at.
      if (!(e.type === "phase" && e.phase === "open") && e.type !== "hilo") return;
      a = { channel: ch, windowId: wid, live: [...(this.liveTail.get(ch) ?? [])], events: [], settled: false, truncated: false, firstAt: t, lastAt: t, bytes: 0 };
      a.bytes = a.live.reduce((n, x) => n + JSON.stringify(x).length, 0);
      this.archive.set(key, a);
      this.archiveBytes += a.bytes;
    }
    if (a.sealed) return; // sealed: its digest leaf is fixed
    a.lastAt = t;
    if (a.events.length >= (this.o.archiveMaxEventsPerWindow ?? 600) || a.bytes + text.length > (this.o.archiveMaxBytesPerWindow ?? 1_000_000)) {
      // The verdict is always kept (it is one event and settles the window); anything else past the caps is dropped.
      if (e.type !== "verdict") {
        a.truncated = true;
        this.gcArchive();
        return;
      }
    }
    a.events.push(e);
    a.bytes += text.length;
    this.archiveBytes += text.length;
    if (e.type === "verdict" && !a.settled) {
      a.settled = true;
      a.settledAt = t;
      this.sealLater(key, this.o.archiveSealMs ?? 30_000);
    }
    this.gcArchive();
    this.scheduleSave(key);
  }

  /** Drops windows past the retention, then the oldest while a window or byte cap is exceeded. */
  private gcArchive(): void {
    const t = this.nowMs();
    const keep = this.o.archiveRetentionMs ?? 2 * 3600_000;
    const maxWindows = this.o.archiveMaxWindows ?? 120;
    const maxBytes = this.o.archiveMaxTotalBytes ?? 64 * 1024 * 1024;
    const drop = (k: string) => {
      const a = this.archive.get(k);
      if (a) this.archiveBytes -= a.bytes;
      this.archive.delete(k);
      if (this.o.archivePath) this.dirty.add(k);
    };
    for (const [k, a] of this.archive) if (t - (a.settledAt ?? a.lastAt) > keep) drop(k);
    while (this.archive.size > maxWindows || this.archiveBytes > maxBytes) {
      const oldest = this.archive.keys().next().value;
      if (oldest === undefined) break;
      drop(oldest);
    }
  }

  /** The archived events of one window, or undefined (never archived, dropped after the retention, or evicted). */
  archiveOf(channel: Channel, windowId: number): WindowArchive | undefined {
    this.gcArchive();
    const a = this.archive.get(`${channel}:${windowId}`);
    if (!a) return undefined;
    const { bytes: _b, settledAt: _s, ...pub } = a;
    return pub;
  }

  get archiveStats(): { windows: number; bytes: number } {
    return { windows: this.archive.size, bytes: this.archiveBytes };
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
    return { upstream: this.connected, clients: this.clients.size, events: this.received, settledCalls: this.byCall.size, archive: this.archiveStats };
  }
}
