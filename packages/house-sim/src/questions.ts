/**
 * Committed question tables for the sim channels. Each window's question is drawn by a public rule
 * (previous window's entropy and the window id), never by the house's choice, and every entry's
 * measured base rate sits between 30% and 60% (see scripts/calibrate.ts and calibration.ts).
 * The table's hash is part of the house config root posted before air.
 */
import { ByteWriter, sha256 } from "./bytes.ts";
import type { BotballStats } from "./botball/sim.ts";
import type { ChessStats } from "./chess/sim.ts";

export type BotballPredicate =
  | { p: "anyGoal" }
  | { p: "teamGoal"; team: 0 | 1 }
  | { p: "teamShots"; team: 0 | 1; n: number }
  | { p: "totalShots"; n: number }
  | { p: "morePossession"; team: 0 | 1 }
  | { p: "halfTicks"; half: 0 | 1; ticks: number };

export type EnginePredicate =
  | { p: "check" }
  | { p: "checks"; n: number }
  | { p: "captures"; n: number }
  | { p: "pieceCapture"; color: 0 | 1 }
  | { p: "blunder" }
  | { p: "evalToward"; color: 0 | 1; cp: number }
  | { p: "castle" };

export interface QuestionDef<P> {
  id: number;
  text: string;
  pred: P;
}

/** Botball. Red attacks right, Blue attacks left. 60 ticks = 1 s. */
export const BOTBALL_QUESTIONS: QuestionDef<BotballPredicate>[] = [
  { id: 101, text: "Goal in the next 30 s?", pred: { p: "anyGoal" } },
  { id: 102, text: "Blue concedes in the next 30 s?", pred: { p: "teamGoal", team: 0 } },
  { id: 103, text: "Red concedes in the next 30 s?", pred: { p: "teamGoal", team: 1 } },
  { id: 104, text: "Red takes 6 or more shots in the next 30 s?", pred: { p: "teamShots", team: 0, n: 6 } },
  { id: 105, text: "Blue takes 6 or more shots in the next 30 s?", pred: { p: "teamShots", team: 1, n: 6 } },
  { id: 106, text: "Red has more of the ball in the next 30 s?", pred: { p: "morePossession", team: 0 } },
  { id: 107, text: "Ball spends 16 s or more in Blue's half?", pred: { p: "halfTicks", half: 1, ticks: 960 } },
  { id: 108, text: "13 or more shots in the next 30 s?", pred: { p: "totalShots", n: 13 } },
];

/** Engine Room. Eval swing questions are judged by the fixed-node stockfish.wasm judge. */
export const ENGINE_QUESTIONS: QuestionDef<EnginePredicate>[] = [
  { id: 201, text: "Two or more checks in the next 30 s?", pred: { p: "checks", n: 2 } },
  { id: 202, text: "Three or more captures in the next 30 s?", pred: { p: "captures", n: 3 } },
  { id: 203, text: "White captures a piece (not a pawn) in the next 30 s?", pred: { p: "pieceCapture", color: 0 } },
  { id: 204, text: "Black captures a piece (not a pawn) in the next 30 s?", pred: { p: "pieceCapture", color: 1 } },
  { id: 205, text: "Does the eval move half a pawn or more toward White in the next 30 s?", pred: { p: "evalToward", color: 0, cp: 50 } },
  { id: 206, text: "Does the eval move half a pawn or more toward Black in the next 30 s?", pred: { p: "evalToward", color: 1, cp: 50 } },
  { id: 207, text: "A blunder (eval swing of 1.5 pawns or more) in the next 30 s?", pred: { p: "blunder" } },
];

export function evalBotball(pred: BotballPredicate, d: BotballStats): boolean {
  switch (pred.p) {
    case "anyGoal":
      return d.goals[0] + d.goals[1] >= 1;
    case "teamGoal":
      return d.goals[pred.team] >= 1;
    case "teamShots":
      return d.shots[pred.team] >= pred.n;
    case "totalShots":
      return d.shots[0] + d.shots[1] >= pred.n;
    case "morePossession":
      return d.possession[pred.team] > d.possession[pred.team === 0 ? 1 : 0];
    case "halfTicks":
      return d.half[pred.half] >= pred.ticks;
  }
}

export interface EngineWindowFacts {
  delta: ChessStats;
  evalStart: number;
  evalEnd: number;
}

export function evalEngine(pred: EnginePredicate, f: EngineWindowFacts): boolean {
  const d = f.delta;
  switch (pred.p) {
    case "check":
      return d.checks >= 1;
    case "checks":
      return d.checks >= pred.n;
    case "captures":
      return d.captures >= pred.n;
    case "pieceCapture":
      return d.pieceCaptures[pred.color] >= 1;
    case "blunder":
      return d.blunders >= 1;
    case "evalToward": {
      const move = f.evalEnd - f.evalStart;
      return pred.color === 0 ? move >= pred.cp : -move >= pred.cp;
    }
    case "castle":
      return d.castles >= 1;
  }
}

/**
 * Public draw rule: index = u32le(sha256("ONAIR/HOUSE/QPICK/v1" || u64 windowId || prevEntropy)) mod n.
 * prevEntropy is the previous settled window's entropy (32 zero bytes when there is none).
 */
export function pickQuestionIndex(n: number, windowId: number, prevEntropy: Uint8Array | null): number {
  const h = sha256(new ByteWriter().ascii("ONAIR/HOUSE/QPICK/v1").u64(windowId).bytes(prevEntropy ?? new Uint8Array(32), 32).finish());
  return new DataView(h.buffer, h.byteOffset, 4).getUint32(0, true) % n;
}

export function tableHash(table: QuestionDef<unknown>[]): Uint8Array {
  const w = new ByteWriter().ascii("ONAIR/HOUSE/QTABLE/v1").u16(table.length);
  for (const q of table) w.u16(q.id).str16(q.text).str16(JSON.stringify(q.pred));
  return sha256(w.finish());
}

export function findQuestion<P>(table: QuestionDef<P>[], id: number): QuestionDef<P> | undefined {
  return table.find((q) => q.id === id);
}
