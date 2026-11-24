/**
 * Coaches pick one tactic card per Botball window during the open phase. The scripted coach is a
 * pure function of the public match state, so it doubles as the fallback whenever the AI coach
 * misses its 2 s deadline, and as the coach for good once the monthly AI cap is reached.
 */
import { ByteWriter, sha256 } from "./bytes.ts";
import { CARD_IDS, CARDS, type CardId } from "./botball/cards.ts";
import type { BotballStats } from "./botball/sim.ts";

export interface CoachContext {
  team: 0 | 1;
  windowId: number;
  score: [number, number];
  /** Cards in play right now. */
  cards: [CardId, CardId];
  /** Cumulative match stats so far (public). */
  stats: BotballStats;
  /** Seconds of match played. */
  matchSeconds: number;
}

export interface CoachPick {
  card: CardId;
  reason: string;
  source: "scripted" | "ai";
}

export interface Coach {
  readonly name: string;
  pick(ctx: CoachContext): Promise<CoachPick>;
}

export const COACH_PERSONAS: [{ name: string; style: string }, { name: string; style: string }] = [
  { name: "Coach Ember", style: "Aggressive. Prefers pressing high and overloading a flank; only parks the bus to protect a two-goal lead." },
  { name: "Coach Tide", style: "Patient. Prefers counters and long balls; presses only when chasing the game late." },
];

/** Frozen prompt for the AI coach (its hash is part of the house config root). */
export function coachPrompt(team: 0 | 1): string {
  const p = COACH_PERSONAS[team];
  return [
    `You are ${p.name}, coach of the ${team === 0 ? "Red" : "Blue"} team in Botball, a robot car soccer match.`,
    `Style: ${p.style}`,
    `Pick exactly one tactic card for the next 30 seconds from: ${CARD_IDS.join(", ")}.`,
    `Reply with JSON only: {"card": "<card id>", "reason": "<one short sentence for viewers, under 90 characters>"}.`,
  ].join("\n");
}

export class ScriptedCoach implements Coach {
  readonly name: string;
  readonly team: 0 | 1;

  constructor(team: 0 | 1) {
    this.team = team;
    this.name = `${COACH_PERSONAS[team].name} (scripted)`;
  }

  async pick(ctx: CoachContext): Promise<CoachPick> {
    return scriptedPick(ctx);
  }
}

export function scriptedPick(ctx: CoachContext): CoachPick {
  const me = ctx.team;
  const diff = ctx.score[me] - ctx.score[me === 0 ? 1 : 0];
  const h = sha256(new ByteWriter().ascii("ONAIR/HOUSE/COACH/v1").u8(me).u64(ctx.windowId).u16(ctx.score[0]).u16(ctx.score[1]).finish());
  const r = h[0]!;
  const ember = me === 0;
  let card: CardId;
  let reason: string;
  if (diff >= 2) {
    card = "park_the_bus";
    reason = `Two up. Shut the door and run the clock.`;
  } else if (diff <= -2) {
    card = r % 2 === 0 ? "press" : "long_ball";
    reason = card === "press" ? "Two down. Everyone forward, win it back high." : "Two down. Shoot on sight from anywhere.";
  } else if (diff === -1) {
    const opts: CardId[] = ember ? ["press", "overload_left", "overload_right"] : ["long_ball", "counter", "press"];
    card = opts[r % opts.length]!;
    reason = `One behind. ${CARDS[card].blurb}`;
  } else if (diff === 1) {
    const opts: CardId[] = ember ? ["counter", "press", "overload_left"] : ["counter", "park_the_bus", "long_ball"];
    card = opts[r % opts.length]!;
    reason = `Protect the lead. ${CARDS[card].blurb}`;
  } else {
    const opts: CardId[] = ember ? ["press", "overload_left", "overload_right", "long_ball"] : ["counter", "long_ball", "overload_left", "overload_right"];
    card = opts[r % opts.length]!;
    reason = `Level game. ${CARDS[card].blurb}`;
  }
  return { card, reason, source: "scripted" };
}
