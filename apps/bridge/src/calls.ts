/**
 * Call templates the Bridge can settle from its own signed feed (Grade F), and the rules that judge them.
 *
 * A call arrives from the relay with its subject (the on-chain call, rung or market pubkey), mode, template
 * id, params and the 30 s watch window [watchAt, watchEndsAt] in unix ms. The Bridge signs a `call` event
 * when it accepts one, so the call itself is in the hash chain and in the evidence.
 *
 * Judging rules shared by every template:
 *  - YES as soon as a matching event happened inside the window (event time is `tMs` when the feed dates it,
 *    else the time the Bridge saw it).
 *  - VOID when the feed was down, gapped or resynced inside the window and no YES was seen, when nothing was
 *    being played when the window opened, or when the feed never caught up past the window end.
 *  - NO once the feed is known complete past the window end (the mapper's watermark) with no match.
 * "Until" templates (who wins this game / match / round) wait for the deciding end event instead.
 */
import type { FeedEvent } from "./sources/source.ts";
import type { GameId, Outcome } from "./protocol.ts";
import { OUTCOME } from "./protocol.ts";

export interface CallSpec {
  subject: string; // base58 pubkey
  mode: 0 | 1;
  template: string;
  params?: Record<string, unknown>;
  question?: string;
  watchAt: number;
  watchEndsAt: number;
}

export interface SeqEvent {
  seq: number;
  ev: FeedEvent;
}

export interface Decision {
  outcome: Outcome;
  reason: string;
  /** seqs of the events this decision rests on (the call event is added by the caller) */
  leaves: number[];
}

export interface JudgeContext {
  call: CallSpec;
  /** every game event of this session, in seq order (call/settle/cancel bookkeeping events excluded) */
  events: SeqEvent[];
  /** all events strictly before this time are known */
  watermark: number;
  now: number;
  /** how long past the window end to wait for a lagging feed before voiding */
  maxLagMs: number;
}

export interface Template {
  id: string;
  game: GameId;
  scope: "window" | "until";
  question: (p: Record<string, unknown>) => string;
  /** reject bad params at accept time */
  check?: (p: Record<string, unknown>) => string | null;
  decide: (ctx: JudgeContext) => Decision | null;
}

const t = (e: FeedEvent): number => e.tMs ?? e.atMs;
const P = (e: FeedEvent) => e.payload as Record<string, unknown>;

const yes = (reason: string, leaves: number[]): Decision => ({ outcome: OUTCOME.YES, reason, leaves });
const no = (reason: string, leaves: number[]): Decision => ({ outcome: OUTCOME.NO, reason, leaves });
const voided = (reason: string, leaves: number[]): Decision => ({ outcome: OUTCOME.VOID, reason, leaves });

/* ---------------- feed coverage ---------------- */

/** Intervals [from, to] in which the feed could not be trusted: down periods, gaps, resyncs. */
export function uncovered(events: SeqEvent[]): { from: number; to: number; seq: number }[] {
  const out: { from: number; to: number; seq: number }[] = [];
  let downAt: { at: number; seq: number } | null = null;
  let everUp = false;
  for (const { seq, ev } of events) {
    if (ev.kind === "status") {
      const s = P(ev).state;
      if (s === "down" && !downAt) downAt = { at: ev.atMs, seq };
      else if (s === "up") {
        everUp = true;
        if (downAt) out.push({ from: downAt.at, to: ev.atMs, seq: downAt.seq });
        downAt = null;
      } else if (s === "gap") out.push({ from: Number(P(ev).fromMs), to: Number(P(ev).toMs), seq });
    } else if (ev.kind === "resync") out.push({ from: ev.atMs - 1, to: ev.atMs, seq });
  }
  if (downAt) out.push({ from: downAt.at, to: Number.POSITIVE_INFINITY, seq: downAt.seq });
  if (!everUp) out.unshift({ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY, seq: -1 });
  return out;
}

const overlaps = (i: { from: number; to: number }, a: number, b: number): boolean => i.from <= b && i.to >= a;

/* ---------------- game activity ---------------- */

const START: Record<GameId, string[]> = { lichess: ["game_start"], "rocket-league": ["match_start", "round_start"], cs2: ["match_start", "round_start"] };
const END: Record<GameId, string[]> = { lichess: ["game_end"], "rocket-league": ["match_end"], cs2: ["match_end"] };

/** The start event of the game/match in progress at time `a`, if any. */
function activeAt(game: GameId, events: SeqEvent[], a: number): SeqEvent | null {
  let cur: SeqEvent | null = null;
  for (const se of events) {
    if (t(se.ev) > a) break;
    if (START[game].includes(se.ev.kind)) cur = cur && START[game].includes(cur.ev.kind) && se.ev.kind === "round_start" ? cur : se;
    else if (END[game].includes(se.ev.kind)) cur = null;
  }
  return cur;
}

/* ---------------- window template builder ---------------- */

type Match = (e: FeedEvent, p: Record<string, unknown>) => boolean | "unknown";

function windowTemplate(o: {
  id: string;
  game: GameId;
  question: (p: Record<string, unknown>) => string;
  check?: (p: Record<string, unknown>) => string | null;
  match: Match;
  /** extra rule before the window: return a VOID reason, or null */
  pre?: (events: SeqEvent[], a: number, p: Record<string, unknown>) => string | null;
  /** an end event inside the window settles NO early (nothing more can happen) */
  endsEarly?: boolean;
}): Template {
  return {
    id: o.id,
    game: o.game,
    scope: "window",
    question: o.question,
    check: o.check,
    decide: (ctx) => {
      const { watchAt: a, watchEndsAt: b } = ctx.call;
      const p = ctx.call.params ?? {};
      const inWin = ctx.events.filter((se) => t(se.ev) >= a && t(se.ev) <= b);
      const leaves = inWin.map((se) => se.seq);
      const start = activeAt(o.game, ctx.events, a);
      if (start) leaves.unshift(start.seq);
      let undated: SeqEvent | null = null;
      for (const se of inWin) {
        const m = o.match(se.ev, p);
        if (m === "unknown") return voided("the streamer's side is not known for this event", leaves);
        if (m && P(se.ev).undated === true) undated ??= se;
        else if (m) return yes(`${se.ev.kind} at seq ${se.seq}`, leaves);
      }
      // a matching event whose time is unknown (it arrived in the window but may have happened before it)
      if (undated && (ctx.watermark > b || ctx.now > b + ctx.maxLagMs)) return voided(`time of ${undated.ev.kind} at seq ${undated.seq} is not known`, leaves);
      if (undated) return null;
      const gaps = uncovered(ctx.events).filter((i) => overlaps(i, a, b));
      if (gaps.length > 0) {
        const g = gaps[0]!;
        if (g.seq >= 0 && !leaves.includes(g.seq)) leaves.push(g.seq);
        return ctx.watermark > b || g.to === Number.POSITIVE_INFINITY || ctx.now > b ? voided("feed down, gapped or resynced in the window", leaves.sort((x, y) => x - y)) : null;
      }
      if (!start) return ctx.watermark > a || ctx.now > a ? voided("nothing was being played when the window opened", leaves) : null;
      const pre = o.pre?.(ctx.events, a, p);
      if (pre) return voided(pre, leaves);
      if (o.endsEarly) {
        const end = inWin.find((se) => END[o.game].includes(se.ev.kind));
        if (end) return no(`${end.ev.kind} at seq ${end.seq} inside the window`, leaves);
      }
      if (ctx.watermark > b) return no("no matching event in the window", leaves);
      if (ctx.now > b + ctx.maxLagMs) return voided("the feed did not catch up past the window end", leaves);
      return null;
    },
  };
}

/* ---------------- side / team params ---------------- */

const BY = ["either", "streamer", "opponent"];
const checkBy = (p: Record<string, unknown>): string | null => (p.by === undefined || BY.includes(String(p.by)) ? null : `by must be one of ${BY.join(", ")}`);
function byMatch(e: FeedEvent, p: Record<string, unknown>): boolean | "unknown" {
  const want = (p.by as string | undefined) ?? "either";
  if (want === "either") return true;
  const by = P(e).by;
  if (by === null || by === undefined) return "unknown";
  return by === want;
}

/**
 * A call's question text must name every param that changes how it is judged: the chain holds only sha256(question), and
 * the Bridge pins a relay call to it by recomputing the text from template + params. Default values add nothing, so the
 * plain question every creator posts keeps its text.
 */
const byText = (p: Record<string, unknown>): string => (p.by !== undefined && p.by !== "either" ? ` by the ${String(p.by)}` : "");
const teamText = (p: Record<string, unknown>): string => (p.team !== undefined && p.team !== "any" ? ` (${String(p.team)} side)` : "");

const RL_TEAMS = ["any", "blue", "orange", "streamer", "opponent"];
const checkRlTeam = (p: Record<string, unknown>): string | null => (p.team === undefined || RL_TEAMS.includes(String(p.team)) ? null : `team must be one of ${RL_TEAMS.join(", ")}`);
function rlTeamMatch(e: FeedEvent, p: Record<string, unknown>): boolean | "unknown" {
  const want = (p.team as string | undefined) ?? "any";
  if (want === "any") return true;
  if (want === "blue" || want === "orange") return P(e).teamName === want;
  const side = P(e).side;
  if (side === null || side === undefined) return "unknown";
  return side === want;
}

/* ---------------- until template builder ---------------- */

function untilTemplate(o: {
  id: string;
  game: GameId;
  question: (p: Record<string, unknown>) => string;
  check?: (p: Record<string, unknown>) => string | null;
  endKinds: string[];
  /** needs a game/match in progress at the window start */
  needsActive: boolean;
  judge: (end: FeedEvent, p: Record<string, unknown>) => Decision["outcome"] | "unknown";
  maxMs: number;
}): Template {
  return {
    id: o.id,
    game: o.game,
    scope: "until",
    question: o.question,
    check: o.check,
    decide: (ctx) => {
      const a = ctx.call.watchAt;
      const p = ctx.call.params ?? {};
      const start = activeAt(o.game, ctx.events, a);
      const leaves: number[] = start ? [start.seq] : [];
      if (o.needsActive && !start) return ctx.watermark > a || ctx.now > a ? voided("nothing was being played when the window opened", leaves) : null;
      const end = ctx.events.find((se) => t(se.ev) >= a && o.endKinds.includes(se.ev.kind));
      if (!end) return ctx.now > a + o.maxMs ? voided("no result before the time limit", leaves) : null;
      const span = ctx.events.filter((se) => t(se.ev) >= a && se.seq <= end.seq && se.ev.kind !== "move").map((se) => se.seq);
      const all = [...new Set([...leaves, ...span, end.seq])].sort((x, y) => x - y);
      const r = o.judge(end.ev, p);
      if (r === "unknown") return voided("the streamer's side is not known for the result", all);
      return { outcome: r, reason: `${end.ev.kind} at seq ${end.seq}`, leaves: all };
    },
  };
}

/* ---------------- the templates ---------------- */

export const TEMPLATES: Template[] = [
  untilTemplate({
    id: "chess.win",
    game: "lichess",
    question: () => "Streamer wins this game?",
    endKinds: ["game_end"],
    needsActive: true,
    maxMs: 3 * 3600_000,
    judge: (e) => {
      const r = P(e).result;
      return r === "win" ? OUTCOME.YES : r === "loss" || r === "draw" ? OUTCOME.NO : OUTCOME.VOID;
    },
  }),
  windowTemplate({
    id: "chess.queens_off",
    game: "lichess",
    question: () => "Queens come off in the next 30 s?",
    match: (e) => e.kind === "move" && P(e).queens === 0,
    pre: (events, a) => {
      let q: number | null = null;
      for (const se of events) {
        if (t(se.ev) >= a) break;
        if (se.ev.kind === "move" || se.ev.kind === "game_start" || se.ev.kind === "capture") q = Number(P(se.ev).queens);
      }
      return q !== null && q < 2 ? "a queen was already off the board" : null;
    },
    endsEarly: true,
  }),
  windowTemplate({
    id: "chess.flag",
    game: "lichess",
    question: (p) => (p.who === "opponent" ? "Opponent flags in the next 30 s?" : p.who === "either" ? "Either player flags in the next 30 s?" : "Streamer flags in the next 30 s?"),
    check: (p) => (p.who === undefined || ["streamer", "opponent", "either"].includes(String(p.who)) ? null : "who must be streamer, opponent or either"),
    match: (e, p) => {
      if (e.kind !== "game_end" || P(e).status !== "outoftime") return false;
      const who = (p.who as string | undefined) ?? "streamer";
      const r = P(e).result;
      if (who === "either") return true;
      if (r !== "win" && r !== "loss") return "unknown";
      return who === "streamer" ? r === "loss" : r === "win";
    },
    endsEarly: true,
  }),
  windowTemplate({
    id: "chess.check",
    game: "lichess",
    question: (p) => `A check${byText(p)} in the next 30 s?`,
    check: checkBy,
    match: (e, p) => e.kind === "check" && byMatch(e, p),
    endsEarly: true,
  }),
  windowTemplate({
    id: "chess.capture",
    game: "lichess",
    question: (p) => `A${p.piece !== undefined ? ` ${String(p.piece)}` : ""} capture${byText(p)} in the next 30 s?`,
    check: checkBy,
    match: (e, p) => e.kind === "capture" && (p.piece === undefined || P(e).piece === p.piece) && byMatch(e, p),
    endsEarly: true,
  }),
  windowTemplate({
    id: "rl.goal",
    game: "rocket-league",
    question: (p) => `Goal${teamText(p)} in the next 30 s?`,
    check: checkRlTeam,
    match: (e, p) => e.kind === "goal" && rlTeamMatch(e, p),
    endsEarly: true,
  }),
  windowTemplate({
    id: "rl.save",
    game: "rocket-league",
    question: (p) => `A save${teamText(p)} in the next 30 s?`,
    check: checkRlTeam,
    match: (e, p) => e.kind === "save" && rlTeamMatch(e, p),
    endsEarly: true,
  }),
  windowTemplate({
    id: "rl.demo",
    game: "rocket-league",
    question: (p) => `A demolition${teamText(p)} in the next 30 s?`,
    check: checkRlTeam,
    match: (e, p) => e.kind === "demo" && rlTeamMatch(e, p),
    endsEarly: true,
  }),
  untilTemplate({
    id: "rl.match_win",
    game: "rocket-league",
    question: (p) => `${String(p.team ?? "streamer")} wins this match?`,
    check: (p) => (["blue", "orange", "streamer"].includes(String(p.team ?? "streamer")) ? null : "team must be blue, orange or streamer"),
    endKinds: ["match_end"],
    needsActive: true,
    maxMs: 30 * 60_000,
    judge: (e, p) => {
      if (P(e).abandoned) return OUTCOME.VOID;
      const want = String(p.team ?? "streamer");
      if (want === "streamer") return P(e).side === null ? "unknown" : P(e).side === "streamer" ? OUTCOME.YES : OUTCOME.NO;
      return P(e).teamName === want ? OUTCOME.YES : OUTCOME.NO;
    },
  }),
  untilTemplate({
    id: "cs2.round_win",
    game: "cs2",
    question: (p) => `${String(p.team ?? "streamer")} wins this round?`,
    check: (p) => (["CT", "T", "streamer"].includes(String(p.team ?? "streamer")) ? null : "team must be CT, T or streamer"),
    endKinds: ["round_end", "match_end"],
    needsActive: true,
    maxMs: 5 * 60_000,
    judge: (e, p) => {
      if (e.kind === "match_end") return OUTCOME.VOID;
      const want = String(p.team ?? "streamer");
      if (want === "streamer") return P(e).side === null ? "unknown" : P(e).side === "streamer" ? OUTCOME.YES : OUTCOME.NO;
      return P(e).winTeam === want ? OUTCOME.YES : OUTCOME.NO;
    },
  }),
  windowTemplate({
    id: "cs2.kill",
    game: "cs2",
    question: () => "Streamer gets a kill in the next 30 s?",
    match: (e) => e.kind === "kill",
    endsEarly: true,
  }),
  windowTemplate({
    id: "cs2.bomb_planted",
    game: "cs2",
    question: () => "Bomb planted in the next 30 s?",
    match: (e) => e.kind === "bomb_planted",
    endsEarly: true,
  }),
];

export const templateById = (id: string): Template | undefined => TEMPLATES.find((x) => x.id === id);

/** Check a call from the relay. Gives an error string, or null when the Bridge can settle it. */
export function validateCall(c: CallSpec, game: GameId, decodeSubject: (s: string) => Uint8Array): string | null {
  const tpl = templateById(c.template);
  if (!tpl) return `unknown template ${c.template}`;
  if (tpl.game !== game) return `template ${c.template} is for ${tpl.game}, this Bridge reads ${game}`;
  if (c.mode !== 0 && c.mode !== 1) return "mode must be 0 or 1";
  try {
    if (decodeSubject(c.subject).length !== 32) return "subject must be a 32-byte pubkey";
  } catch {
    return "subject must be a base58 pubkey";
  }
  if (!Number.isSafeInteger(c.watchAt) || !Number.isSafeInteger(c.watchEndsAt) || c.watchEndsAt <= c.watchAt) return "bad watch window";
  if (c.watchEndsAt - c.watchAt > 10 * 60_000) return "watch window longer than 10 minutes";
  return tpl.check?.(c.params ?? {}) ?? null;
}
