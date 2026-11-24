/**
 * Rocket League Stats API (shipped by Psyonix in 2025). Source of the schema used here:
 * https://www.rocketleague.com/en/developer/stats-api (read 2026-11-24).
 *
 *  - Enable it in `<Install Dir>\TAGame\Config\DefaultStatsAPI.ini` (or TAStatsAPI.ini), section
 *    `[TAGame.MatchStatsExporter_TA]`: `PacketSendRate` > 0 (UpdateState packets per second, max 120; 0 turns the
 *    API off), `WebPort` = 49124 (WebSocket, the default). Restart the game after editing.
 *  - Every message is `{ "Event": "<name>", "Data": { ... } }`. Some builds and community tools send Data as a
 *    JSON-encoded string, so both forms are read.
 *  - Events used: UpdateState (Players[] with Name, PrimaryId, TeamNum; Game with Teams[], TimeSeconds,
 *    bOvertime, bReplay, bHasWinner, Winner), MatchCreated, MatchInitialized, RoundStarted,
 *    GoalScored (Scorer, Assister, GoalSpeed, BallLastTouch), StatfeedEvent (EventName "Save", "EpicSave",
 *    "Demolish", "Shot", "Assist"; MainTarget, SecondaryTarget), MatchEnded (WinnerTeamNum), MatchDestroyed.
 *    TeamNum 0 = Blue, 1 = Orange.
 *
 * Rocket League is a "bring your own game" example that stays switched off on Onair until Epic says yes in
 * writing (plan decision 2). The Bridge only reads the local feed the game itself exposes.
 */
import WebSocket from "ws";
import { gapEvent, mapStatus, statusRecord, type FeedEvent, type GameSource, type Mapper, type RawRecord, type SourceHooks, type SourceStatus } from "./source.ts";

export interface RocketLeagueMapperOptions {
  /** the streamer's in-game name, to tag their team and their own goals and saves */
  playerName?: string;
  /** a longer silence than this inside a match is a gap (needs PacketSendRate >= 1) */
  maxGapMs?: number;
}

interface Target {
  Name?: string;
  Shortcut?: number;
  TeamNum?: number;
}

const TEAM_NAMES = ["blue", "orange"];

export class RocketLeagueMapper implements Mapper {
  readonly game = "rocket-league" as const;
  readonly options: Record<string, unknown>;
  private player: string | null;
  private maxGap: number;
  private inMatch = false;
  private ended = false;
  private replay = false;
  private streamerTeam: number | null = null;
  private score: [number, number] = [0, 0];
  private matchGuid: string | null = null;
  private lastAt = 0;

  constructor(o: RocketLeagueMapperOptions = {}) {
    this.player = o.playerName?.toLowerCase() ?? null;
    this.maxGap = o.maxGapMs ?? 3000;
    this.options = { playerName: o.playerName, maxGapMs: this.maxGap };
  }

  watermark(): number {
    return this.lastAt;
  }

  private teamTag(team: number | undefined): Record<string, unknown> {
    return {
      team: team ?? null,
      teamName: team === 0 || team === 1 ? TEAM_NAMES[team] : null,
      side: this.streamerTeam === null || team === undefined ? null : team === this.streamerTeam ? "streamer" : "opponent",
    };
  }

  private isStreamer(t: Target | undefined): boolean {
    return !!this.player && !!t?.Name && t.Name.toLowerCase() === this.player;
  }

  map(r: RawRecord): FeedEvent[] {
    const out: FeedEvent[] = [];
    if (this.inMatch && !this.ended && this.lastAt > 0 && r.atMs - this.lastAt > this.maxGap) out.push(gapEvent(r.atMs, this.lastAt, r.atMs));
    this.lastAt = Math.max(this.lastAt, r.atMs);
    if (r.ch === "status") {
      const s = mapStatus(r);
      out.push(s);
      return out;
    }
    let msg: { Event?: string; Data?: unknown };
    try {
      msg = JSON.parse(r.data) as { Event?: string; Data?: unknown };
    } catch {
      return out;
    }
    let d = msg.Data as Record<string, unknown> | string | undefined;
    if (typeof d === "string") {
      try {
        d = JSON.parse(d) as Record<string, unknown>;
      } catch {
        return out;
      }
    }
    const data = (d ?? {}) as Record<string, unknown>;
    const guid = (data.MatchGuid as string | undefined) ?? this.matchGuid ?? null;
    const at = r.atMs;
    switch (msg.Event) {
      case "UpdateState": {
        const game = data.Game as { bReplay?: boolean; Teams?: { TeamNum: number; Score: number }[] } | undefined;
        this.replay = !!game?.bReplay;
        for (const t of game?.Teams ?? []) if (t.TeamNum === 0 || t.TeamNum === 1) this.score[t.TeamNum] = t.Score;
        if (this.player) {
          const me = (data.Players as { Name?: string; TeamNum?: number }[] | undefined)?.find((p) => p.Name?.toLowerCase() === this.player);
          if (me && (me.TeamNum === 0 || me.TeamNum === 1)) this.streamerTeam = me.TeamNum;
        }
        const players = (data.Players as unknown[] | undefined)?.length ?? 0;
        if (!this.inMatch && !this.ended && players > 0 && !(data.Game as { bHasWinner?: boolean } | undefined)?.bHasWinner) {
          // the Bridge joined a match already under way
          this.inMatch = true;
          this.matchGuid = guid;
          out.push({ kind: "match_start", atMs: at, payload: { matchGuid: guid, joined: true } });
        }
        break;
      }
      case "MatchCreated":
      case "MatchInitialized":
        if (!this.inMatch) {
          this.inMatch = true;
          this.ended = false;
          this.score = [0, 0];
          this.matchGuid = guid;
          out.push({ kind: "match_start", atMs: at, payload: { matchGuid: guid, joined: false } });
        }
        break;
      case "RoundStarted":
        this.inMatch = true;
        out.push({ kind: "round_start", atMs: at, payload: { matchGuid: guid } });
        break;
      case "GoalScored": {
        if (this.replay) break;
        const s = data.Scorer as Target | undefined;
        const a = data.Assister as Target | undefined;
        out.push({
          kind: "goal",
          atMs: at,
          payload: { matchGuid: guid, ...this.teamTag(s?.TeamNum), scorer: s?.Name ?? null, assister: a?.Name ?? null, byStreamer: this.isStreamer(s), speed: (data.GoalSpeed as number | undefined) ?? null },
        });
        break;
      }
      case "StatfeedEvent": {
        if (this.replay) break;
        const name = String(data.EventName ?? "");
        const main = data.MainTarget as Target | undefined;
        const second = data.SecondaryTarget as Target | undefined;
        const base = { matchGuid: guid, ...this.teamTag(main?.TeamNum), player: main?.Name ?? null, byStreamer: this.isStreamer(main) };
        if (name === "Save" || name === "EpicSave") out.push({ kind: "save", atMs: at, payload: { ...base, epic: name === "EpicSave" } });
        else if (name === "Demolish" || name === "Demolition") out.push({ kind: "demo", atMs: at, payload: { ...base, victim: second?.Name ?? null, victimTeam: second?.TeamNum ?? null } });
        else if (name === "Shot") out.push({ kind: "shot", atMs: at, payload: base });
        else if (name === "Assist") out.push({ kind: "assist", atMs: at, payload: base });
        break;
      }
      case "MatchEnded": {
        const w = data.WinnerTeamNum as number | undefined;
        this.ended = true;
        this.inMatch = false;
        out.push({ kind: "match_end", atMs: at, payload: { matchGuid: guid, winnerTeam: w ?? null, ...this.teamTag(w), score: [...this.score], abandoned: false } });
        break;
      }
      case "MatchDestroyed":
        if (this.inMatch && !this.ended) out.push({ kind: "match_end", atMs: at, payload: { matchGuid: guid, winnerTeam: null, team: null, side: null, score: [...this.score], abandoned: true } });
        this.inMatch = false;
        this.ended = false;
        this.streamerTeam = null;
        break;
      default:
        break;
    }
    return out;
  }
}

export interface RocketLeagueSourceOptions {
  url?: string;
  reconnectMs?: number;
}

export class RocketLeagueSource implements GameSource {
  readonly game = "rocket-league" as const;
  private url: string;
  private reconnectMs: number;
  private ws: WebSocket | null = null;
  private h: SourceHooks | null = null;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private st: SourceStatus = { state: "idle", detail: "not started" };
  private messages = 0;

  constructor(o: RocketLeagueSourceOptions = {}) {
    this.url = o.url ?? "ws://127.0.0.1:49124";
    this.reconnectMs = o.reconnectMs ?? 2000;
  }

  status(): SourceStatus {
    return { ...this.st, info: { url: this.url, messages: this.messages } };
  }

  async start(h: SourceHooks): Promise<void> {
    this.h = h;
    this.connect();
  }

  private connect(): void {
    if (this.stopped || !this.h) return;
    const h = this.h;
    this.st = { state: "connecting", detail: `connecting to ${this.url}` };
    const ws = new WebSocket(this.url);
    this.ws = ws;
    let up = false;
    ws.on("open", () => {
      up = true;
      this.st = { state: "up", detail: "reading the Stats API" };
      h.raw(statusRecord(h.now(), "up", "connected to the Rocket League Stats API"));
      h.log(`[rocket-league] connected to ${this.url}`);
    });
    ws.on("message", (data) => {
      this.messages++;
      h.raw({ atMs: h.now(), ch: "ws", data: data.toString() });
    });
    ws.on("error", () => undefined);
    ws.on("close", () => {
      this.ws = null;
      if (up) h.raw(statusRecord(h.now(), "down", "Stats API connection closed"));
      if (this.stopped) return;
      this.st = { state: "down", detail: up ? "connection closed; retrying" : "Rocket League is not running or the Stats API is off; retrying" };
      this.timer = setTimeout(() => this.connect(), this.reconnectMs);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const ws = this.ws;
    if (ws && ws.readyState !== WebSocket.CLOSED) await new Promise<void>((res) => (ws.once("close", () => res()), ws.close()));
    this.st = { state: "idle", detail: "stopped" };
  }
}
