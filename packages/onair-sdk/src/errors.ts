/**
 * Plain-language copy for the program errors a person can run into from the app or Studio. OnairTxError uses it as
 * its message (the program's own text stays in `logs`), so anything that shows `error.message` reads well.
 */
import { DEFAULT_EXPOSURE_CAP_BPS, MIN_CUT_GAP_SECS, MIN_PANEL, REAL_MIN_RESOLVERS } from "./constants";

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
  RealStakeTooLow: "Real mode opens once the Real resolver pool has enough SOL staked behind it to cover a call's largest pot. Use Play mode for now.",
  // onair_calls (P1 round 2): the house exposure caps, the dispute remainder sweep, the feed-key bar.
  HouseCallCap: "This house call has reached the most it can take. Try the next one.",
  WalletCap: "You have reached the most one wallet can put on this call. Try the next one.",
  HouseHeadroom: "The house's bond has no room left for a bigger stake right now. Try a smaller one, or the next call.",
  FeedKeyBarred: "This creator's feed key cannot also play on their own streams.",
  RemainderSwept: "The leftover dispute budget of this call was already swept, so this claim is closed.",
  DisputeRequired: "This overturned verdict's dispute account has to come with the sweep.",
  BadParams: "That setting is outside the allowed range.",
  // onair_markets (wave 1g): void refunds and stale markets.
  RefundNotReady: "The market cannot cover this refund yet: refunds pay from paired YES and NO. Try a smaller amount, or again later as other holders refund.",
  RefundWindowOpen: "Holders can still refund this void market (for 7 days from its end or void), so its liquidity cannot be collected yet.",
  // After the window, collect_liquidity settles the pool to one side (wave 1h): late holders of the other side get nothing.
  NotStale: "This market is not stale yet: a market with no verdict can be voided 2 days after it ends.",
  VerdictInFlight: "This market has a verdict, so it resolves through that verdict rather than as a stale market.",
  VoidBeforeEnd: "A void market refunds from its end time; trading is still open until then.",
  // onair_perps (wave 1h): the cut gap, a lagging mark, the open interest cap.
  BadCut: `A perp's cut must sit at least ${MIN_CUT_GAP_SECS / 60} minutes before its market ends, or a quarter of the time left if that is longer.`,
  MarkLagging: "The perp's mark is still catching up with a big move in the pool. Try again in a few seconds.",
  // A fresh perp market: its average mark does not cover its window yet (the program's own words say "poke again later").
  MarkWarmingUp: "This market's price is still settling. Try again in a minute.",
  // The trading window: a perp turns close-only shortly before its cut and stops at the cut; a market stops trading at its end.
  CloseOnly: "This perp is close-only now: its market is about to end, so you can close positions but not open new ones.",
  PastCut: "Trading has stopped on this perp. It settles at the market's result.",
  MarketExpired: "Trading on this market has ended. It pays out once the result is in.",
  MarketAlreadyResolved: "This market has its result, so it can no longer be traded.",
  OpenInterestCap: "This side of the perp is full: open positions are capped at a share of the pool's depth. Try a smaller size, or wait for positions to close.",
  // Audit fix set: dispute lock, Studio timing, ride stake, rent reclaim, funded markets, fresh marks, vault marks.
  DisputerBusy: "You already have a dispute open. Wait until it is ruled on before opening another.",
  ResolversNeeded: "A verdict is still disputable, or too few resolvers would be left to hear it. Try unstaking later.",
  ExitNotRequested: "Announce your exit first: unstaking is available 6 hours after you request it.",
  ExitTooEarly: "Your exit was announced less than 6 hours ago.",
  ExitAlreadyRequested: "You already announced your exit.",
  RequestTooSmall: "That withdrawal is too small: request at least 0.01% of the vault's shares, or all of yours.",
  VoteTooLate: "A money vote cannot be pushed past its maximum length by a last-minute yes vote.",
  PayeeTimelock: "A spend to a new payee waits 48 hours after the vote passed, so holders can veto it.",
  NotVetoable: "Only a spend vote that is still open, or one that passed and has not been paid yet (inside its 48 hour timelock), can be vetoed.",
  VetoTooSmall: "A veto needs a stake of at least 1% of the circulating supply.",
  CreatorCannotVeto: "The coin creator's wallet can't veto a spend.",
  VetoLocked: "Your veto stake is still locked.",
  DammVaultRequired: "Pass the coin's bound DAMM pool vault.",
  CreatorDelegated: "That token account can be spent by the coin's creator, so it can't back their fund.",
  NotAdminOrKeeper: "Only Onair can do that.",
  NothingToSync: "There is nothing new to book.",
  PendingVote: "This fund already has a milestone vote open. Settle it first.",
  BackerApproval: "Backers holding at least half of the money raised from others must approve this milestone first.",
  CreatorCannotBackerVote: "The coin creator's own wallet cannot vote as a backer.",
  RiskFlagged: "The screening flagged this coin, so it cannot be launched.",
  ContentMismatch: "The coin's metadata or image differs from what was screened.",
  BadDammAccount: "That is not this coin's DAMM pool or position.",
  DammPoolNotMigrated: "That DAMM v2 pool is not one Meteora's migration created for this coin, so its vault cannot be bound.",
  DammVaultBound: "This coin's DAMM vault is already bound to another vault.",
  PerpInUse: "Only a perp nobody has traded can be delisted.",
  RelistLocked: "This market was delisted by Onair, so only Onair can list it again.",
  BadSweepAccount: "The delist sweep account must be a token account of the market's mint.",
  NotDammMigration: "This coin did not graduate to a Meteora DAMM v2 pool, so there is no pool vault to bind.",
  ClusterTagLive: "This cluster already has its network tag. It can never be replaced; leave the tag empty to keep it.",
  SpendCap: "The holder fund's weekly spend limit is used up.",
  PayeeBar: "A spend to a new payee, the creator or the proposer needs a larger yes vote (25% of the circulating supply and 3x the no votes).",
  SeedPriceOutOfBand: "A creator's market opens at a seed price between 45% and 55%.",
  CommitTooLate: "It is too late to reveal this answer: the reveal window for this call has closed.",
  CooldownBelowDisputeWindow: "The bond cooldown must be at least as long as the dispute window.",
  RideStakeTooSmall: "That is below the minimum Ride stake (1 token). Stake a little more.",
  CloseNotReady: "This account cannot be closed yet: its call or ride is not finished or still has open positions.",
  BadRentReceiver: "The rent refund must go to whoever paid for the account.",
  FundingMissing: "A market opens together with its Oracle funding in one transaction; the funding step was missing.",
  RefundWindowClosed: "The refund window for this void market has closed.",
  StaleMark: "The perp's mark is older than 5 seconds. Try again in a moment.",
  NavJustMarked: "The vault's value was just updated. Try again in a moment.",
  MarkTooSoon: "The vault's value was marked too recently to mark again.",
  VoteTooEarly: "A release vote can only start after the fund's deadline or last release.",
  BadDeadline: "A fund's deadline can be at most 90 days out.",
  NotUpgradeAuthority: "Only the program's upgrade authority can set this up.",
  // Zero-residual round P2: creator-funded markets, skew fee, per-market Tempo cap, close floor.
  SeedOverCap: "A market you fund yourself takes at most 10,000 PTS (5 SOL in Real mode) of Oracle liquidity. Ask Onair to fund a larger market.",
  SkewFeeMissing: "A seed price away from 50% costs a small fee, paid on the first liquidity deposit. Pass the token account that pays it.",
  NotFunder: "Only the market's creator or Onair can fund this market.",
  PoolPriceOutOfBand: "The pool price has moved outside 45% to 55%, so you can't add more of your own liquidity right now.",
  TooManyCreatorDeposits: "You can add liquidity to your own market at most 3 times. Ask Onair to top it up.",
  TopupWindowClosed: "Top-ups to a market you fund yourself are only open for the first 15 minutes after it opens.",
  MarketDrawCap: "This market already holds its share of the Tempo vault's allowance. Try a smaller position, or wait for positions to close.",
  // onair_perps (fin-chain): a creator lists a perp on its own market.
  CreatorNotFunded: "A perp can be listed by its market's creator only on a market the creator funded itself. Onair lists the others.",
  CreatorPerpTerms: "A creator lists a standard perp (continuous or moment, the standard borrow fee). House channels are listed by Onair.",
  MarketNotOpen: "This market is no longer open, so a perp cannot be listed on it.",
  Slippage: "The price moved past your limit. Try again.",
};


/** Friendly copy for an Anchor error name, if there is one. */
export function friendlyError(code: string | undefined): string | undefined {
  return code ? ERROR_COPY[code] : undefined;
}
