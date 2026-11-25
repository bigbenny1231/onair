/**
 * Grade F cross-check feed: the creator's own signed scoreboard, recorded per call at verdict time.
 *
 * The relay already carries the creator's feed-key-signed game events (the Bridge). Two of them hold a scoreboard: Rocket League
 * `match_end` (score: [blue, orange]) and CS2 `round_end` / `match_end` (ct, t). For every Bridge settle the relay keeps the LATEST
 * such event received before the settle's own decision event (seq below the settle seq), with the Bridge's signature, and posts
 * it to the indexer (POST /v1/feed-values, internal token). The indexer parses the numbers out of the signed message itself and
 * verifies the signature under the key that signed the on-chain settle, so the relay is not trusted for the value. The agents'
 * FeedChecker then compares it with the scoreboard in the call's frame (crossCheckFeed): a disagreement drops the call to grade M.
 *
 * Games with no scoreboard event (Lichess) record nothing; their calls simply have no feed value and no cross-check.
 * The selection rule is the same as services/indexer/src/feed-score.ts (parseFeedEvent); both are tested on one fixture.
 */
import { decodeEventMessage, kindName } from "@onair/bridge/src/protocol.ts";

export interface ScoreEvent { seq: number; msg: string; sig: string }

const GAMES = ["lichess", "rocket-league", "cs2"];
const MAX_SCORES = 8;

/** True for a score-bearing event: RL match_end with a score pair, CS2 round_end / match_end with ct and t. */
export function isScoreEvent(msg: Uint8Array): boolean {
  try {
    const e = decodeEventMessage(msg);
    const kind = kindName(e.kind);
    const game = GAMES[e.game];
    const p = JSON.parse(e.payload) as Record<string, unknown>;
    const int = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 1000;
    if (game === "rocket-league" && kind === "match_end") return Array.isArray(p.score) && p.score.length === 2 && int(p.score[0]) && int(p.score[1]);
    if (game === "cs2" && (kind === "round_end" || kind === "match_end")) return int(p.ct) && int(p.t);
    return false;
  } catch {
    return false;
  }
}

/** Keeps the newest score events (a resumed session resends an event with the same bytes: same seq replaces itself). */
export function rememberScore(list: ScoreEvent[], ev: ScoreEvent): void {
  const i = list.findIndex((x) => x.seq === ev.seq);
  if (i >= 0) list[i] = ev;
  else list.push(ev);
  list.sort((a, b) => a.seq - b.seq);
  while (list.length > MAX_SCORES) list.shift();
}

/**
 * The score event the settle at `settleSeq` stands on: the highest seq below it and ABOVE the call's own event (`callSeq`, the settle's first leaf). The lower
 * bound is the call opening: the previous match's final (an event from before the call was opened) is not this call's scoreboard, so an honest call is never
 * judged against it.
 */
export function scoreForSettle(list: ScoreEvent[], settleSeq: number, callSeq = -1): ScoreEvent | undefined {
  let best: ScoreEvent | undefined;
  for (const x of list) if (x.seq < settleSeq && x.seq > callSeq && (!best || x.seq > best.seq)) best = x;
  return best;
}
