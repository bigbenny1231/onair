/**
 * One interface for every game feed. A source only reads its game and hands over raw records exactly as
 * received (one NDJSON line, one WebSocket message, one HTTP body), stamped with the Bridge clock. A
 * mapper turns raw records into Onair feed events. Mappers are pure and deterministic, so `verify --replay`
 * can re-run a recorded session's raw records and get the same events.
 */
import type { Log } from "../log.ts";
import type { GameId, Kind } from "../protocol.ts";

export interface RawRecord {
  atMs: number;
  /** e.g. "status", "event", "game:<id>", "ws", "gsi" */
  ch: string;
  data: string;
}

export interface FeedEvent {
  kind: Kind;
  /** when the Bridge saw it (Bridge clock, relay-corrected) */
  atMs: number;
  /** when it happened in the game, when the feed lets us tell (Lichess moves under the public stream delay) */
  tMs?: number;
  payload: Record<string, unknown>;
}

export type SourceState = "idle" | "connecting" | "up" | "down" | "disabled";

export interface SourceStatus {
  state: SourceState;
  detail: string;
  /** game-specific facts for the local UI (username, game id, match guid, ...) */
  info?: Record<string, unknown>;
}

export interface SourceHooks {
  raw(r: RawRecord): void;
  log: Log;
  now(): number;
}

export interface GameSource {
  readonly game: GameId;
  start(h: SourceHooks): Promise<void>;
  stop(): Promise<void>;
  status(): SourceStatus;
}

export interface Mapper {
  readonly game: GameId;
  map(r: RawRecord): FeedEvent[];
  /**
   * Events that happened before this time are all known (exclusive). Lichess under the public stream delay
   * lags behind the wall clock; other feeds are live, so it is the last record time.
   */
  watermark(): number;
  /** Options that a replay needs to rebuild the same mapper (recorded in the session header). */
  readonly options: Record<string, unknown>;
}

/** Helper: a status raw record (connect, disconnect) that every mapper turns into a `status` event. */
export const statusRecord = (atMs: number, state: "up" | "down", detail: string): RawRecord => ({ atMs, ch: "status", data: JSON.stringify({ state, detail }) });

export function mapStatus(r: RawRecord): FeedEvent {
  const s = JSON.parse(r.data) as { state: string; detail?: string };
  return { kind: "status", atMs: r.atMs, payload: { state: s.state, detail: s.detail ?? "" } };
}

/** A gap event, emitted by a mapper when the time between two records is longer than the feed allows. */
export const gapEvent = (atMs: number, fromMs: number, toMs: number): FeedEvent => ({ kind: "status", atMs, payload: { state: "gap", fromMs, toMs } });

/** Read an NDJSON byte stream line by line (keep-alive blank lines are skipped). */
export async function readNdjson(body: AsyncIterable<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  }
  const rest = (buf + dec.decode()).trim();
  if (rest) onLine(rest);
}
