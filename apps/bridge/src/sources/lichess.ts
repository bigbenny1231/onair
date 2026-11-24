/**
 * Lichess: the streamer's own games, read with the official Lichess API (https://lichess.org/api,
 * spec at https://github.com/lichess-org/api) and a personal API token the streamer makes on
 * https://lichess.org/account/oauth/token. The Bridge only reads:
 *
 *  - GET /api/account                  who the token belongs to (no scope needed)
 *  - GET /api/stream/event             NDJSON gameStart / gameFinish for that user (scope challenge:read, read only)
 *  - GET /api/account/playing          fallback poll when the token has no scope at all
 *  - GET /api/stream/game/{id}         NDJSON: a game description, then one line per move
 *                                      ({fen, lm, wc, bc}), then the final description (public, no token)
 *
 * The public move stream is "delayed by 3 moves" (Lichess anti-cheat rule, see the spec's
 * api-stream-game-id.yaml): the line for ply k arrives when ply k+3 is played. The mapper uses that to date
 * each move (`tMs` = arrival of the line 3 plies earlier) and to hold back the watermark, so a 30 s window is
 * only judged once every move played inside it has arrived.
 */
import { Chess, type Move } from "chess.js";
import { mapStatus, ndjsonLines, statusRecord, type FeedEvent, type GameSource, type Mapper, type RawRecord, type SourceHooks, type SourceStatus } from "./source.ts";

/* ---------------- mapper ---------------- */

export interface LichessMapperOptions {
  /** plies the public move stream lags behind the board (3 per the Lichess spec; 0 for an undelayed feed) */
  delayPlies?: number;
  /** lowercase Lichess user id of the streamer, when known up front */
  userId?: string;
}

const VOID_STATUSES = new Set(["aborted", "noStart", "unknownFinish", "cheat"]);
const LIVE_STATUSES = new Set(["created", "started"]);

interface GameState {
  id: string;
  chess: Chess;
  color: "white" | "black" | null;
  ply: number; // plies on the board
  startPly: number; // ply at which this Bridge joined the stream
  recv: Map<number, number>; // ply -> arrival time of its line
  descAtMs: number;
  ended: boolean; // game_end emitted
  streamDone: boolean; // final description seen: every move is in
}

interface GameDesc {
  id: string;
  initialFen?: string;
  fen?: string;
  turns?: number;
  status?: { name?: string } | string;
  winner?: "white" | "black";
  players?: { white?: { user?: { id?: string; name?: string } }; black?: { user?: { id?: string; name?: string } } };
  speed?: string;
  rated?: boolean;
  lastMove?: string;
}

const statusName = (s: GameDesc["status"]): string => (typeof s === "string" ? s : (s?.name ?? "started"));

function queens(c: Chess): number {
  let n = 0;
  for (const row of c.board()) for (const sq of row) if (sq?.type === "q") n++;
  return n;
}

const boardPart = (fen: string): string => fen.split(" ")[0] ?? "";

export class LichessMapper implements Mapper {
  readonly game = "lichess" as const;
  readonly options: Record<string, unknown>;
  private delay: number;
  private userId: string | null;
  private colors = new Map<string, "white" | "black">();
  private cur: GameState | null = null;
  private lastAt = 0;

  constructor(o: LichessMapperOptions = {}) {
    this.delay = o.delayPlies ?? 3;
    this.userId = o.userId?.toLowerCase() ?? null;
    this.options = { delayPlies: this.delay, userId: this.userId ?? undefined };
  }

  watermark(): number {
    const g = this.cur;
    if (!g || g.streamDone || this.delay === 0) return this.lastAt;
    const k = g.ply + 1 - this.delay;
    const t = g.recv.get(k);
    if (t !== undefined) return t;
    // fewer than `delay` lines since joining: moves before joining are not individually known
    return Math.min(g.descAtMs, this.lastAt);
  }

  map(r: RawRecord): FeedEvent[] {
    this.lastAt = Math.max(this.lastAt, r.atMs);
    if (r.ch === "status") return [mapStatus(r)];
    if (r.ch === "account") {
      const a = JSON.parse(r.data) as { id: string };
      this.userId = a.id.toLowerCase();
      return [];
    }
    if (r.ch === "event" || r.ch === "playing") return this.onUserEvent(r);
    if (r.ch.startsWith("game:")) return this.onGameLine(r.ch.slice(5), r);
    return [];
  }

  private onUserEvent(r: RawRecord): FeedEvent[] {
    const e = JSON.parse(r.data) as { type?: string; game?: { gameId?: string; id?: string; color?: "white" | "black"; status?: { name?: string }; winner?: "white" | "black" } };
    const gid = e.game?.gameId ?? e.game?.id;
    if (!gid) return [];
    if (e.game?.color) this.colors.set(gid, e.game.color);
    if (e.type === "gameFinish") {
      const g = this.cur;
      if (g && g.id === gid && !g.ended) return [this.endEvent(g, r.atMs, statusName(e.game?.status), e.game?.winner)];
      if (!g || g.id !== gid) {
        // a game we never streamed: report the end so "until game end" calls do not hang
        return [{ kind: "game_end", atMs: r.atMs, payload: { gameId: gid, status: statusName(e.game?.status), winner: e.game?.winner ?? null, color: e.game?.color ?? null, result: "void", ply: null, unstreamed: true } }];
      }
    }
    return [];
  }

  private newGame(d: GameDesc, atMs: number): { g: GameState; ev: FeedEvent } {
    const c = new Chess(d.initialFen && d.initialFen !== "startpos" ? d.initialFen : undefined);
    const turns = d.turns ?? 0;
    if (d.fen && turns > 0) c.load(d.fen);
    let color = this.colors.get(d.id) ?? null;
    const wid = d.players?.white?.user?.id?.toLowerCase();
    const bid = d.players?.black?.user?.id?.toLowerCase();
    if (this.userId) color = wid === this.userId ? "white" : bid === this.userId ? "black" : color;
    const g: GameState = { id: d.id, chess: c, color, ply: turns, startPly: turns, recv: new Map(), descAtMs: atMs, ended: false, streamDone: false };
    const ev: FeedEvent = {
      kind: "game_start",
      atMs,
      payload: { gameId: d.id, color, white: d.players?.white?.user?.name ?? null, black: d.players?.black?.user?.name ?? null, speed: d.speed ?? null, rated: d.rated ?? null, ply: turns, queens: queens(c), fen: c.fen() },
    };
    return { g, ev };
  }

  private endEvent(g: GameState, atMs: number, status: string, winner: "white" | "black" | undefined): FeedEvent {
    g.ended = true;
    const result = VOID_STATUSES.has(status) || !g.color ? "void" : !winner ? "draw" : winner === g.color ? "win" : "loss";
    return { kind: "game_end", atMs, payload: { gameId: g.id, status, winner: winner ?? null, color: g.color, result, ply: g.ply } };
  }

  private onGameLine(gid: string, r: RawRecord): FeedEvent[] {
    const line = JSON.parse(r.data) as GameDesc & { lm?: string; wc?: number; bc?: number };
    const out: FeedEvent[] = [];
    if (typeof line.id === "string") {
      // a game description: first line of a stream (new game or reconnect) or the final one
      let g = this.cur;
      if (!g || g.id !== line.id) {
        const n = this.newGame(line, r.atMs);
        this.cur = g = n.g;
        out.push(n.ev);
      } else if (line.fen && (line.turns ?? g.ply) !== g.ply && LIVE_STATUSES.has(statusName(line.status))) {
        // reconnected mid-game: jump to the position the stream reports
        g.chess.load(line.fen);
        out.push({ kind: "resync", atMs: r.atMs, payload: { gameId: g.id, fromPly: g.ply, toPly: line.turns ?? g.ply, fen: line.fen } });
        g.ply = line.turns ?? g.ply;
        g.startPly = g.ply;
        g.recv.clear();
        g.descAtMs = r.atMs;
      }
      const st = statusName(line.status);
      if (!LIVE_STATUSES.has(st)) {
        g.streamDone = true;
        if (!g.ended) out.push(this.endEvent(g, r.atMs, st, line.winner));
      }
      return out;
    }
    const g = this.cur;
    if (!g || g.id !== gid || typeof line.fen !== "string") return out;
    if (!line.lm) return out; // the starting position line
    let mv: Move | null = null;
    try {
      mv = g.chess.move({ from: line.lm.slice(0, 2), to: line.lm.slice(2, 4), promotion: line.lm.length > 4 ? line.lm[4] : undefined });
    } catch {
      mv = null;
    }
    if (!mv || boardPart(g.chess.fen()) !== boardPart(line.fen)) {
      // a line we cannot follow (missed lines): take the stream's position, report a resync, do not guess captures
      const from = g.ply;
      try {
        g.chess.load(line.fen);
      } catch {
        return [...out, { kind: "resync", atMs: r.atMs, payload: { gameId: g.id, fromPly: from, toPly: null, fen: line.fen, error: "unreadable position" } }];
      }
      g.ply = (g.chess.moveNumber() - 1) * 2 + (g.chess.turn() === "b" ? 1 : 0);
      g.startPly = g.ply;
      g.recv.clear();
      g.descAtMs = r.atMs;
      return [...out, { kind: "resync", atMs: r.atMs, payload: { gameId: g.id, fromPly: from, toPly: g.ply, fen: line.fen } }];
    }
    g.ply += 1;
    g.recv.set(g.ply, r.atMs);
    const k = g.ply - this.delay;
    const tMs = this.delay === 0 ? r.atMs : k > g.startPly ? g.recv.get(k) : undefined;
    const color = mv.color === "w" ? "white" : "black";
    const by = !g.color ? null : color === g.color ? "streamer" : "opponent";
    const check = g.chess.inCheck();
    const mate = g.chess.isCheckmate();
    const q = queens(g.chess);
    const payload: Record<string, unknown> = {
      gameId: g.id,
      ply: g.ply,
      uci: line.lm,
      san: mv.san,
      color,
      by,
      capture: mv.captured ?? null,
      check,
      mate,
      promotion: mv.promotion ?? null,
      castle: mv.flags.includes("k") ? "king" : mv.flags.includes("q") ? "queen" : null,
      queens: q,
      wc: line.wc ?? null,
      bc: line.bc ?? null,
    };
    // the first plies after joining a delayed stream cannot be dated: judges treat their time as unknown
    const undated = tMs === undefined ? { undated: true } : {};
    out.push({ kind: "move", atMs: r.atMs, tMs, payload: { ...payload, ...undated } });
    if (mv.captured) out.push({ kind: "capture", atMs: r.atMs, tMs, payload: { gameId: g.id, ply: g.ply, color, by, piece: mv.captured, queens: q, ...undated } });
    if (check) out.push({ kind: "check", atMs: r.atMs, tMs, payload: { gameId: g.id, ply: g.ply, color, by, mate, ...undated } });
    return out;
  }
}

/* ---------------- source ---------------- */

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; body: AsyncIterable<Uint8Array> | null; json(): Promise<unknown> }>;

export interface LichessSourceOptions {
  token?: string;
  /** public mode when there is no token: poll this user's status (the token is the normal path) */
  username?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  pollMs?: number;
  reconnectMs?: number;
}

export class LichessSource implements GameSource {
  readonly game = "lichess" as const;
  private o: Required<Omit<LichessSourceOptions, "token" | "username" | "fetchImpl">> & LichessSourceOptions;
  private h: SourceHooks | null = null;
  private ac = new AbortController();
  private st: SourceStatus = { state: "idle", detail: "not started" };
  private user: { id: string; username: string } | null = null;
  private streaming = new Set<string>();
  private finished = new Set<string>();
  private loops: Promise<void>[] = [];

  constructor(o: LichessSourceOptions) {
    this.o = { baseUrl: "https://lichess.org", pollMs: 3000, reconnectMs: 2000, ...o };
    if (!o.token && !o.username) throw new Error("Lichess needs a personal API token (or a username for public mode)");
  }

  status(): SourceStatus {
    return { ...this.st, info: { user: this.user?.username ?? this.o.username ?? null, games: [...this.streaming] } };
  }

  private get fetch(): FetchLike {
    return this.o.fetchImpl ?? (fetch as unknown as FetchLike);
  }

  private auth(): Record<string, string> {
    return this.o.token ? { Authorization: `Bearer ${this.o.token}`, Accept: "application/x-ndjson" } : { Accept: "application/x-ndjson" };
  }

  private emit(ch: string, data: string): void {
    this.h?.raw({ atMs: this.h.now(), ch, data });
  }

  private setState(state: SourceStatus["state"], detail: string, record = true): void {
    const changed = this.st.state !== state;
    this.st = { state, detail };
    if (record && changed && (state === "up" || state === "down") && this.h) this.h.raw(statusRecord(this.h.now(), state, detail));
  }

  async start(h: SourceHooks): Promise<void> {
    this.h = h;
    this.setState("connecting", "reading account", false);
    if (this.o.token) {
      const res = await this.fetch(`${this.o.baseUrl}/api/account`, { headers: { Authorization: `Bearer ${this.o.token}` }, signal: this.ac.signal });
      if (!res.ok) {
        this.setState("down", `Lichess refused the token (HTTP ${res.status})`, false);
        throw new Error(`Lichess refused the token (HTTP ${res.status}). Make a new one at https://lichess.org/account/oauth/token`);
      }
      const a = (await res.json()) as { id: string; username: string };
      this.user = { id: a.id, username: a.username };
      this.emit("account", JSON.stringify({ id: a.id, username: a.username }));
      h.log(`[lichess] signed in as ${a.username}`);
      this.loops.push(this.eventLoop());
    } else {
      this.user = { id: this.o.username!.toLowerCase(), username: this.o.username! };
      this.emit("account", JSON.stringify(this.user));
      this.loops.push(this.publicPollLoop());
    }
  }

  async stop(): Promise<void> {
    this.ac.abort();
    await Promise.allSettled(this.loops);
    this.setState("idle", "stopped", false);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      this.ac.signal.addEventListener("abort", () => (clearTimeout(t), res()), { once: true });
    });
  }

  /** /api/stream/event, falling back to polling /api/account/playing when the token lacks challenge:read. */
  private async eventLoop(): Promise<void> {
    while (!this.ac.signal.aborted) {
      try {
        const res = await this.fetch(`${this.o.baseUrl}/api/stream/event`, { headers: this.auth(), signal: this.ac.signal });
        if (res.status === 401 || res.status === 403) {
          this.h?.log("[lichess] token has no challenge:read scope; polling /api/account/playing instead");
          return await this.playingPollLoop();
        }
        if (!res.ok || !res.body) throw new Error(`event stream HTTP ${res.status}`);
        this.setState("up", "watching for games");
        for await (const line of ndjsonLines(res.body)) {
          const e = JSON.parse(line) as { type?: string; game?: { gameId?: string } };
          if (e.type !== "gameStart" && e.type !== "gameFinish") continue; // challenges are not game events
          this.emit("event", line);
          const gid = e.game?.gameId;
          if (e.type === "gameStart" && gid) this.openGame(gid);
          if (e.type === "gameFinish" && gid) this.finished.add(gid);
        }
        if (!this.ac.signal.aborted) throw new Error("event stream closed");
      } catch (err) {
        if (this.ac.signal.aborted) return;
        this.setState("down", (err as Error).message);
        await this.sleep(this.o.reconnectMs);
      }
    }
  }

  private async playingPollLoop(): Promise<void> {
    while (!this.ac.signal.aborted) {
      try {
        const res = await this.fetch(`${this.o.baseUrl}/api/account/playing?nb=3`, { headers: { Authorization: `Bearer ${this.o.token}` }, signal: this.ac.signal });
        if (!res.ok) throw new Error(`playing HTTP ${res.status}`);
        const j = (await res.json()) as { nowPlaying?: { gameId: string; color: string; speed?: string }[] };
        this.setState("up", "polling for games");
        for (const g of j.nowPlaying ?? []) {
          if (g.speed === "correspondence" || this.streaming.has(g.gameId) || this.finished.has(g.gameId)) continue;
          this.emit("playing", JSON.stringify({ type: "gameStart", game: { gameId: g.gameId, color: g.color } }));
          this.openGame(g.gameId);
        }
      } catch (err) {
        if (this.ac.signal.aborted) return;
        this.setState("down", (err as Error).message);
      }
      await this.sleep(this.o.pollMs);
    }
  }

  private async publicPollLoop(): Promise<void> {
    while (!this.ac.signal.aborted) {
      try {
        const res = await this.fetch(`${this.o.baseUrl}/api/users/status?ids=${encodeURIComponent(this.user!.id)}&withGameIds=true`, { signal: this.ac.signal });
        if (!res.ok) throw new Error(`users/status HTTP ${res.status}`);
        const j = (await res.json()) as { id: string; playingId?: string }[];
        this.setState("up", "polling public status");
        const gid = j[0]?.playingId;
        if (gid && !this.streaming.has(gid) && !this.finished.has(gid)) {
          this.emit("playing", JSON.stringify({ type: "gameStart", game: { gameId: gid } }));
          this.openGame(gid);
        }
      } catch (err) {
        if (this.ac.signal.aborted) return;
        this.setState("down", (err as Error).message);
      }
      await this.sleep(this.o.pollMs);
    }
  }

  private openGame(gid: string): void {
    if (this.streaming.has(gid)) return;
    this.streaming.add(gid);
    this.loops.push(this.gameLoop(gid));
  }

  /** /api/stream/game/{id} until the final description arrives; reconnects mid-game. */
  private async gameLoop(gid: string): Promise<void> {
    try {
      while (!this.ac.signal.aborted) {
        let done = false;
        try {
          const res = await this.fetch(`${this.o.baseUrl}/api/stream/game/${encodeURIComponent(gid)}`, { headers: { Accept: "application/x-ndjson" }, signal: this.ac.signal });
          if (res.status === 429) throw new Error("Lichess: too many game streams from this IP");
          if (!res.ok || !res.body) throw new Error(`game stream HTTP ${res.status}`);
          this.setState("up", `streaming game ${gid}`);
          for await (const line of ndjsonLines(res.body)) {
            this.emit(`game:${gid}`, line);
            const d = JSON.parse(line) as GameDesc;
            if (typeof d.id === "string" && !LIVE_STATUSES.has(statusName(d.status))) done = true;
          }
        } catch (err) {
          if (this.ac.signal.aborted) return;
          this.setState("down", (err as Error).message);
        }
        if (done) {
          this.finished.add(gid);
          return;
        }
        if (this.ac.signal.aborted) return;
        this.setState("down", `game ${gid} stream closed before the end`);
        await this.sleep(this.o.reconnectMs);
      }
    } finally {
      this.streaming.delete(gid);
    }
  }
}
