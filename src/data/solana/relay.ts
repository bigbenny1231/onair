/**
 * Browser side of services/relay (VITE_RELAY_URL): the live house feed and room chat.
 *
 * HouseFeed turns the house runner's feed (docs/build/HOUSE_FEED.md, through the relay's /house socket) into
 * the UI's HouseTick and CoachCard shapes: Botball frames (arena metres to the 0..1 pitch, red attacks +x),
 * Engine Room plies (FEN to the 64-square board) and the Higher or Lower question. It also learns question
 * texts (by sha256, the on-chain question hash) and which call each settled window belongs to.
 *
 * ChatClient speaks the relay's /chat protocol: anyone watches a room; posting signs the relay's nonce once
 * per socket with the wallet (SIGNED_MESSAGES.md section 8).
 */
import type { ChatMsg, Unsub } from "../services/contracts";
import type { BotballTick, ChessTick, CoachCard, Mode, ShowTick, Side } from "../types";
import { cardLabel, readableTactics } from "../coachText";

export type Channel = "botball" | "engine-room" | "hilo";
export const CHANNEL_OF: Record<string, Channel> = { botball: "botball", "engine-room": "engine-room", hilo: "hilo" };
type WS = typeof WebSocket;
type Ev = { type: string; channel: Channel; [k: string]: unknown };

class Emitter<T> {
  private s = new Set<(v: T) => void>();
  on(cb: (v: T) => void): Unsub { this.s.add(cb); return () => { this.s.delete(cb); }; }
  emit(v: T) { this.s.forEach((cb) => cb(v)); }
  get size() { return this.s.size; }
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---------------- feed → UI shapes ---------------- */

/** Botball arena half sizes in metres (packages/house-sim botball config). */
const HALF_L = 20, HALF_W = 12;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
interface Body { x: number; y: number; a: number }
export interface BotballFrame { tick: number; ball: Body; cars: Body[]; score: [number, number]; pause?: number }
export function botballTick(f: BotballFrame): BotballTick {
  const X = (x: number) => clamp01((x + HALF_L) / (2 * HALF_L)), Y = (y: number) => clamp01((HALF_W - y) / (2 * HALF_W));
  return {
    kind: "botball", t: f.tick, ball: [X(f.ball.x), Y(f.ball.y)],
    // cars 0 and 1 are team 0 (red, scores into +x); y is flipped for the screen, so the heading is too
    cars: f.cars.map((c, i) => ({ team: i < 2 ? "red" : "blue", x: X(c.x), y: Y(c.y), a: -c.a })),
    score: { red: f.score[0], blue: f.score[1] },
  };
}

/** FEN piece placement to 64 squares, a8 first; "" for empty. */
export function fenBoard(fen: string): string[] {
  const out: string[] = [];
  for (const ch of (fen.split(" ")[0] ?? "").replace(/\//g, "")) {
    if (/\d/.test(ch)) for (let i = 0; i < Number(ch); i++) out.push("");
    else out.push(ch);
  }
  while (out.length < 64) out.push("");
  return out.slice(0, 64);
}
const sq = (s: string) => (8 - Number(s[1])) * 8 + (s.charCodeAt(0) - 97);
/** Half-moves played in the game so far, from the FEN side to move and full-move number. */
const pliesOf = (fen: string) => { const p = fen.split(" "); return (Math.max(1, Number(p[5] ?? 1)) - 1) * 2 + (p[1] === "b" ? 1 : 0); };

const COACHES = ["Coach Ember", "Coach Tide"];
/** The relay's coach picks as cards: the tactic by name, and the coach's reason with any tactic id in it by name too (never "park_the_bus"). */
export function coachCards(picks: { team: number; card: string; reason: string }[]): CoachCard[] {
  return picks.map((p) => ({ team: p.team === 0 ? "red" : "blue", coach: COACHES[p.team] ?? "Coach", card: cardLabel(String(p.card ?? "")), reason: readableTactics(String(p.reason ?? "")) }));
}

interface Fact { name: string; value: number; unit: string }
type HiloQuestion = { kind: "higher"; text: string; item: string; reference: Fact } | { kind: "chain"; text: string; items: string[]; start: Fact; need: number };
export function hiloValue(q: HiloQuestion): string {
  const f = q.kind === "higher" ? q.reference : q.start;
  return f ? `${f.value.toLocaleString("en-US")}${f.unit ? ` ${f.unit}` : ""}` : "";
}

/* ---------------- house feed ---------------- */

export interface VerdictSeen { channel: Channel; windowId: number; call?: string; outcome: string; at: number }

export class HouseFeed {
  private ws?: WebSocket;
  private started = false;
  private backoff = 500;
  private lastMsg = -Infinity;
  private ticks = new Map<Channel, Emitter<BotballTick | ChessTick | ShowTick>>();
  private coachEm = new Map<Channel, Emitter<CoachCard[]>>();
  private cards = new Map<Channel, CoachCard[]>();
  private chess: Omit<ChessTick, "t" | "board" | "lastMove" | "evalCp" | "moveNo"> & { board: string[]; lastMove?: [number, number]; evalCp: number; moveNo: number } = { kind: "chess", board: fenBoard("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w"), evalCp: 0, moveNo: 0, white: "White", black: "Black", illegal: { white: 0, black: 0 } };
  private show: Omit<ShowTick, "t"> = { kind: "show", prompt: "", value: "", chain: 0 };
  private showTimer?: ReturnType<typeof setInterval>;
  /** sha256 hex of a question's text → text, for every question the feed showed. */
  readonly questions = new Map<string, string>();
  readonly verdicts = new Emitter<VerdictSeen>();
  readonly byCall = new Map<string, VerdictSeen>();
  /** A house window opened (live phase "open" events, not the snapshot): the room loads the new call from the chain right away. */
  readonly opens = new Emitter<{ channel: Channel; call?: string }>();
  /** The live window's trust label per channel, from the feed's phase events (P4-07). */
  private readonly trusts = new Map<string, string>();
  trust(channel: string): string | undefined { return this.trusts.get(channel); }
  hello?: { drandChain?: { hash: string; publicKey: string; genesis: number; period: number }; feedKey?: string; [k: string]: unknown };

  /** Channels a page has on screen now (tick or coach subscribers), counted. Only these are asked of the relay, so the house runner sees
   * a viewer only on the rooms people actually watch, and pauses the rest (the relay subscribes a new socket to every channel until told). */
  private watched = new Map<Channel, number>();
  private startedAt = -Infinity;

  constructor(readonly url: string, private readonly Impl: WS = WebSocket, private readonly now: () => number = Date.now) {}

  /** Live = a message arrived in the last 4 s (the feed batches every 100 ms). For the first 6 s after the socket opens and before
   * the first message, the feed counts as live too, so a room does not flash "offline" while it connects. */
  live(): boolean { const t = this.now(); return t - this.lastMsg < 4000 || (this.lastMsg === -Infinity && t - this.startedAt < 6000); }

  /** The channels the relay is asked for (exported for tests). */
  wanted(): Channel[] { return [...this.watched.keys()]; }
  private sendSub() { const ws = this.ws; if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "sub", channels: this.wanted() })); }
  private watch(ch: Channel, off: Unsub): Unsub {
    const was = this.watched.has(ch);
    this.watched.set(ch, (this.watched.get(ch) ?? 0) + 1);
    if (!was) this.sendSub();
    let done = false;
    return () => {
      off();
      if (done) return;
      done = true;
      const n = (this.watched.get(ch) ?? 1) - 1;
      if (n > 0) this.watched.set(ch, n);
      else { this.watched.delete(ch); this.sendSub(); }
    };
  }

  private em<T>(m: Map<Channel, Emitter<T>>, ch: Channel): Emitter<T> {
    let e = m.get(ch); if (!e) m.set(ch, (e = new Emitter<T>())); return e;
  }

  private start() {
    if (this.started || !this.url) return;
    this.started = true;
    this.startedAt = this.now();
    this.connect();
    this.showTimer = setInterval(() => { if (this.live()) this.emitShow(); }, 500);
  }

  private connect() {
    let ws: WebSocket;
    try { ws = new this.Impl(`${this.url.replace(/^http/, "ws").replace(/\/$/, "")}/house`); } catch { return this.retry(); }
    this.ws = ws;
    ws.onopen = () => { this.backoff = 500; this.sendSub(); };
    ws.onmessage = (m) => this.onMessage(String(m.data));
    ws.onclose = () => { if (this.ws === ws) this.retry(); };
    ws.onerror = () => ws.close();
  }
  private retry() { setTimeout(() => this.connect(), this.backoff); this.backoff = Math.min(10_000, this.backoff * 2); }

  /** One relay message (exported for tests). */
  onMessage(raw: string) {
    let m: { type?: string; events?: Ev[]; [k: string]: unknown };
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === "hello") { if (m.upstream !== false) this.hello = m as HouseFeed["hello"]; return; }
    if (m.type !== "batch" || !Array.isArray(m.events)) return;
    this.lastMsg = this.now();
    for (const e of m.events) this.onEvent(e, m.snapshot === true);
  }

  private learn(text: unknown) {
    if (typeof text !== "string" || !text) return;
    void sha256Hex(text).then((h) => this.questions.set(h, text)).catch(() => undefined);
  }

  private onEvent(e: Ev, snapshot: boolean) {
    switch (e.type) {
      case "frames": {
        const frames = (e.frames as BotballFrame[]) ?? [];
        const em = this.em(this.ticks, "botball");
        // frames come at 20 Hz in 100 ms batches: spread them out so motion stays smooth
        frames.forEach((f, i) => (i === frames.length - 1 ? em.emit(botballTick(f)) : setTimeout(() => em.emit(botballTick(f)), (i * 100) / frames.length)));
        return;
      }
      case "coach": {
        const cards = coachCards((e.picks as { team: number; card: string; reason: string }[]) ?? []);
        this.cards.set(e.channel, cards);
        this.em(this.coachEm, e.channel).emit(cards);
        return;
      }
      case "phase":
        // P4-07: the window's trust label rides on its phase events (open / watch): "gateway-attested" or "operator-trusted"
        if (typeof e.trust === "string" && e.channel) this.trusts.set(String(e.channel), e.trust);
        if (e.phase === "open") {
          this.learn((e.question as { text?: string } | undefined)?.text);
          if (e.channel === "botball" && !snapshot) { this.cards.set("botball", []); this.em(this.coachEm, "botball").emit([]); }
          if (!snapshot && e.channel) this.opens.emit({ channel: e.channel, call: typeof e.call === "string" ? e.call : undefined });
        }
        return;
      case "game":
        if (e.kind === "game_start") {
          this.chess = { ...this.chess, board: fenBoard("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w"), lastMove: undefined, evalCp: 0, moveNo: 0, white: String(e.white ?? "White"), black: String(e.black ?? "Black"), illegal: { white: 0, black: 0 } };
          this.emitChess();
        }
        return;
      case "ply": {
        const p = e.ply as { uci?: string; evalAfter?: number; fen?: string; illegal?: number; color?: string } | undefined;
        const fen = String(e.fen ?? p?.fen ?? "");
        if (!fen) return;
        const uci = p?.uci ?? "";
        const illegal = { ...this.chess.illegal };
        if (p?.illegal && p.color) illegal[p.color === "w" ? "white" : "black"] += p.illegal;
        this.chess = { ...this.chess, board: fenBoard(fen), lastMove: uci.length >= 4 ? [sq(uci.slice(0, 2)), sq(uci.slice(2, 4))] : undefined, evalCp: Math.round(p?.evalAfter ?? this.chess.evalCp), moveNo: pliesOf(fen), illegal };
        this.emitChess();
        return;
      }
      case "hilo": {
        const q = e.question as HiloQuestion | undefined;
        if (!q) return;
        this.learn(q.text);
        this.show = { ...this.show, prompt: q.text, value: hiloValue(q), revealed: undefined };
        this.emitShow();
        return;
      }
      case "verdict": {
        if (typeof e.trust === "string" && e.channel) this.trusts.set(String(e.channel), e.trust);
        this.learn((e.question as { text?: string } | undefined)?.text);
        const v: VerdictSeen = { channel: e.channel, windowId: Number(e.windowId), call: typeof e.call === "string" ? e.call : undefined, outcome: String(e.outcome), at: Number(e.at ?? this.now()) };
        if (v.call) this.byCall.set(v.call, v);
        if (e.channel === "hilo" && !snapshot && (v.outcome === "YES" || v.outcome === "NO")) {
          this.show = { ...this.show, revealed: v.outcome as Side, chain: v.outcome === "YES" ? this.show.chain + 1 : 0 };
          this.emitShow();
        }
        if (!snapshot) this.verdicts.emit(v);
        return;
      }
    }
  }

  private emitChess() { this.em(this.ticks, "engine-room").emit({ ...this.chess, t: this.now(), board: this.chess.board.slice() }); }
  private emitShow() { if (this.show.prompt) this.em(this.ticks, "hilo").emit({ ...this.show, t: this.now() }); }

  subscribeTicks(ch: Channel, cb: (t: BotballTick | ChessTick | ShowTick) => void): Unsub { this.start(); return this.watch(ch, this.em(this.ticks, ch).on(cb)); }
  coaches(ch: Channel): CoachCard[] { this.start(); return this.cards.get(ch) ?? []; }
  subscribeCoaches(ch: Channel, cb: (c: CoachCard[]) => void): Unsub { this.start(); return this.watch(ch, this.em(this.coachEm, ch).on(cb)); }
  stop() { this.started = false; clearInterval(this.showTimer); const ws = this.ws; this.ws = undefined; ws?.close(); }
}

/* ---------------- chat ---------------- */

export interface ChatSigner { wallet(): string | undefined; connect(): Promise<string>; signMessage?(msg: Uint8Array): Promise<Uint8Array> }
export const CHAT_AUTH_TAG = "ONAIR/CHAT/AUTH/v1";
/**
 * The sign-in text (docs/build/SIGNED_MESSAGES.md section 8): four lines, the last naming the relay the browser dialled, so a signature a look-alike relay
 * collects signs in nowhere (RT-E-10). `origin` is exactly `new URL(VITE_RELAY_URL).origin` (see relayOrigin).
 */
export const chatAuthMessage = (wallet: string, nonceHex: string, origin: string) => `${CHAT_AUTH_TAG}\nwallet: ${wallet}\nnonce: ${nonceHex}\nrelay: ${origin}`;
/** The WebSocket origin of a relay URL (http becomes ws, https wss; path, query and trailing slash dropped); "" when unusable. Mirrors the relay's normalizeRelayOrigin. */
export function relayOrigin(url: string): string {
  try {
    const u = new URL(url.trim());
    const scheme = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : u.protocol === "http:" || u.protocol === "ws:" ? "ws:" : "";
    return scheme ? `${scheme}//${u.host}` : "";
  } catch { return ""; }
}
/** The relay's per-socket sign-in challenge: 32 random bytes in hex. Anything else is not signed (a wallet popup would show the relay's own words). */
export const validChatNonce = (n: unknown): n is string => typeof n === "string" && /^[0-9a-f]{64}$/.test(n);
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** A name from the relay is shown as a chat name, never as the app: "Onair" is reserved for the system lines made here. */
const relayWho = (w: unknown): string => { const n = String(w ?? "").slice(0, 40); return /^\s*onair\s*$/i.test(n) ? "relay" : n; };
interface RelayLine { type: string; room?: string; id?: string; wallet?: string; who?: string; text?: string; side?: string; amount?: number; mode?: Mode; badges?: { holder?: boolean } | null; message?: string; code?: string; nonce?: string; origin?: string }

export class ChatClient {
  private ws?: WebSocket;
  private open = false;
  private nonce = "";
  /** The relay's announced origin (hello); only trusted for the check that it is the one this client dialled. */
  private announced = "";
  private authed?: string;
  private rooms = new Map<string, Emitter<ChatMsg>>();
  private queue: string[] = [];
  private backoff = 500;
  private seq = 0;

  constructor(readonly url: string, private readonly signer: ChatSigner, private readonly Impl: WS = WebSocket) {}

  private ensure() {
    if (this.ws || !this.url) return;
    let ws: WebSocket;
    try { ws = new this.Impl(`${this.url.replace(/^http/, "ws").replace(/\/$/, "")}/chat`); } catch { return; }
    this.ws = ws;
    ws.onmessage = (m) => this.onMessage(String(m.data));
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined; this.open = false; this.authed = undefined;
      if (this.rooms.size) { setTimeout(() => this.ensure(), this.backoff); this.backoff = Math.min(10_000, this.backoff * 2); }
    };
    ws.onerror = () => ws.close();
  }

  private raw(m: unknown) { const s = JSON.stringify(m); if (this.open) this.ws!.send(s); else { this.queue.push(s); this.ensure(); } }

  private system(room: string | undefined, text: string) {
    const msg: ChatMsg = { id: `sys${++this.seq}`, who: "Onair", text, kind: "system" };
    for (const [r, em] of this.rooms) if (!room || r === room) em.emit(msg);
  }

  /** One relay message (exported for tests). */
  onMessage(raw: string) {
    let m: RelayLine;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case "hello":
        this.nonce = validChatNonce(m.nonce) ? m.nonce : ""; this.announced = typeof m.origin === "string" ? m.origin : ""; this.open = true; this.backoff = 500;
        for (const r of this.rooms.keys()) this.ws!.send(JSON.stringify({ type: "join", room: r }));
        for (const s of this.queue.splice(0)) this.ws!.send(s);
        return;
      case "authed": this.authed = m.wallet; this.nonce = validChatNonce(m.nonce) ? m.nonce : ""; return;
      case "msg": {
        const mine = !!m.wallet && m.wallet === this.signer.wallet();
        this.rooms.get(m.room ?? "")?.emit({ id: String(m.id), who: mine ? "you" : relayWho(m.who), text: String(m.text ?? "").slice(0, 500), kind: "msg", holder: !!m.badges?.holder });
        return;
      }
      case "call": {
        // A call line is the relay's word, not the chain's (RT-E-13): it shows only as plain chat text, never as call activity (the green
        // YES / NO chip with an amount). Call activity comes from the indexer's CallPlaced events (services.ts), which the chain wrote.
        const text = String(m.text ?? "").slice(0, 500);
        if (!text) return;
        const mine = !!m.wallet && m.wallet === this.signer.wallet();
        this.rooms.get(m.room ?? "")?.emit({ id: String(m.id), who: mine ? "you" : relayWho(m.who), text, kind: "msg" });
        return;
      }
      case "system": this.system(m.room, String(m.text ?? "")); return;
      case "hidden": this.system(m.room, "Your message was not shown: it breaks the chat rules"); return;
      case "held": this.system(m.room, "Your message is held for review"); return;
      case "error": this.system(undefined, m.code === "rate" ? "Slow down a little" : m.code === "repeat" ? "You just said that" : String(m.message ?? "Chat error")); return;
    }
  }

  subscribe(room: string, cb: (m: ChatMsg) => void): Unsub {
    let em = this.rooms.get(room);
    // joins go out on every hello (first connect and reconnects), so only send one now if already open
    if (!em) { this.rooms.set(room, (em = new Emitter())); if (this.open) this.ws!.send(JSON.stringify({ type: "join", room })); else this.ensure(); }
    const off = em.on(cb);
    return () => {
      off();
      if (em.size) return;
      this.rooms.delete(room);
      if (this.open) this.ws!.send(JSON.stringify({ type: "leave", room }));
      if (!this.rooms.size) { const ws = this.ws; this.ws = undefined; this.open = false; this.authed = undefined; ws?.close(); }
    };
  }

  async send(room: string, text: string): Promise<void> {
    try {
      const wallet = this.signer.wallet() ?? (await this.signer.connect());
      if (this.authed !== wallet) {
        if (!this.signer.signMessage) { this.system(room, "This wallet cannot sign messages, so it cannot chat here"); return; }
        if (!this.open) await new Promise<void>((r, j) => { this.ensure(); const t0 = Date.now(); const w = setInterval(() => { if (this.open) { clearInterval(w); r(); } else if (Date.now() - t0 > 8000) { clearInterval(w); j(new Error("Chat is not reachable")); } }, 50); });
        if (!validChatNonce(this.nonce)) { this.system(room, "The chat server sent a sign-in challenge that does not look right, so nothing was signed"); return; }
        // The signature names the relay this page dialled; a server that announces another origin is not that relay, so nothing is signed for it.
        const origin = relayOrigin(this.url);
        if (!origin) { this.system(room, "The chat address is not usable, so nothing was signed"); return; }
        if (this.announced && this.announced !== origin) { this.system(room, "This chat server is not the one this page is set up for, so nothing was signed"); return; }
        const sig = await this.signer.signMessage(new TextEncoder().encode(chatAuthMessage(wallet, this.nonce, origin)));
        this.raw({ type: "auth", wallet, sig: hex(sig) });
      }
      this.raw({ type: "msg", room, text, id: `c${++this.seq}` });
    } catch (e) { this.system(room, (e as Error).message || "Could not send"); }
  }
}

/** Sockets per chat room from the relay (`GET /presence`). */
export async function presence(url: string, f: typeof fetch = fetch): Promise<Record<string, number> | undefined> {
  try { const r = await f(`${url.replace(/^ws/, "http").replace(/\/$/, "")}/presence`); return r.ok ? ((await r.json()) as Record<string, number>) : undefined; } catch { return undefined; }
}
