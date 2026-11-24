/**
 * Room chat. No accounts: a socket signs in once with its wallet by signing the relay's per-socket nonce
 * (`authMessage`, SIGNED_MESSAGES.md section 8), which also makes a captured sign-in useless on any other socket.
 * Anyone may watch a room; only a signed-in wallet may post. Each line goes through rate limits (a token
 * bucket per wallet across all its sockets, a length cap, a repeat filter) and moderation before it reaches
 * the room. Holder badges come from the indexer (`/v1/badges`).
 */
import { randomBytes } from "node:crypto";
import { fromBase58, hexToBytes } from "@onair/bridge/src/bytes.ts";
import { verifySig } from "@onair/bridge/src/protocol.ts";
import type { Badges, IndexerClient } from "./indexer.ts";
import type { Moderator } from "./moderation.ts";

export const AUTH_TAG = "ONAIR/CHAT/AUTH/v1";
/**
 * The four line sign-in message (SIGNED_MESSAGES.md section 8). `origin` is this relay's public WebSocket origin
 * (normalizeRelayOrigin), so a signature collected by a look-alike relay is useless on the real one (RT-E-10): the
 * browser signs the origin of the relay URL it dialled, the real relay only accepts its own.
 */
export const authMessage = (wallet: string, nonceHex: string, origin: string): string => `${AUTH_TAG}\nwallet: ${wallet}\nnonce: ${nonceHex}\nrelay: ${origin}`;

/**
 * Canonical relay origin: the WebSocket origin of the public address (`new URL(VITE_RELAY_URL).origin` in the browser).
 * http(s) is accepted for convenience and mapped to ws(s); a path, query or trailing slash is dropped. "" when unusable.
 */
export function normalizeRelayOrigin(v: string | undefined): string {
  if (!v) return "";
  try {
    const u = new URL(v.trim());
    const scheme = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : u.protocol === "http:" || u.protocol === "ws:" ? "ws:" : "";
    return scheme ? `${scheme}//${u.host}` : "";
  } catch {
    return "";
  }
}

const ROOM = /^[A-Za-z0-9_.:-]{1,64}$/;
const WALLET = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export interface ChatSocket { send(msg: string): void; ip: string }
export interface Line { type: "msg" | "call" | "bridge" | "system" | "retract"; room: string; [k: string]: unknown }

interface Conn { sock: ChatSocket; nonce: string; wallet?: string; rooms: Set<string>; badges: Map<string, ChatBadges>; bucket?: Bucket; frames: Bucket; joins: Bucket }
export interface ChatBadges { holder: boolean; resolver: boolean; creator: boolean; coins: string[] }

class Bucket {
  tokens: number;
  at: number;
  readonly cap: number;
  readonly refillMs: number;
  constructor(cap: number, refillMs: number, now: number) {
    this.cap = cap;
    this.refillMs = refillMs;
    this.tokens = cap;
    this.at = now;
  }
  /** Whether a line would be allowed now (nothing is spent). */
  has(now: number): boolean {
    return Math.min(this.cap, this.tokens + (now - this.at) / this.refillMs) >= 1;
  }
  take(now: number): boolean {
    this.tokens = Math.min(this.cap, this.tokens + (now - this.at) / this.refillMs);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export interface ChatOptions {
  moderator: Moderator;
  /** This relay's public WebSocket origin (RELAY_PUBLIC_ORIGIN, normalized): the `relay:` line every sign-in must carry. */
  origin: string;
  indexer?: IndexerClient;
  burst: number;
  refillMs: number;
  maxLen: number;
  maxRoomsPerSocket?: number;
  now?: () => number;
  log: (m: string, extra?: Record<string, unknown>) => void;
}

export class ChatHub {
  private conns = new Set<Conn>();
  private rooms = new Map<string, Set<Conn>>();
  private buckets = new Map<string, Bucket>();
  /** Lines per IP across all its sockets and wallets: a bigger bucket than one wallet's, shared by whoever is behind it. */
  private ipBuckets = new Map<string, Bucket>();
  private recent = new Map<string, number>();
  private badgeCache = new Map<string, { at: number; v: ChatBadges }>();
  private badgeLookups = 0;
  private seq = 0;
  private now: () => number;
  private readonly o: ChatOptions;
  constructor(o: ChatOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  open(sock: ChatSocket): (raw: string) => Promise<void> {
    const conn: Conn = { sock, nonce: randomBytes(32).toString("hex"), rooms: new Set(), badges: new Map(), frames: new Bucket(30, 100, this.now()), joins: new Bucket(10, 6000, this.now()) };
    this.conns.add(conn);
    sock.send(JSON.stringify({ type: "hello", nonce: conn.nonce, auth: AUTH_TAG, origin: this.o.origin, maxLen: this.o.maxLen }));
    return (raw) => this.onMessage(conn, raw);
  }

  close(sock: ChatSocket): void {
    for (const c of this.conns) {
      if (c.sock !== sock) continue;
      for (const r of c.rooms) this.leave(c, r);
      this.conns.delete(c);
    }
  }

  private err(c: Conn, message: string, extra: Record<string, unknown> = {}) {
    c.sock.send(JSON.stringify({ type: "error", message, ...extra }));
  }

  private async onMessage(c: Conn, raw: string): Promise<void> {
    // A frame budget per socket (RT-D-5): 30 at once, then ten a second, whatever the frames are.
    if (!c.frames.take(this.now())) return this.err(c, "slow down", { code: "rate" });
    let m: { type?: string; room?: unknown; wallet?: unknown; sig?: unknown; text?: unknown; id?: unknown };
    try {
      m = JSON.parse(raw);
    } catch {
      return this.err(c, "messages must be JSON");
    }
    switch (m.type) {
      case "auth":
        return this.auth(c, String(m.wallet ?? ""), String(m.sig ?? ""));
      case "join": {
        const room = String(m.room ?? "");
        if (!ROOM.test(room)) return this.err(c, "bad room");
        if (!c.rooms.has(room) && c.rooms.size >= (this.o.maxRoomsPerSocket ?? 8)) return this.err(c, "too many rooms on one socket");
        if (!c.rooms.has(room) && !c.joins.take(this.now())) return this.err(c, "joining rooms too fast", { code: "rate" });
        this.join(c, room);
        const badges = c.wallet ? await this.badgesFor(c, room) : undefined;
        c.sock.send(JSON.stringify({ type: "joined", room, wallet: c.wallet ?? null, badges: badges ?? null, viewers: this.rooms.get(room)?.size ?? 0 }));
        return;
      }
      case "leave":
        return this.leave(c, String(m.room ?? ""));
      case "msg":
        return this.post(c, String(m.room ?? ""), typeof m.text === "string" ? m.text : "", typeof m.id === "string" ? m.id.slice(0, 40) : undefined);
      default:
        return this.err(c, "unknown message type");
    }
  }

  private auth(c: Conn, wallet: string, sigHex: string): void {
    if (!WALLET.test(wallet)) return this.err(c, "bad wallet");
    // One socket, one wallet: signing in again as someone else would hand out a fresh rate-limit bucket per key.
    if (c.wallet && c.wallet !== wallet) return this.err(c, "this socket is already signed in as another wallet; open a new connection");
    let ok = false;
    try {
      const pk = fromBase58(wallet);
      ok = pk.length === 32 && verifySig(pk, new TextEncoder().encode(authMessage(wallet, c.nonce, this.o.origin)), hexToBytes(sigHex));
    } catch {
      ok = false;
    }
    if (!ok) return this.err(c, "sign-in signature does not match this wallet and nonce");
    c.wallet = wallet;
    c.badges.clear();
    // a nonce signs in once
    c.nonce = randomBytes(32).toString("hex");
    c.sock.send(JSON.stringify({ type: "authed", wallet, nonce: c.nonce }));
  }

  private join(c: Conn, room: string): void {
    c.rooms.add(room);
    let set = this.rooms.get(room);
    if (!set) this.rooms.set(room, (set = new Set()));
    set.add(c);
  }

  private leave(c: Conn, room: string): void {
    c.rooms.delete(room);
    const set = this.rooms.get(room);
    if (!set) return;
    set.delete(c);
    if (!set.size) this.rooms.delete(room);
  }

  private async badgesFor(c: Conn, room: string): Promise<ChatBadges | undefined> {
    if (!c.wallet || !this.o.indexer?.enabled) return undefined;
    const have = c.badges.get(room);
    if (have) return have;
    // Shared by every socket of the wallet for a minute, and never more than a few lookups in flight at once, so
    // chat can never be a flood of indexer queries.
    const now = this.now();
    const hit = this.badgeCache.get(`${c.wallet}|${room}`);
    if (hit && now - hit.at < 60_000) {
      c.badges.set(room, hit.v);
      return hit.v;
    }
    if (this.badgeLookups >= 8) return undefined;
    this.badgeLookups++;
    let out: ChatBadges | undefined;
    try {
      const stream = await this.o.indexer.streamFor(room).catch(() => undefined);
      const b: Badges | undefined = await this.o.indexer.badges(c.wallet, stream).catch(() => undefined);
      if (!b) return undefined;
      out = { holder: b.holder, resolver: b.resolver, creator: b.creator, coins: b.coins.map((x) => x.sym) };
    } finally {
      this.badgeLookups--;
    }
    c.badges.set(room, out);
    this.badgeCache.set(`${c.wallet}|${room}`, { at: now, v: out });
    if (this.badgeCache.size > 5000) this.badgeCache.delete(this.badgeCache.keys().next().value!);
    return out;
  }

  private async post(c: Conn, room: string, text: string, clientId?: string): Promise<void> {
    if (!c.wallet) return this.err(c, "sign in with your wallet to chat", { id: clientId });
    if (!c.rooms.has(room)) return this.err(c, "join the room first", { id: clientId });
    const t = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (!t) return this.err(c, "empty message", { id: clientId });
    if (t.length > this.o.maxLen) return this.err(c, `messages are at most ${this.o.maxLen} characters`, { id: clientId });
    const now = this.now();
    let b = this.buckets.get(c.wallet);
    if (!b) this.buckets.set(c.wallet, (b = new Bucket(this.o.burst, this.o.refillMs, now)));
    c.bucket ??= new Bucket(this.o.burst * 2, this.o.refillMs, now);
    let ib = this.ipBuckets.get(c.sock.ip);
    if (!ib) this.ipBuckets.set(c.sock.ip, (ib = new Bucket(this.o.burst * 10, this.o.refillMs / 2, now)));
    // Check without spending first, so a refusal by one bucket does not drain the others.
    if (![b, c.bucket, ib].every((x) => x.has(now))) return this.err(c, "slow down", { id: clientId, code: "rate" });
    b.take(now);
    c.bucket.take(now);
    ib.take(now);
    const key = `${c.wallet}|${room}|${t.toLowerCase()}`;
    const last = this.recent.get(key);
    if (last && now - last < 15_000) return this.err(c, "you just said that", { id: clientId, code: "repeat" });
    this.recent.set(key, now);
    if (this.recent.size > 10_000) for (const [k, at] of this.recent) if (now - at > 15_000) this.recent.delete(k);
    this.evict(this.buckets, now);
    this.evict(this.ipBuckets, now);

    const v = await this.o.moderator.check(t, room, c.wallet);
    if (v.action !== "show") {
      c.sock.send(JSON.stringify({ type: v.action === "hide" ? "hidden" : "held", room, id: clientId ?? null }));
      this.o.log("chat line not shown", { room, wallet: c.wallet, action: v.action, source: v.source });
      return;
    }
    const badges = await this.badgesFor(c, room);
    this.publish({ type: "msg", room, id: `m${++this.seq}`, clientId: clientId ?? null, wallet: c.wallet, who: short(c.wallet), text: t, badges: badges ?? null, at: now });
  }

  /** Bounds a bucket table by dropping idle (full) buckets, then the oldest ones: never everyone at once. */
  private evict(m: Map<string, Bucket>, now: number): void {
    if (m.size <= 50_000) return;
    for (const [k, b] of m) {
      if (m.size <= 40_000) return;
      if (b.has(now) && b.tokens + (now - b.at) / b.refillMs >= b.cap) m.delete(k);
    }
    for (const k of m.keys()) {
      if (m.size <= 40_000) return;
      m.delete(k);
    }
  }

  /** Sends a line to everyone in its room (chat, call placed, Bridge event, system notice). */
  publish(line: Line): void {
    const set = this.rooms.get(line.room);
    if (!set) return;
    const msg = JSON.stringify(line);
    for (const c of set) c.sock.send(msg);
  }

  presence(): Record<string, number> {
    return Object.fromEntries([...this.rooms].map(([r, s]) => [r, s.size]));
  }

  get socketCount(): number {
    return this.conns.size;
  }
}
