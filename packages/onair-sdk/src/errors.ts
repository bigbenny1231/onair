/**
 * Plain-language copy for the program errors a person can run into from the app or Studio. OnairTxError uses it as
 * its message (the program's own text stays in `logs`), so anything that shows `error.message` reads well.
 */
import { MIN_PANEL, REAL_MIN_RESOLVERS } from "./constants";

export const ERROR_COPY: Readonly<Record<string, string>> = {
  // onair_calls / onair_markets (wave 1f): the Real-mode open gate.
  TooFewResolvers: `Real mode opens once at least ${REAL_MIN_RESOLVERS} resolvers have staked, so any dispute can be heard. Use Play mode for now.`,
  // onair_proof
  NotEnoughResolvers: `Not enough resolvers are free to hear this right now (a panel needs ${MIN_PANEL}). No bond was taken; the verdict stands on its normal path.`,
  SubjectNotReady: "Too early for a verdict: a call can be settled once it locks, a market once it ends.",
  WrongSubject: "That call or market is not on chain (or the wrong account was passed), so no verdict can be written for it.",
  BadMode: "This verdict is for the other mode (Play vs Real) than the call or market it settles.",
};

/** Friendly copy for an Anchor error name, if there is one. */
export function friendlyError(code: string | undefined): string | undefined {
  return code ? ERROR_COPY[code] : undefined;
}
