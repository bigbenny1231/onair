/**
 * The creator setup checklist, as data. Pure: no React, no data layer, so it is tested in node.
 * Steps come in the order a creator takes them: profile, bond, live, market, coin.
 */
import type { Mode } from "@/data/types";
import { toUnit } from "@/data/math";

export type SetupStepId = "profile" | "bond" | "live" | "market" | "coin";

export interface SetupStep {
  id: SetupStepId;
  label: string;
  done: boolean;
  to: string;
}

export interface SetupInput {
  hasProfile: boolean;
  /** SOL-equivalent bond (the Studio state's unit). */
  bond: number;
  live: boolean;
  /** Segment markets open on the creator's stream. */
  markets: number;
  /** Calls the creator has put on air so far (any call counts, resolved or not). */
  callsAired?: number;
  /** Ticker of the creator's Show Coin, once launched. */
  coin?: string;
}

/** Play bond needed before the bond step counts as done, in points (same value as MIN_BOND_PLAY_PTS in math.ts). */
const PLAY_MIN_BOND_PTS = 1000;

export function setupSteps(s: SetupInput, mode: Mode): SetupStep[] {
  const bondDone = mode === "play" ? toUnit(s.bond, mode) >= PLAY_MIN_BOND_PTS : s.bond > 0;
  return [
    { id: "profile", label: "Create your profile", done: s.hasProfile, to: "/studio/start" },
    { id: "bond", label: "Post your fair-play bond", done: bondDone, to: "/studio/bond" },
    { id: "live", label: "Go live", done: s.live, to: "/studio/live" },
    // Ticks once any call has been put on air: not on current exposure or open markets, which can go back to zero.
    { id: "market", label: "Put a call on air", done: (s.callsAired ?? 0) > 0 || s.markets > 0, to: "/studio/launch" },
    { id: "coin", label: "Launch your Show Coin", done: !!s.coin, to: "/studio/coin" },
  ];
}

/** The step to do next: the first one not yet done, or undefined when the checklist is complete. */
export function nextSetupStep(steps: SetupStep[]): SetupStep | undefined {
  return steps.find((x) => !x.done);
}
