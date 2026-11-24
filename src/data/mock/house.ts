/**
 * House channels (decision 17): Botball, Engine Room and Higher or Lower Live. In production the house runner on Onair's
 * own box runs these sims and signs a checkpoint every 2 s; viewers draw its WebSocket tick feed. Here the same
 * deterministic sims run in the browser. A window's seed is fixed only at lock (call id + drand round), so nobody can
 * know how a window plays out before calls close, and "Verify replay" re-runs the window from its seed.
 */
import type { BotballTick, ChessTick, CoachCard, HouseTick, ReplayBundle, ShowTick, Side } from "../types";
import { fnv, rng, sha256Hex } from "../math";
import { Emitter } from "./util";

export const TICK_MS = 100;
export const WINDOW_TICKS = 300; // 30 s at 10 Hz
const CHECKPOINT_EVERY = 20; // 2 s

/* ---------------- Botball ---------------- */
const CARDS = ["Press", "Overload left", "Overload right", "Park the bus", "Counter", "Long ball"] as const;
const REASONS: Record<(typeof CARDS)[number], string> = {
  "Press": "Their keeper is slow off the line",
  "Overload left": "Their right back keeps drifting inside",
  "Overload right": "Space opens on the far wing",
  "Park the bus": "Protect the lead, hit on the break",
  "Counter": "They commit everyone forward",
  "Long ball": "Their back line is high",
};
export function coachPick(seed: number): CoachCard[] {
  const r = rng(seed ^ 0x9e3779b9);
  const red = CARDS[Math.floor(r() * CARDS.length)], blue = CARDS[Math.floor(r() * CARDS.length)];
  return [{ team: "red", coach: "Coach Ember", card: red, reason: REASONS[red] }, { team: "blue", coach: "Coach Tide", card: blue, reason: REASONS[blue] }];
}

interface Ball { x: number; y: number; vx: number; vy: number }
interface BotState { ball: Ball; cars: { team: "red" | "blue"; x: number; y: number; a: number }[]; score: { red: number; blue: number }; t: number }
function botStart(score = { red: 0, blue: 0 }): BotState {
  return { ball: { x: 0.5, y: 0.5, vx: 0, vy: 0 }, t: 0, score: { ...score },
    cars: [{ team: "red", x: 0.3, y: 0.35, a: 0 }, { team: "red", x: 0.3, y: 0.65, a: 0 }, { team: "blue", x: 0.7, y: 0.35, a: Math.PI }, { team: "blue", x: 0.7, y: 0.65, a: Math.PI }] };
}
/** One 100 ms physics step. Red attacks the right goal, Blue the left. Cards bias kick power and aim. */
function botStep(s: BotState, r: () => number, cards: CoachCard[], events: { t: number; what: string }[], scoring = true) {
  const card = (team: "red" | "blue") => cards.find((c) => c.team === team)?.card ?? "Press";
  for (const c of s.cars) {
    const press = card(c.team) === "Press" ? 1.25 : card(c.team) === "Park the bus" ? 0.8 : 1;
    const home = c.team === "red" ? 0.12 : 0.88;
    const defend = card(c.team) === "Park the bus" && (c.team === "red" ? s.ball.x > 0.55 : s.ball.x < 0.45);
    const tx = defend ? home : s.ball.x + (r() - 0.5) * 0.06, ty = defend ? 0.5 + (c.y - 0.5) * 0.5 : s.ball.y + (r() - 0.5) * 0.06;
    const dx = tx - c.x, dy = ty - c.y, d = Math.hypot(dx, dy) || 1;
    const sp = 0.011 * press * (0.8 + r() * 0.4);
    c.x += (dx / d) * Math.min(sp, d); c.y += (dy / d) * Math.min(sp, d); c.a = Math.atan2(dy, dx);
    if (Math.hypot(s.ball.x - c.x, s.ball.y - c.y) < 0.03) {
      const gx = c.team === "red" ? 1 : 0;
      const aimY = card(c.team) === "Overload left" ? 0.42 : card(c.team) === "Overload right" ? 0.58 : 0.5;
      const ax = gx - c.x, ay = aimY + (r() - 0.5) * 0.5 - c.y, ad = Math.hypot(ax, ay) || 1;
      const power = 0.022 * (card(c.team) === "Long ball" ? 1.3 : 1) * (0.7 + r() * 0.6);
      s.ball.vx = (ax / ad) * power; s.ball.vy = (ay / ad) * power;
    }
  }
  s.ball.x += s.ball.vx; s.ball.y += s.ball.vy; s.ball.vx *= 0.975; s.ball.vy *= 0.975;
  if (s.ball.y < 0.03 || s.ball.y > 0.97) { s.ball.vy *= -0.9; s.ball.y = Math.min(0.97, Math.max(0.03, s.ball.y)); }
  const inMouth = s.ball.y > 0.36 && s.ball.y < 0.64;
  if (s.ball.x > 0.985 || s.ball.x < 0.015) {
    if (inMouth && scoring) {
      const team = s.ball.x > 0.5 ? "red" : "blue";
      s.score[team] += 1; events.push({ t: s.t, what: `goal:${team}` });
      const keep = s.score; Object.assign(s, botStart(keep)); s.t = events[events.length - 1].t;
    } else { s.ball.vx *= -0.8; s.ball.x = Math.min(0.985, Math.max(0.015, s.ball.x)); }
  }
  s.t += 1;
}
const botTick = (s: BotState): BotballTick => ({ kind: "botball", t: s.t, ball: [s.ball.x, s.ball.y], cars: s.cars.map((c) => ({ ...c })), score: { ...s.score } });

/* ---------------- Engine Room ---------------- */
const START = "rnbqkbnrpppppppp................................PPPPPPPPRNBQKBNR".split("").map((c) => (c === "." ? "" : c));
interface ChessState { board: string[]; evalCp: number; moveNo: number; t: number; lastMove?: [number, number]; illegal: { white: number; black: number } }
function chessStep(s: ChessState, r: () => number, events: { t: number; what: string }[]) {
  s.t += 1;
  if (s.t % CHECKPOINT_EVERY !== 0) return; // about a move every 2 s
  const white = s.moveNo % 2 === 0;
  const mine = s.board.map((p, i) => (p && (p === p.toUpperCase()) === white && p.toLowerCase() !== "k" ? i : -1)).filter((i) => i >= 0);
  if (!mine.length) { s.board = START.slice(); return; }
  const from = mine[Math.floor(r() * mine.length)];
  const dirs = [-9, -8, -7, -1, 1, 7, 8, 9, -16, 16, -17, -15, 15, 17];
  const to = Math.max(0, Math.min(63, from + dirs[Math.floor(r() * dirs.length)]));
  const target = s.board[to];
  if (target && (target === target.toUpperCase()) === white) return;
  if (target && target.toLowerCase() === "k") return;
  if (target) events.push({ t: s.t, what: `capture:${white ? "white" : "black"}` });
  s.board[to] = s.board[from]; s.board[from] = ""; s.lastMove = [from, to];
  const swing = r() < 0.12 ? (r() - 0.5) * 520 : (r() - 0.5) * 70;
  if (Math.abs(swing) >= 150) events.push({ t: s.t, what: "blunder" });
  if (r() < 0.14) events.push({ t: s.t, what: `check:${white ? "white" : "black"}` });
  s.evalCp = Math.max(-900, Math.min(900, s.evalCp + swing)); s.moveNo += 1;
  if (s.moveNo > 120) Object.assign(s, { board: START.slice(), evalCp: 20, moveNo: 0 });
}
const chessTick = (s: ChessState): ChessTick => ({ kind: "chess", t: s.t, board: s.board.slice(), lastMove: s.lastMove, evalCp: Math.round(s.evalCp), moveNo: s.moveNo, white: "Claude Haiku 5.5", black: "Stockfish, depth 12", illegal: { ...s.illegal } });

/* ---------------- Higher or Lower ---------------- */
/** Committed pack: the answer for each prompt was salted and hashed before air (Grade C). */
export const packAnswer = (question: string): Side => (fnv(`pack-212:${question}`) % 100 < 52 ? "YES" : "NO");
const showValue = (q: string) => { const m = q.match(/\$?[\d.,]+\s?(M|km)?|Denver/); return m ? m[0] : ""; };

/* ---------------- window sims (shared by the live feed and Verify replay) ---------------- */
type Renderer = "botball" | "chess" | "show";
export interface WindowResult { events: { t: number; what: string }[]; checkpoints: string[]; ticks: HouseTick[] }
const prior = new Map<string, unknown>(); // last state per stream, so windows continue the match

export function runWindow(renderer: Renderer, seed: number, cards: CoachCard[], from?: unknown): WindowResult {
  const r = rng(seed); const events: { t: number; what: string }[] = []; const checkpoints: string[] = []; const ticks: HouseTick[] = [];
  if (renderer === "botball") {
    const s = botStart((from as BotState | undefined)?.score);
    for (let i = 0; i < WINDOW_TICKS; i++) { botStep(s, r, cards, events); const tk = botTick(s); ticks.push(tk); if ((i + 1) % CHECKPOINT_EVERY === 0) checkpoints.push(fnv(JSON.stringify(tk)).toString(16).padStart(8, "0")); }
  } else if (renderer === "chess") {
    const f = from as ChessState | undefined;
    const s: ChessState = f ? { ...f, board: f.board.slice(), t: 0, illegal: { ...f.illegal } } : { board: START.slice(), evalCp: 20, moveNo: 0, t: 0, illegal: { white: 0, black: 0 } };
    for (let i = 0; i < WINDOW_TICKS; i++) { chessStep(s, r, events); const tk = chessTick(s); ticks.push(tk); if ((i + 1) % CHECKPOINT_EVERY === 0) checkpoints.push(fnv(JSON.stringify(tk)).toString(16).padStart(8, "0")); }
  } else {
    for (let i = 0; i < WINDOW_TICKS; i += CHECKPOINT_EVERY) checkpoints.push(fnv(`${seed}:${i}`).toString(16).padStart(8, "0"));
  }
  return { events, checkpoints, ticks };
}
export function finalState(renderer: Renderer, w: WindowResult): unknown {
  const last = w.ticks[w.ticks.length - 1];
  if (!last) return undefined;
  if (renderer === "botball") { const b = last as BotballTick; return botStart(b.score); }
  if (renderer === "chess") { const c = last as ChessTick; return { board: c.board, evalCp: c.evalCp, moveNo: c.moveNo, t: 0, lastMove: c.lastMove, illegal: c.illegal } satisfies ChessState; }
  return undefined;
}

/** How each house question settles from the window's own events. */
export function houseOutcome(renderer: Renderer, question: string, w: WindowResult, cards: CoachCard[]): Side {
  const has = (p: string) => w.events.some((e) => e.what.startsWith(p));
  const q = question.toLowerCase();
  if (renderer === "show") return packAnswer(question);
  if (renderer === "botball") {
    if (q.includes("blue concedes")) return has("goal:red") ? "YES" : "NO";
    if (q.includes("press card")) return cards.find((c) => c.team === "red")?.card === "Press" && has("goal:red") ? "YES" : "NO";
    return has("goal:") ? "YES" : "NO";
  }
  if (q.includes("blunder")) return has("blunder") ? "YES" : "NO";
  if (q.includes("check")) return has("check:") ? "YES" : "NO";
  if (q.includes("capture")) return has("capture:white") ? "YES" : "NO";
  return has("capture:") ? "YES" : "NO";
}

/* ---------------- live tick feed ---------------- */
interface Live { renderer: Renderer; em: Emitter<HouseTick>; coachEm: Emitter<CoachCard[]>; cards: CoachCard[]; free?: { s: unknown; r: () => number }; window?: { ticks: HouseTick[]; i: number }; show: { prompt: string; value: string; revealed?: Side; chain: number } }
const live = new Map<string, Live>();
export function registerHouse(streamId: string, renderer: Renderer) {
  if (live.has(streamId)) return;
  const seed = fnv(streamId);
  live.set(streamId, { renderer, em: new Emitter(), coachEm: new Emitter(), cards: coachPick(seed), free: { s: renderer === "botball" ? botStart() : renderer === "chess" ? { board: START.slice(), evalCp: 20, moveNo: 0, t: 0, illegal: { white: 0, black: 2 } } : undefined, r: rng(seed) }, show: { prompt: "", value: "", chain: 0 } });
}
/** Call opened: coaches pick their cards (shown before lock) and free play continues. */
export function houseOpen(streamId: string, callId: string, question: string) {
  const l = live.get(streamId); if (!l) return;
  l.cards = coachPick(fnv(callId)); l.coachEm.emit(l.cards);
  l.window = undefined; l.free = { s: prior.get(streamId) ?? l.free?.s, r: rng(fnv(`free:${callId}`)) };
  l.show = { ...l.show, prompt: question, value: showValue(question), revealed: undefined };
}
/** Window starts (drand round landed): run the window from its seed and play it out on the feed. */
export function houseWindow(streamId: string, seed: number) {
  const l = live.get(streamId); if (!l) return undefined;
  const src = prior.get(streamId) ?? l.free?.s;
  const from: unknown = src ? structuredClone(src) : undefined;
  const w = runWindow(l.renderer, seed, l.cards, from);
  l.window = { ticks: w.ticks, i: 0 };
  const fin = finalState(l.renderer, w); if (fin) prior.set(streamId, fin);
  return { w, cards: l.cards, from };
}
export function houseReveal(streamId: string, outcome: Side) {
  const l = live.get(streamId); if (!l || l.renderer !== "show") return;
  l.show = { ...l.show, revealed: outcome, chain: outcome === "YES" ? l.show.chain + 1 : 0 };
}
setInterval(() => {
  for (const l of live.values()) {
    if (!l.em.size) continue;
    let tk: HouseTick | undefined;
    if (l.renderer === "show") tk = { kind: "show", t: Date.now(), ...l.show } satisfies ShowTick;
    else if (l.window && l.window.i < l.window.ticks.length) tk = l.window.ticks[l.window.i++];
    else if (l.free?.s) {
      if (l.renderer === "botball") { const s = l.free.s as BotState; botStep(s, l.free.r, l.cards, [], false); tk = botTick(s); }
      else { const s = l.free.s as ChessState; chessStep(s, l.free.r, []); tk = chessTick(s); }
    }
    if (tk) l.em.emit(tk);
  }
}, TICK_MS);

export const houseFeed = {
  subscribe(streamId: string, cb: (t: HouseTick) => void) { const l = live.get(streamId); return l ? l.em.on(cb) : () => {}; },
  coaches: (streamId: string) => live.get(streamId)?.cards ?? [],
  subscribeCoaches(streamId: string, cb: (c: CoachCard[]) => void) { const l = live.get(streamId); return l ? l.coachEm.on(cb) : () => {}; },
};

/* ---------------- replay bundles ---------------- */
const bundles = new Map<string, ReplayBundle & { renderer: Renderer; cards: CoachCard[]; from?: unknown }>();
export async function storeBundle(o: { callId: string; streamId: string; renderer: Renderer; seed: number; drandRound: number; cards: CoachCard[]; from?: unknown; w: WindowResult }) {
  const stateHash = await sha256Hex(o.w.checkpoints.join(":"));
  bundles.set(o.callId, { callId: o.callId, streamId: o.streamId, seed: o.seed, drandRound: o.drandRound, checkpoints: o.w.checkpoints, stateHash, events: o.w.events, renderer: o.renderer, cards: o.cards, from: o.from });
  return stateHash;
}
export const getBundle = (callId: string): ReplayBundle | undefined => { const b = bundles.get(callId); return b && { callId: b.callId, streamId: b.streamId, seed: b.seed, drandRound: b.drandRound, checkpoints: b.checkpoints, stateHash: b.stateHash, events: b.events }; };
export async function verifyBundle(b: ReplayBundle) {
  const full = bundles.get(b.callId);
  if (!full) return { ok: false, hash: "" };
  const w = runWindow(full.renderer, b.seed, full.cards, full.from);
  const hash = await sha256Hex(w.checkpoints.join(":"));
  return { ok: hash === b.stateHash, hash };
}
