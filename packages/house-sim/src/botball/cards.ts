/** The six Botball tactic cards. A coach plays one per window during the 12 s open phase. */
export const CARD_IDS = ["press", "overload_left", "overload_right", "park_the_bus", "counter", "long_ball"] as const;
export type CardId = (typeof CARD_IDS)[number];

export interface CardParams {
  id: CardId;
  label: string;
  /** One line for the coach strip. */
  blurb: string;
  /** Where the second car holds, as a fraction of the pitch length measured from its own goal line. */
  defenderLine: number;
  /** Where the striker waits when it is not chasing, as a fraction from its own goal line. */
  strikerRest: number;
  /** True when both cars chase the ball. */
  doublePress: boolean;
  /** Striker only charges once the ball crosses into the opponent's half. */
  waitsForBall: boolean;
  /** Lateral lane bias as a fraction of the half width (positive = the attacking team's left). */
  lane: number;
  /** Shots are taken inside this distance from the opponent's goal (metres). */
  shootRange: number;
  /** Ball speed after a kick (m/s). */
  kickSpeed: number;
  /** Aim spread multiplier (1 = normal). */
  spread: number;
  /** Top car speed (m/s). */
  topSpeed: number;
}

export const CARDS: Record<CardId, CardParams> = {
  press: {
    id: "press", label: "Press", blurb: "Both cars hunt the ball high up the pitch.",
    defenderLine: 0.5, strikerRest: 0.62, doublePress: true, waitsForBall: false, lane: 0, shootRange: 15, kickSpeed: 18, spread: 1, topSpeed: 11.5,
  },
  overload_left: {
    id: "overload_left", label: "Overload left", blurb: "Flood the left channel and cut inside.",
    defenderLine: 0.36, strikerRest: 0.6, doublePress: false, waitsForBall: false, lane: 0.45, shootRange: 14, kickSpeed: 18, spread: 0.9, topSpeed: 11,
  },
  overload_right: {
    id: "overload_right", label: "Overload right", blurb: "Flood the right channel and cut inside.",
    defenderLine: 0.36, strikerRest: 0.6, doublePress: false, waitsForBall: false, lane: -0.45, shootRange: 14, kickSpeed: 18, spread: 0.9, topSpeed: 11,
  },
  park_the_bus: {
    id: "park_the_bus", label: "Park the bus", blurb: "Sit deep, block the lane, clear everything.",
    defenderLine: 0.07, strikerRest: 0.28, doublePress: false, waitsForBall: false, lane: 0, shootRange: 10, kickSpeed: 17, spread: 1, topSpeed: 10.5,
  },
  counter: {
    id: "counter", label: "Counter", blurb: "Absorb, then break fast when the ball turns over.",
    defenderLine: 0.22, strikerRest: 0.45, doublePress: false, waitsForBall: true, lane: 0, shootRange: 16, kickSpeed: 20, spread: 1, topSpeed: 12,
  },
  long_ball: {
    id: "long_ball", label: "Long ball", blurb: "Shoot from distance whenever the lane opens.",
    defenderLine: 0.3, strikerRest: 0.55, doublePress: false, waitsForBall: false, lane: 0, shootRange: 24, kickSpeed: 22, spread: 1.45, topSpeed: 11,
  },
};

export const cardIndex = (id: CardId): number => CARD_IDS.indexOf(id);
export const isCardId = (s: string): s is CardId => (CARD_IDS as readonly string[]).includes(s);
