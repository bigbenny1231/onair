/** Play-by-play from templates. Variant choice is a pure function of the event, so lines replay too. */
import { CARDS } from "./botball/cards.ts";
import { TEAM_NAMES, type BotballEvent } from "./botball/sim.ts";
import type { ChessEvent } from "./chess/sim.ts";

const pick = (opts: string[], seed: number) => opts[Math.abs(seed) % opts.length]!;
const carName = (i: number) => `${TEAM_NAMES[i < 2 ? 0 : 1]} ${i % 2 === 0 ? "9" : "4"}`;

export function botballLine(e: BotballEvent): string | null {
  switch (e.kind) {
    case "goal":
      return pick(
        [
          `GOAL! ${carName(e.car)} finishes it. ${TEAM_NAMES[0]} ${e.score[0]}, ${TEAM_NAMES[1]} ${e.score[1]}.`,
          `${TEAM_NAMES[e.team]} score! ${carName(e.car)} buries it. ${e.score[0]} to ${e.score[1]}.`,
          `It's in! ${carName(e.car)} with the strike. Score: ${e.score[0]}-${e.score[1]}.`,
        ],
        e.tick,
      );
    case "shot":
      return e.distance >= 14
        ? pick([`${carName(e.car)} tries it from ${e.distance} metres!`, `Long range from ${carName(e.car)}!`], e.tick)
        : pick([`${carName(e.car)} shoots!`, `Chance for ${TEAM_NAMES[e.team]}, ${carName(e.car)} lets fly.`, `${carName(e.car)} gets a shot away.`], e.tick);
    case "kickoff":
      return pick(["Kickoff.", "We're back underway.", "Ball's in the middle, here we go."], e.tick);
    case "free":
      return "Ball pinned, the referee frees it.";
    case "card":
      return `${TEAM_NAMES[e.team]} play ${CARDS[e.card].label}.`;
    case "clear":
      return null;
  }
}

const PIECE: Record<string, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
const pawns = (cp: number) => (cp / 100).toFixed(1);

export function chessLine(e: ChessEvent): string | null {
  if (e.kind === "game_start") return `Game ${e.gameNo}: ${e.white} (White) against ${e.black} (Black).`;
  if (e.kind === "game_end") return `Game ${e.gameNo} over, ${e.result} by ${e.reason}.`;
  const p = e.ply;
  const side = p.color === "w" ? "White" : "Black";
  if (p.mate) return `${p.san}. Checkmate! ${p.player} wins.`;
  if (p.blunder) return pick([`${p.san}?? A blunder from ${p.player}. Eval swings to ${pawns(p.evalAfter)}.`, `${p.san}, and that's a big mistake. ${pawns(p.evalBefore)} to ${pawns(p.evalAfter)}.`], p.tick);
  if (p.capture && p.capture !== "p") return `${p.san}: ${side} takes the ${PIECE[p.capture]}.`;
  if (p.check) return pick([`${p.san}, check.`, `${p.san}! ${side} gives check.`], p.tick);
  if (p.castle) return `${p.san}, ${side} castles.`;
  if (p.promotion) return `${p.san}, a new queen for ${side}.`;
  return null;
}
