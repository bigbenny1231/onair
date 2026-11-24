/**
 * Writes test/fixtures/lichess-game.ndjson: a recorded-shape /api/stream/game/{id} stream (description, start
 * line, one {fen, lm, wc, bc} line per move, final description) for a bullet game where PixelMarrow (white)
 * trades queens, gives and takes checks, then flags. The FENs come from chess.js, so they are real positions.
 * Usage: node scripts/make-lichess-fixture.ts
 */
import { writeFileSync } from "node:fs";
import { Chess } from "chess.js";

const moves = ["e2e4", "d7d5", "e4d5", "d8d5", "b1c3", "d5e5", "d1e2", "e5e2", "f1e2", "g8f6", "g1f3", "c8g4", "e1g1", "e7e6", "d2d4", "f8d6", "c1g5", "b8d7", "f1e1", "e8c8"];
const c = new Chess();
const players = { white: { user: { name: "PixelMarrow", id: "pixelmarrow" }, rating: 2210 }, black: { user: { name: "Rookbreaker", id: "rookbreaker" }, rating: 2187 } };
const base = { id: "bgFx7Kq2", variant: { key: "standard", name: "Standard", short: "Std" }, speed: "bullet", perf: "bullet", rated: true, initialFen: "startpos", source: "pool", createdAt: 1795521600000, players };
const lines: unknown[] = [{ ...base, fen: c.fen(), player: "white", turns: 0, startedAtTurn: 0, status: { id: 20, name: "started" } }, { fen: c.fen(), wc: 60, bc: 60 }];
let wc = 60;
let bc = 60;
for (const m of moves) {
  const white = c.turn() === "w";
  c.move({ from: m.slice(0, 2), to: m.slice(2, 4), promotion: m[4] });
  if (white) wc -= 3;
  else bc -= 2;
  lines.push({ fen: c.fen(), lm: m, wc, bc });
}
lines.push({ ...base, fen: c.fen(), turns: moves.length, startedAtTurn: 0, lastMove: moves.at(-1), status: { id: 35, name: "outoftime" }, winner: "black" });
writeFileSync(new URL("../test/fixtures/lichess-game.ndjson", import.meta.url), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
console.log(`wrote ${lines.length} lines`);
