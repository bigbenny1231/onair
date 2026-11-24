/**
 * Counter-Strike 2 game state integration (GSI). Built, but OFF by default: Clutch Hours (CS2) is a "bring
 * your own game" example that only switches on once cleared (plan decisions 2 and 10). Turn it on with
 * `--enable-cs2` or `"cs2": { "enabled": true }` in the config.
 *
 * Schema source: Valve, "Counter-Strike: Global Offensive Game State Integration"
 * https://developer.valvesoftware.com/wiki/Counter-Strike:_Global_Offensive_Game_State_Integration (CS2 keeps
 * the same format). The game POSTs JSON to the `uri` in `game/csgo/cfg/gamestate_integration_onair.cfg`:
 * `provider` (steamid of the local player, timestamp), `map` (phase warmup|live|intermission|gameover,
 * round, team_ct.score, team_t.score), `round` (phase freezetime|live|over, win_team CT|T, bomb
 * planted|exploded|defused), `player` (steamid, name, team, match_stats.kills), and `auth.token` from the cfg.
 * With `"heartbeat" "10"` the game posts at least every 10 s.
 */
import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { gapEvent, mapStatus, statusRecord, type FeedEvent, type GameSource, type Mapper, type RawRecord, type SourceHooks, type SourceStatus } from "./source.ts";

interface Gsi {
  provider?: { steamid?: string; timestamp?: number };
  map?: { phase?: string; round?: number; name?: string; team_ct?: { score?: number }; team_t?: { score?: number } };
  round?: { phase?: string; win_team?: "CT" | "T"; bomb?: string };
  player?: { steamid?: string; name?: string; team?: "CT" | "T"; match_stats?: { kills?: number } };
}

export interface Cs2MapperOptions {
  /** longer silence than this during a live map is a gap (heartbeat 10 s + slack) */
  maxGapMs?: number;
}

export class Cs2Mapper implements Mapper {
  readonly game = "cs2" as const;
  readonly options: Record<string, unknown>;
  private maxGap: number;
  private prev: Gsi = {};
  private kills: number | null = null;
  private team: "CT" | "T" | null = null;
  private lastAt = 0;

  constructor(o: Cs2MapperOptions = {}) {
    this.maxGap = o.maxGapMs ?? 15_000;
    this.options = { maxGapMs: this.maxGap };
  }

  watermark(): number {
    return this.lastAt;
  }

  map(r: RawRecord): FeedEvent[] {
    const out: FeedEvent[] = [];
    const live = this.prev.map?.phase === "live";
    if (live && this.lastAt > 0 && r.atMs - this.lastAt > this.maxGap) out.push(gapEvent(r.atMs, this.lastAt, r.atMs));
    this.lastAt = Math.max(this.lastAt, r.atMs);
    if (r.ch === "status") return [...out, mapStatus(r)];
    let g: Gsi;
    try {
      g = JSON.parse(r.data) as Gsi;
    } catch {
      return out;
    }
    const at = r.atMs;
    const p = this.prev;
    const mine = !!g.player?.steamid && g.player.steamid === g.provider?.steamid;
    if (mine && g.player?.team) this.team = g.player.team;
    const side = (t: string | undefined | null) => (!t || !this.team ? null : t === this.team ? "streamer" : "opponent");
    const roundNo = g.map?.round ?? null;

    if (g.map?.phase === "live" && (p.map?.phase === undefined || p.map.phase === "warmup")) out.push({ kind: "match_start", atMs: at, payload: { map: g.map?.name ?? null, joined: p.map?.phase === undefined } });
    if (g.round?.phase === "live" && p.round?.phase !== "live") out.push({ kind: "round_start", atMs: at, payload: { round: roundNo } });
    if (g.round?.phase === "over" && p.round?.phase !== "over" && g.round.win_team) out.push({ kind: "round_end", atMs: at, payload: { round: roundNo, winTeam: g.round.win_team, side: side(g.round.win_team), ct: g.map?.team_ct?.score ?? null, t: g.map?.team_t?.score ?? null } });
    const bomb = g.round?.bomb;
    if (bomb && bomb !== p.round?.bomb) {
      if (bomb === "planted") out.push({ kind: "bomb_planted", atMs: at, payload: { round: roundNo } });
      if (bomb === "defused") out.push({ kind: "bomb_defused", atMs: at, payload: { round: roundNo } });
      if (bomb === "exploded") out.push({ kind: "bomb_exploded", atMs: at, payload: { round: roundNo } });
    }
    if (mine) {
      const k = g.player?.match_stats?.kills;
      if (typeof k === "number") {
        if (this.kills !== null && k > this.kills) out.push({ kind: "kill", atMs: at, payload: { count: k - this.kills, total: k, team: this.team, round: roundNo } });
        this.kills = k;
      }
    }
    if (g.map?.phase === "gameover" && p.map?.phase !== "gameover") {
      const ct = g.map.team_ct?.score ?? 0;
      const t = g.map.team_t?.score ?? 0;
      const w = ct > t ? "CT" : t > ct ? "T" : null;
      out.push({ kind: "match_end", atMs: at, payload: { winTeam: w, side: side(w), ct, t, abandoned: false } });
      this.kills = null;
    }
    // keep the last known value of each block (GSI sends partial bodies)
    this.prev = { provider: g.provider ?? p.provider, map: g.map ?? p.map, round: g.round ?? p.round, player: g.player ?? p.player };
    return out;
  }
}

export interface Cs2SourceOptions {
  enabled: boolean;
  /** must equal `"auth" { "token" "..." }` in the GSI cfg file */
  authToken: string;
  port?: number;
  host?: string;
}

export class Cs2Source implements GameSource {
  readonly game = "cs2" as const;
  private o: Required<Cs2SourceOptions>;
  private server: Server | null = null;
  private st: SourceStatus = { state: "idle", detail: "not started" };
  private posts = 0;
  private rejected = 0;

  constructor(o: Cs2SourceOptions) {
    if (!o.enabled) throw new Error("CS2 game state integration is switched off until CS2 is cleared (use --enable-cs2 once it is)");
    if (!o.authToken || o.authToken.length < 16) throw new Error("CS2 needs an auth token of at least 16 characters (cs2.authToken), the same one as in the GSI cfg");
    this.o = { port: 3000, host: "127.0.0.1", ...o };
  }

  get port(): number {
    const a = this.server?.address();
    return typeof a === "object" && a ? a.port : this.o.port;
  }

  status(): SourceStatus {
    return { ...this.st, info: { url: `http://${this.o.host}:${this.port}/`, posts: this.posts, rejected: this.rejected } };
  }

  private tokenOk(t: unknown): boolean {
    if (typeof t !== "string") return false;
    const a = Buffer.from(t);
    const b = Buffer.from(this.o.authToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async start(h: SourceHooks): Promise<void> {
    let seen = false;
    this.server = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 1_000_000) req.destroy();
        else chunks.push(c);
      });
      req.on("end", () => {
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          res.writeHead(400).end();
          return;
        }
        if (!this.tokenOk((body.auth as { token?: unknown } | undefined)?.token)) {
          this.rejected++;
          res.writeHead(401).end();
          return;
        }
        delete body.auth; // never record the token
        this.posts++;
        if (!seen) {
          seen = true;
          this.st = { state: "up", detail: "receiving game state" };
          h.raw(statusRecord(h.now(), "up", "CS2 game state integration posting"));
        }
        h.raw({ atMs: h.now(), ch: "gsi", data: JSON.stringify(body) });
        res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      });
    });
    await new Promise<void>((res, rej) => {
      this.server!.once("error", rej);
      this.server!.listen(this.o.port, this.o.host, () => res());
    });
    this.st = { state: "connecting", detail: `waiting for CS2 on http://${this.o.host}:${this.port}/` };
    h.log(`[cs2] game state receiver on http://${this.o.host}:${this.port}/`);
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((res) => s.close(() => res()));
    this.st = { state: "idle", detail: "stopped" };
  }
}

/** The cfg file the streamer drops into game/csgo/cfg (printed by `onair-bridge cs2-cfg`). */
export function gsiConfigFile(port: number, token: string): string {
  return `"Onair Bridge"
{
 "uri" "http://127.0.0.1:${port}/"
 "timeout" "5.0"
 "buffer" "0.1"
 "throttle" "0.1"
 "heartbeat" "10.0"
 "auth"
 {
  "token" "${token}"
 }
 "data"
 {
  "provider" "1"
  "map" "1"
  "round" "1"
  "player_id" "1"
  "player_state" "1"
  "player_match_stats" "1"
 }
}
`;
}
