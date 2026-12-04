/**
 * ChainPort: everything the Solana services need from the chain, in chain terms (addresses, base units as
 * bigint, unix seconds). sdkPort.ts implements it on @onair/sdk; tests use a fake. Keeping this seam narrow
 * means services.ts holds the UI mapping and nothing else touches RPC.
 */
import type { Mode, Side } from "../types";

export type Unsub = () => void;
export interface TxResult {
  signature: string; events: { name: string; data: Record<string, unknown> }[];
  /** Real mode, after a sale: false when the wSOL account could not be closed (the proceeds sit there as wSOL until Withdraw). */
  unwrapped?: boolean;
}

export interface StreamView { address: string; mode: Mode; isHouse: boolean; nextCall: number; activeRide?: string; creator: string }
export interface CallView {
  address: string; stream: string; index: number; mode: Mode;
  /** CALL_PHASE code. */ phase: number;
  /** OUTCOME code: 0 none, 1 YES, 2 NO, 3 void. */ outcome: number;
  questionHash: string;
  openedAt: number; lockAt: number; watchStartsAt: number; watchEndsAt: number; drandRound: number;
  yesPool: bigint; noPool: bigint; ride?: string; surviveSide: number; riderPool: bigint;
  /** Call.secret_hash (hex): the window commitment a house replay is pinned to. */
  secretHash?: string;
  /** Call.void_reason (calls state::void_reason): 4 = OPERATOR, a void before lock. */
  voidReason?: number;
}
export interface RideView { address: string; stream: string; id: number; status: number; surviveSide: number; questionHash: string; index: bigint; totalShares: bigint; balance: bigint; rungCall?: string; rungs: number; riders: number }
export interface CallPositionView { yes: bigint; no: bigint; claimed: boolean; payout: bigint; disputeClaimed?: boolean }
export interface RiderView { shares: bigint; stake: bigint; entryIndex: bigint; cashedOut: boolean; payout: bigint; disputeClaimed?: boolean }
export interface PerpView { address: string; mode: Mode; lastMark: bigint; lastMarkTs: number; borrowBpsHour: number; maxLeverage: number; gainCapK: number; settled: boolean; /** PerpMarket.kind 1: a moment market (gain capped at 2x) */ moment?: boolean; /** PerpMarket.cut_ts (unix s) and close_only_secs: opens stop at cut_ts - close_only_secs, everything at the cut */ cutTs?: number; closeOnlySecs?: number }
export interface PerpPositionView { address: string; market: string; side: "LONG" | "SHORT"; leverage: number; collateral: bigint; notional: bigint; entry: bigint; koYes: bigint; reserve: bigint; openFee: bigint; openedAt: number }
/** A Show Coin's DBC curve as its config and pool hold it (Q64.64 sqrt prices, base and quote in base units). */
export interface CoinCurveView {
  sqrtPrice: bigint; sqrtStartPrice: bigint; points: { sqrtPrice: bigint; liquidity: bigint }[];
  /** config.migrationSqrtPrice (the curve stops there), migrationQuoteThreshold (the raise that graduates it), swapBaseAmount (base sold on the curve by then) */
  migrationSqrtPrice?: bigint; migrationQuoteThreshold: bigint; swapBaseAmount?: bigint;
  /** config.tokenDecimal (the base mint's decimals) */
  baseDecimals: number;
  /** the flat base fee (numerator over 1e9) and where it is taken; estimates only when the pool has a fee schedule */
  feeNumerator: bigint; feeOnQuote: boolean;
  /** migrated, or the curve is full */
  done: boolean;
}
export interface MarketView {
  link: string; mode: Mode; reserveYes: bigint; reserveNo: bigint; resolved: boolean; outcome: number;
  /** MarketLink.status (0 open, 1 resolved, 2 void, 3 collected), end_ts and void_at (unix s, 0 = never) */
  status: number; endTs: number; voidAt: number;
  /** pm-AMM liquidity parameter L0, raw I80F48 bits like the reserves (the price is Phi((y - x) / (L0 sqrt(T - t)))). */
  lZero?: bigint;
}
export interface VerdictView { subject: string; grade: number; status: number; outcome: number; originalOutcome?: number; settledBy?: string; evidenceRoot: string; drandRound: number; settledAt: number; disputeEndsAt: number; confidenceBps: number; modelsAgree: boolean; pot: bigint; mode: Mode }
export interface FrameRootView { subject: string; root: string; frameCount: number; firstTs: number; lastTs: number; committedAt: number }
export interface CreatorView { bond: Record<Mode, bigint>; exposure: Record<Mode, bigint>; feedKey: string }
export interface ResolverView { wallet: string; stake: bigint; votesCorrect: number; votesWrong: number; votesMissed: number; /** the pool: Play (PTS stake) or Real (wSOL stake) */ mode?: Mode }
export interface WithdrawRequestView { address: string; vault: string; kind: number; mode: Mode; seq: number; shares: bigint; requestedAt: number; readyAt: number }
export interface DisputeView { address: string; verdict: string; subject?: string; disputer: string; bond: bigint; mode: Mode; status: number; openedAt: number; marketSubject?: boolean }

/** onair_coins Vote (a holder vote on a Show Coin), `lock` is the owner's own tokens locked on it. */
export interface CoinVoteView {
  address: string; id: number; action: number; questionHash: string; target: string; amount: bigint; param: number;
  endsAt: number; status: number; tally: [bigint, bigint]; voters: number; consumed: boolean; /** unix ms the vote passed (0 while open or failed) and the holder weight that may veto it */ passedAt?: number; vetoFloor?: bigint; /** the owner's own veto stake on this vote (tokens held in its escrow until unlocksAt) */ vetoStake?: { amount: bigint; unlocksAt: number }; /** tokens still missing, from all vetoers together, for a veto to cancel the spend (R3-5: an early stake counts twice, a late one once) */ vetoNeeded?: bigint;
  lock?: { option: number; amount: bigint; unlocksAt: number };
  /** the vetoer whose stake was the latest counted against this vote (what VoteVetoed reports as `vetoer`); absent until one staked */
  lastVetoer?: string;
}
/** onair_coins CreatorFund (a viewer challenge is one with a single milestone). `mine` is the owner's contribution. */
export interface CoinFundView {
  address: string; id: number; creator: string; titleHash: string; goal: bigint; raised: bigint; released: bigint; deadline: number;
  status: number; backers: number; milestoneCount: number; nextMilestone: number; lastReleaseAt: number; failMarkedAt: number; mine?: bigint; /** the one open release vote on this fund (default pubkey when none) and the backers' weights (P3-01) */ pendingVote?: string; backerYes?: bigint; backerNo?: bigint; /** what the coin's creator put in themselves: it does not count in the backers' approval */ creatorRaised?: bigint; /** what the wallet voted on the next milestone: 1 + index of the milestone, and the choice */ votedMilestone?: { milestone: number; yes: boolean } }
/** The owner's resolver account: what a staked resolver sees of its exit. */
export interface ResolverSelfView { stake: bigint; exitRequestedAt: number }

/** What a fee-SOL top up and a daily points claim did: `already` only when the program said AlreadyClaimedToday. */
export interface FundStatus { sol: "ok" | "funded" | "failed" | "skipped"; points: "claimed" | "already" | "failed" | "skipped"; error?: string }

export interface ChainPort {
  /** Connected owner (wallet or burner), undefined until connected. */
  owner(): string | undefined;
  onOwner(cb: () => void): Unsub;
  connect(): Promise<string>;
  /** A connected Play burner gets its fee SOL and today's daily points again (a claim already made today does nothing). No-op for other wallets. */
  refillPlay?(): Promise<FundStatus>;
  /** The owner's own lamports (the fee SOL), for the "Get fee SOL" prompt on a Play burner. */
  lamports?(owner: string): Promise<bigint>;
  /** Which wallet is connected: only the devnet Play burner can be refilled with free points. */
  walletKind?(): "standard" | "burner" | undefined;
  /** Devnet / localnet: drop the connected test wallet (burner) and delete its key from this browser; false when no burner is connected. */
  forgetBurner?(): Promise<boolean>;
  /** An unused Play burner (made before a browser wallet registered) is replaced by that wallet. false when there is no wallet to swap to. */
  swapBurnerForWallet?(prefer?: string): Promise<boolean>;
  /** Signs raw bytes with the connected wallet (chat sign-in); absent when the wallet cannot. */
  signMessage?(message: Uint8Array): Promise<Uint8Array>;
  /** Seconds since epoch from the cluster clock (falls back to the local clock). */
  nowSecs(): number;
  /**
   * Is `address` really the program-owned account the catalog says it is? Owner program, Anchor discriminator and the PDA derived
   * LOCALLY from the account's own fields must all agree, and the mode must match: an indexer or catalog host never decides where money goes.
   * `house` additionally needs Stream.is_house (set by the program for the house creator). Absent: the check is skipped (fakes in tests).
   */
  pinCatalogAddress?(kind: "stream" | "market" | "perp" | "coin", address: string, mode: Mode, opts?: { house?: boolean; /** markets and perps: the pinned stream address the entry must belong to */ stream?: string; /** streams: the catalog slug; a stream created with a label must hash to it (Stream.label_hash, P1-16) */ label?: string; /** coins: the catalog ticker, which must be the one Coin.symbol holds (P3-07) */ sym?: string; /** coins: pinned streams whose on-chain coin (when set) must be this mint */ streams?: string[] }): Promise<boolean>;
  /**
   * Record the price a quote is showing, so the trade's floor is measured from what the user saw and not from the price after a front-run
   * (RT-E-8). Fire and forget; never throws; the first sight wins for a couple of minutes.
   */
  quoteRef?(i: { kind: "marketBuy" | "marketSell"; link: string; side: Side; amount: bigint; mode: Mode } | { kind: "coinBuy" | "coinSell"; mint: string; amount: bigint; mode: Mode } | { kind: "perpOpen"; perp: string; mode: Mode } | { kind: "perpClose"; position: string; mode: Mode }): Promise<void>;
  /** What the next quick call's approval will do beyond its stake (session budget, key fee, signing cap), in words; undefined when it needs no note. */
  approvalNote?(i: { amount: bigint; mode: Mode }): Promise<string | undefined>;
  /** The house config root's on-chain commitment (kind CONFIG_ROOT, program-owned) for `rootHex` under `creator`; undefined when there is none. */
  /** The drand lock rounds of up to `n` calls that came before call `index` on a stream, newest first (the Hilo pack seed is one of them). */
  callRoundsBefore?(stream: string, index: number, n: number): Promise<number[]>;
  configCommit?(creator: string, rootHex: string): Promise<{ hash: string; committedAt: number } | undefined>;

  stream(address: string): Promise<StreamView | undefined>;
  call(address: string): Promise<CallView | undefined>;
  callAt(stream: string, index: number): Promise<{ address: string; view?: CallView }>;
  ride(address: string): Promise<RideView | undefined>;
  callPosition(call: string, owner: string): Promise<CallPositionView | undefined>;
  rider(ride: string, owner: string): Promise<RiderView | undefined>;
  balances(owner: string): Promise<Record<Mode, bigint>>;
  /** Wrapped SOL waiting in the owner's wSOL account (base units). Optional. */
  wrappedSol?(owner: string): Promise<bigint>;
  /** Only what the internal onair_calls Wallet holds per mode (what Withdraw sends back). */
  appBalances(owner: string): Promise<Record<Mode, bigint>>;
  eligible(owner: string): Promise<boolean>;
  perp(address: string): Promise<PerpView | undefined>;
  perpPosition(address: string): Promise<PerpPositionView | undefined>;
  market(link: string): Promise<MarketView | undefined>;
  tokenBalance(owner: string, mint: string): Promise<bigint>;
  /**
   * The owner's YES and NO outcome tokens of each market (by MarketLink address; the pm-AMM market's yes_mint / no_mint), base units, in one
   * multi-account read. A market whose mints could not be read is left out (unknown), so a hiccup never reads as "sold everything".
   */
  marketShares?(owner: string, links: string[]): Promise<Record<string, { yes: bigint; no: bigint }>>;
  /** A Show Coin's DBC pool: the quote it holds (what the curve has raised), undefined when the coin or pool is not on chain. */
  /** `dbc`: the pool's curve, fee and current price, present only when its fee is the flat base fee (the quote math is exact for that) */
  /** `curve`: the pool's config curve and current sqrt price whatever its fee mode (price, supply sold and the graduation point come from it). */
  /** undefined: no such coin or pool. `configUnread`: the pool was read but its DBC config read failed, so its figures are unknown this time (keep the last good ones), not gone. */
  coinPool(mint: string): Promise<{ quoteReserve: bigint; dbc?: import("@onair/sdk").dbcMath.DbcView; curve?: CoinCurveView; configUnread?: true } | undefined>;
  verdict(subject: string): Promise<VerdictView | undefined>;
  frameRoot(subject: string): Promise<FrameRootView | undefined>;
  creator(authority: string): Promise<CreatorView | undefined>;
  /** The feed key of a Creator account (by the account's own address, as a Stream carries it), read over RPC. */
  feedKey(creatorAccount: string): Promise<string | undefined>;
  resolvers(): Promise<ResolverView[]>;
  disputes(): Promise<DisputeView[]>;
  /** Websocket accountSubscribe; cb fires on every change. */
  onAccount(address: string, cb: () => void): Unsub;

  placeCall(i: { stream: string; call: string; side: Side; amount: bigint; mode: Mode }): Promise<TxResult>;
  claim(i: { call: string; owner: string }): Promise<TxResult>;
  joinRide(i: { ride: string; amount: bigint; mode: Mode }): Promise<TxResult>;
  cashOut(i: { ride: string }): Promise<TxResult>;
  marketBuy(i: { link: string; side: Side; amount: bigint; mode: Mode }): Promise<TxResult & { shares: bigint }>;
  marketSell(i: { link: string; side: Side; shares: bigint; mode: Mode }): Promise<TxResult & { proceeds: bigint }>;
  /** refund_void on a voided market: every YES and NO share held, 0.5 collateral each. */
  marketRefund(i: { link: string; mode: Mode }): Promise<TxResult & { payout: bigint; yes: bigint; no: bigint }>;
  perpOpen(i: { perp: string; side: "LONG" | "SHORT"; collateral: bigint; leverage: number; mode: Mode }): Promise<TxResult & { position: string }>;
  perpClose(i: { position: string; mode: Mode }): Promise<TxResult & { out: bigint }>;
  coinBuy(i: { mint: string; amount: bigint; mode: Mode }): Promise<TxResult & { tokens: bigint }>;
  coinSell(i: { mint: string; tokens: bigint; mode: Mode }): Promise<TxResult & { out: bigint }>;
  vaultDeposit(i: { kind: number; amount: bigint; mode: Mode }): Promise<TxResult>;
  /** Stake into the mode's resolver pool: PTS for Play, wSOL for Real (P1-01). */
  stakeResolver(mode?: Mode): Promise<TxResult>;
  openDispute(i: { subject: string; claimedOutcome: number }): Promise<TxResult>;
  vote(i: { subject: string; uphold: boolean }): Promise<TxResult>;
  postBond(i: { amount: bigint; mode: Mode }): Promise<TxResult>;

  /** Leave the app's wallet: the internal onair_calls Wallet balance (all of it by default) back to the owner's own account (Real: as SOL), and end any session key. */
  withdraw(i: { mode: Mode; amount?: bigint }): Promise<TxResult & { amount: bigint }>;
  /** After a reload or reconnect: resume a stored session key, or revoke it and sweep its lamports back to the owner. */
  recoverSession?(): Promise<"none" | "resumed" | "swept">;
  /** Revoke the session key and sweep its lamports back to the owner (no-op without a session). */
  endSession(): Promise<TxResult | undefined>;
  /** True when the next quick action will not open a wallet popup (burner, or a live session key). */
  canSignSilently(): boolean;
  /** onair_core / onair_proof parameters the UI quotes from the chain. */
  proofConfig(): Promise<{ resolverStake: bigint; /** wSOL a Real-mode resolver stakes (P1-01) */ realResolverStake?: bigint; disputeUnit: Record<Mode, bigint> } | undefined>;
  profile(owner: string): Promise<{ rep: number; tier: number } | undefined>;
  /** After an overturned verdict: a wronged call position / ride rider takes its share of the dispute pool into the Wallet. */
  claimDisputePayout(i: { call: string; owner: string }): Promise<TxResult>;
  claimRideDisputePayout(i: { ride: string; call: string; owner: string }): Promise<TxResult>;
  /** Vault exits: shares held, queued requests, request_withdraw and cancel_withdraw. */
  vaultShares(i: { kind: number; mode: Mode; owner: string }): Promise<bigint>;
  vaultRequests(owner: string): Promise<WithdrawRequestView[]>;
  vaultRequestWithdraw(i: { kind: number; mode: Mode; shares: bigint }): Promise<TxResult>;
  vaultCancelWithdraw(i: { kind: number; mode: Mode; request: string }): Promise<TxResult>;
  /** The vault's NAV per share (quote base units per share base unit as a ratio of two bigints): total value held over shares outstanding. Absent without a reader. */
  vaultNav?(i: { kind: number; mode: Mode }): Promise<{ assets: bigint; shares: bigint } | undefined>;

  // ---- P6-02 / P6-03: instructions that had no path in the app
  /** The disputer pulls a bond or reward the ruling parked in the escrow because their token account could not take it (claim_dispute_refund). */
  claimDisputeRefund?(i: { verdict: string }): Promise<TxResult>;
  /** Disputes (by the Dispute account's address) where a ruling parked money for `owner`, with the verdict to claim it on. */
  refundsDue?(owner: string): Promise<{ dispute: string; verdict: string; amount: bigint; mode: Mode }[]>;
  /** Resolver exit: request_unstake_resolver, then unstake_resolver once the delay is over. */
  resolverSelf?(owner: string, mode?: Mode): Promise<ResolverSelfView | undefined>;
  requestUnstakeResolver?(mode?: Mode): Promise<TxResult>;
  unstakeResolver?(mode?: Mode): Promise<TxResult>;
  /** Take back an announced exit: the resolver stays staked and drawable (cancel_unstake_resolver, P1-07). */
  cancelUnstakeResolver?(mode?: Mode): Promise<TxResult>;
  /** Show Coin holder votes and creator funds (onair_coins), by the coin's base mint. */
  coinVotes?(i: { mint: string; owner?: string }): Promise<CoinVoteView[]>;
  coinFunds?(i: { mint: string; owner?: string }): Promise<CoinFundView[]>;
  /** Coin.content_hash (hex) and Coin.symbol as the chain holds them (P3-07): what the metadata is compared with, and what a catalog entry is pinned to. */
  coinContent?(i: { mint: string }): Promise<{ contentHash: string; symbol: string } | undefined>;
  /** onair_coins' allowed vote lengths in seconds. */
  coinVoteLimits?(): Promise<{ min: number; max: number } | undefined>;
  castCoinVote?(i: { mint: string; vote: string; option: 0 | 1; amount: bigint }): Promise<TxResult>;
  executeCoinVote?(i: { mint: string; vote: string }): Promise<TxResult>;
  unlockCoinVote?(i: { mint: string; vote: string }): Promise<TxResult>;
  /** A holder opens a Signal or SpawnMarket vote on a coin they hold at the proposer level. */
  proposeCoinVote?(i: { mint: string; action: number; questionHash: Uint8Array; durationSecs: number; /** release-milestone votes: the fund and the milestone index */ target?: string; param?: number }): Promise<TxResult & { vote: string }>;
  contributeToFund?(i: { mint: string; fund: string; amount: bigint; mode: Mode }): Promise<TxResult>;
  refundFund?(i: { mint: string; fund: string }): Promise<TxResult>;
  releaseFundMilestone?(i: { mint: string; fund: string; vote: string }): Promise<TxResult>;
  /** A backer approves or rejects the fund's next milestone (vote_milestone; the coin creator's wallet cannot). */
  voteFundMilestone?(i: { fund: string; approve: boolean }): Promise<TxResult>;
  /** A holder with 1% of the circulating supply cancels a passed spend vote while its timelock runs. */
  /** NF-2: stakes `amount` base tokens against a passed spend vote (at least its veto floor); the tokens come back with releaseCoinVeto once the lock ran out. */
  vetoCoinVote?(i: { mint: string; vote: string; amount: bigint }): Promise<TxResult>;
  releaseCoinVeto?(i: { mint: string; vote: string }): Promise<TxResult>;
  /** Base tokens (raw units) the wallet holds of this coin. */
  coinBaseBalance?(i: { mint: string; owner: string }): Promise<bigint>;
  /** The partner's pool-creation fee into the holder fund (Real) or back to the creator (Play); permissionless. DAMM v2 position fees need the migrated pool's accounts and are not claimed from the app. */
  claimCoinFees?(i: { mint: string; kind: "creation" }): Promise<TxResult>;
  /** The DBC pool's partner surplus / migration fee into the coin's holder fund (permissionless). */
  claimCoinPartner?(i: { mint: string; kind: "surplus" | "migration" }): Promise<TxResult>;
  /** Pay an executed HOLDER_BASE_SPEND / HOLDER_FUND_SPEND vote to its target (permissionless). */
  payCoinSpend?(i: { mint: string; vote: string; kind: "base" | "fund" }): Promise<TxResult>;
}
