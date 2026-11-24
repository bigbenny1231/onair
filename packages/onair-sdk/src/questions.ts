/**
 * Canonical question text of every Bridge-judged (Grade F) call template: ONE source of truth.
 *
 * The chain holds only sha256(question text). The Studio opens a Bridge call with the text built here; the Bridge pins
 * a relay call to the chain by rebuilding the same text from template + params and hashing it. So both sides must produce
 * the same bytes for the same (template, params), and a param must never change how a call is judged without changing
 * its text. This file is plain, erasable TypeScript with no imports so the Bridge (plain Node, no bundler) can run an
 * identical copy: apps/bridge/src/questions.ts is generated from this file by `node scripts/sync-questions.mjs`, and a
 * test in each package fails when the copies differ.
 *
 * Params are strict: only the listed keys, each a string from the listed values. Arrays, numbers, objects, extra keys and
 * unknown values are refused (RT-C-6), so different JSON values can never share one question text.
 */
export type QuestionGame = "lichess" | "rocket-league" | "cs2";
export interface QuestionTemplate {
  id: string;
  game: QuestionGame;
  /** What the Studio shows in its picker (the question with its defaults). */
  label: string;
  /** Allowed params: key to the values it may take (the first is the default when the key is left out). */
  params: Readonly<Record<string, readonly string[]>>;
  /** The question text for params already accepted by checkParams. */
  question(p: Readonly<Record<string, string>>): string;
}

const BY = ["either", "streamer", "opponent"] as const;
const RL_TEAMS = ["any", "blue", "orange", "streamer", "opponent"] as const;
const byText = (p: Readonly<Record<string, string>>): string => (p.by !== undefined && p.by !== "either" ? ` by the ${p.by}` : "");
const teamText = (p: Readonly<Record<string, string>>): string => (p.team !== undefined && p.team !== "any" ? ` (${p.team} side)` : "");

export const QUESTION_TEMPLATES: readonly QuestionTemplate[] = [
  { id: "chess.win", game: "lichess", label: "Streamer wins this game?", params: {}, question: () => "Streamer wins this game?" },
  { id: "chess.queens_off", game: "lichess", label: "Queens come off in the next 30 s?", params: {}, question: () => "Queens come off in the next 30 s?" },
  { id: "chess.flag", game: "lichess", label: "Streamer flags in the next 30 s?", params: { who: ["streamer", "opponent", "either"] },
    question: (p) => (p.who === "opponent" ? "Opponent flags in the next 30 s?" : p.who === "either" ? "Either player flags in the next 30 s?" : "Streamer flags in the next 30 s?") },
  { id: "chess.check", game: "lichess", label: "A check in the next 30 s?", params: { by: BY }, question: (p) => `A check${byText(p)} in the next 30 s?` },
  { id: "chess.capture", game: "lichess", label: "A capture in the next 30 s?", params: { by: BY, piece: ["p", "n", "b", "r", "q"] },
    question: (p) => `A${p.piece !== undefined ? ` ${p.piece}` : ""} capture${byText(p)} in the next 30 s?` },
  { id: "rl.goal", game: "rocket-league", label: "Goal in the next 30 s?", params: { team: RL_TEAMS }, question: (p) => `Goal${teamText(p)} in the next 30 s?` },
  { id: "rl.save", game: "rocket-league", label: "A save in the next 30 s?", params: { team: RL_TEAMS }, question: (p) => `A save${teamText(p)} in the next 30 s?` },
  { id: "rl.demo", game: "rocket-league", label: "A demolition in the next 30 s?", params: { team: RL_TEAMS }, question: (p) => `A demolition${teamText(p)} in the next 30 s?` },
  { id: "rl.match_win", game: "rocket-league", label: "Streamer wins this match?", params: { team: ["streamer", "blue", "orange"] }, question: (p) => `${p.team ?? "streamer"} wins this match?` },
  { id: "cs2.round_win", game: "cs2", label: "Streamer wins this round?", params: { team: ["streamer", "CT", "T"] }, question: (p) => `${p.team ?? "streamer"} wins this round?` },
  { id: "cs2.kill", game: "cs2", label: "Streamer gets a kill in the next 30 s?", params: {}, question: () => "Streamer gets a kill in the next 30 s?" },
  { id: "cs2.bomb_planted", game: "cs2", label: "Bomb planted in the next 30 s?", params: {}, question: () => "Bomb planted in the next 30 s?" },
];

export const questionTemplate = (id: string): QuestionTemplate | undefined => QUESTION_TEMPLATES.find((t) => t.id === id);

/** Strict param check: gives an error string, or null when `params` is a plain object of allowed string values. */
export function checkParams(id: string, params: unknown): string | null {
  const tpl = questionTemplate(id);
  if (!tpl) return `unknown template ${id}`;
  if (params === undefined || params === null) return null;
  if (typeof params !== "object" || Array.isArray(params)) return "params must be an object";
  const proto = Object.getPrototypeOf(params);
  if (proto !== Object.prototype && proto !== null) return "params must be a plain object";
  for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
    const allowed = Object.prototype.hasOwnProperty.call(tpl.params, k) ? tpl.params[k] : undefined;
    if (!allowed) return `${id} takes no param "${k}"`;
    if (typeof v !== "string" || !allowed.includes(v)) return `${k} must be one of ${allowed.join(", ")}`;
  }
  return null;
}

/** The canonical question text, or null for an unknown template or params that fail checkParams. */
export function canonicalQuestionText(id: string, params: unknown): string | null {
  if (checkParams(id, params) !== null) return null;
  return questionTemplate(id)!.question((params ?? {}) as Record<string, string>);
}
