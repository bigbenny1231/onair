/**
 * Plain-language copy for the program errors a person can run into from the app or Studio. OnairTxError uses it as
 * its message (the program's own text stays in `logs`), so anything that shows `error.message` reads well.
 */
import { DEFAULT_EXPOSURE_CAP_BPS, MIN_PANEL, REAL_MIN_RESOLVERS } from "./constants";

const MARKET_BOND_PCT = Math.ceil(1_000_000 / DEFAULT_EXPOSURE_CAP_BPS);

export const ERROR_COPY: Readonly<Record<string, string>> = {
  // onair_calls / onair_markets (wave 1f): the Real-mode open gate.
  TooFewResolvers: `Real mode opens once at least ${REAL_MIN_RESOLVERS} resolvers have staked, so any dispute can be heard. Use Play mode for now.`,
  // onair_proof
  NotEnoughResolvers: `Not enough resolvers are free to hear this right now (a panel needs ${MIN_PANEL}). No bond was taken; the verdict stands on its normal path.`,
  SubjectNotReady: "Too early for a verdict: a house call can be settled once it locks, a creator's call once its watch window ends, a market once it ends.",
  WrongSubject: "That call or market is not on chain (or the wrong account was passed), so no verdict can be written for it.",
  BadMode: "This verdict is for the other mode (Play vs Real) than the call or market it settles.",
  // onair_core: exposure past the bond's cap (calls, rides and, from wave 1g, market liquidity).
  ExposureCapExceeded: `The creator's bond does not cover this much at stake: exposure may reach ${DEFAULT_EXPOSURE_CAP_BPS / 100}% of the bond, so market liquidity needs a bond of ${MARKET_BOND_PCT}% of it. Post more bond or use a smaller amount.`,
  // onair_markets (wave 1g): void refunds and stale markets.
  RefundNotReady: "The market cannot cover this refund yet: refunds pay from paired YES and NO. Try a smaller amount, or again later as other holders refund.",
  RefundWindowOpen: "Holders can still refund this void market (for 7 days from its end or void), so its liquidity cannot be collected yet.",
  NotStale: "This market is not stale yet: a market with no verdict can be voided 2 days after it ends.",
  VerdictInFlight: "This market has a verdict, so it resolves through that verdict rather than as a stale market.",
  VoidBeforeEnd: "A void market refunds from its end time; trading is still open until then.",
};

/** Friendly copy for an Anchor error name, if there is one. */
export function friendlyError(code: string | undefined): string | undefined {
  return code ? ERROR_COPY[code] : undefined;
}
