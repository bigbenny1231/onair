import { Chess } from "chess.js";
import { sha256Hex } from "./canonical.js";

/**
 * P4-01: the gateway is the only source of truth for what it signs. The request's own `legalMoves`, `side` and `gameId` are not trusted:
 * the legal moves are derived here from the FEN (chess.js, the same library the house sim uses), the FEN must be the canonical one of a real
 * position, and the move list must replay from the standard start to exactly that FEN.
 */
export class PositionError extends Error {}

export interface Position {
  fen: string;
  side: "white" | "black";
  /** Legal UCI moves at the FEN, sorted. */
  legal: string[];
  /** The verified game so far (UCI), replayed from the standard start position. */
  history: string[];
  positionHash: string;
  historyHash: string;
}

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const MAX_HISTORY = 1000;

export function analysePosition(fen: unknown, history: unknown, side?: unknown): Position {
  if (typeof fen !== "string" || fen.length < 10 || fen.length > 100) throw new PositionError("fen is required");
  if (history === undefined) history = [];
  if (!Array.isArray(history) || history.length > MAX_HISTORY || history.some((m) => typeof m !== "string" || !UCI.test(m))) throw new PositionError(`history must be at most ${MAX_HISTORY} UCI moves`);
  let board: Chess;
  try {
    board = new Chess(fen);
  } catch {
    throw new PositionError("fen is not a legal chess position");
  }
  if (board.fen() !== fen) throw new PositionError("fen is not in canonical form");
  const replay = new Chess();
  for (const m of history as string[]) {
    try {
      replay.move({ from: m.slice(0, 2), to: m.slice(2, 4), ...(m.length === 5 ? { promotion: m[4] } : {}) });
    } catch {
      throw new PositionError(`history move ${m} is not legal`);
    }
  }
  if (replay.fen() !== fen) throw new PositionError("history does not replay to the position");
  const turn = board.turn() === "w" ? "white" : "black";
  if (side !== undefined && side !== turn) throw new PositionError(`it is ${turn} to move`);
  const legal = board.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? "")).sort();
  if (legal.length === 0) throw new PositionError("the position has no legal move");
  return { fen, side: turn, legal, history: history as string[], positionHash: sha256Hex(fen), historyHash: sha256Hex((history as string[]).join(" ")) };
}
