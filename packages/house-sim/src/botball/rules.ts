/**
 * Botball rule sets by sim version. A window is always replayed under the rules its committed config root names
 * (part `sim.version`), never under rules read from a snapshot, so a bundle played under house-sim/0.1.0 still
 * verifies bit for bit after the live runner moved on. Snapshots and the state hash are the same for every rule set.
 */
export interface BotballRules {
  /**
   * house-sim/0.1.1. A ball inside a corner zone counts towards the referee's stall whatever its speed, and when
   * the stall runs out there the referee restarts play from the centre spot (score unchanged). Under 0.1.0 only a
   * slow ball counted, so cars shoving a ball wedged in a corner kept it moving just fast enough to reset the
   * stall, and the pile-up could last for minutes (seen live on 2026-12-07).
   */
  cornerReferee: boolean;
}

/** Live sim version until 2026-12-07: the stall only counts a slow ball. */
export const RULES_0_1_0: Readonly<BotballRules> = Object.freeze({ cornerReferee: false });
/** Adds the corner referee. */
export const RULES_0_1_1: Readonly<BotballRules> = Object.freeze({ cornerReferee: true });

/** Every sim version this build plays or replays, oldest first, with its Botball rules. */
export const BOTBALL_RULES_BY_SIM_VERSION: Readonly<Record<string, Readonly<BotballRules>>> = Object.freeze({
  "house-sim/0.1.0": RULES_0_1_0,
  "house-sim/0.1.1": RULES_0_1_1,
});

/** The rules for a committed sim version, or null for a version this build does not know (verify() rejects it). */
export function botballRulesFor(simVersion: string | undefined): Readonly<BotballRules> | null {
  if (simVersion === undefined || !Object.hasOwn(BOTBALL_RULES_BY_SIM_VERSION, simVersion)) return null;
  return BOTBALL_RULES_BY_SIM_VERSION[simVersion]!;
}
