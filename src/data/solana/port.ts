/**
 * ChainPort: everything the Solana services need from the chain, in chain terms (addresses, base units as
 * bigint, unix seconds). sdkPort.ts implements it on @onair/sdk; tests use a fake. Keeping this seam narrow
 * means services.ts holds the UI mapping and nothing else touches RPC.
 */
import type { Mode, Side } from "../types";

export type Unsub = () => void;
export interface TxResult { signature: string; events: { name: string; data: Record<string, unknown> }[] }

export interface StreamView { address: string; mode: Mode; isHouse: boolean; nextCall: number; activeRide?: string; creator: string }
export interface CallView {
  address: string; stream: string; index: number; mode: Mode;
  /** CALL_PHASE code. */ phase: number;
  /** OUTCOME code: 0 none, 1 YES, 2 NO, 3 void. */ outcome: number;
  questionHash: string;
  openedAt: number; lockAt: number; watchStartsAt: number; watchEndsAt: number; drandRound: number;
  yesPool: bigint; noPool: bigint; ride?: string; surviveSide: number; riderPool: bigint;
}
export interface RideView { address: string; stream: string; id: number; status: number; surviveSide: number; questionHash: string; index: bigint; totalShares: bigint; balance: bigint; rungCall?: string; rungs: number; riders: number }
export interface CallPositionView { yes: bigint; no: bigint; claimed: boolean; payout: bigint }
export interface RiderView { shares: bigint; stake: bigint; entryIndex: bigint; cashedOut: boolean; payout: bigint }
export interface PerpView { address: string; mode: Mode; lastMark: bigint; lastMarkTs: number; borrowBpsHour: number; maxLeverage: number; gainCapK: number; settled: boolean }
export interface PerpPositionView { address: string; market: string; side: "LONG" | "SHORT"; leverage: number; collateral: bigint; notional: bigint; entry: bigint; koYes: bigint; reserve: bigint; openFee: bigint; openedAt: number }
export interface MarketView {
  link: string; mode: Mode; reserveYes: bigint; reserveNo: bigint; resolved: boolean; outcome: number;
  /** MarketLink.status (0 open, 1 resolved, 2 void, 3 collected), end_ts and void_at (unix s, 0 = never) */
  status: number; endTs: number; voidAt: number;
}
export interface VerdictView { subject: string; grade: number; status: number; outcome: number; evidenceRoot: string; drandRound: number; settledAt: number; disputeEndsAt: number; confidenceBps: number; modelsAgree: boolean; pot: bigint; mode: Mode }
export interface FrameRootView { subject: string; root: string; frameCount: number; firstTs: number; lastTs: number; committedAt: number }
export interface CreatorView { bond: Record<Mode, bigint>; exposure: Record<Mode, bigint>; feedKey: string }
export interface ResolverView { wallet: string; stake: bigint; votesCorrect: number; votesWrong: number; votesMissed: number }
export interface DisputeView { address: string; verdict: string; subject?: string; disputer: string; bond: bigint; mode: Mode; status: number; openedAt: number; marketSubject?: boolean }

export interface ChainPort {
  /** Connected owner (wallet or burner), undefined until connected. */
  owner(): string | undefined;
  onOwner(cb: () => void): Unsub;
  connect(): Promise<string>;
  /** Signs raw bytes with the connected wallet (chat sign-in); absent when the wallet cannot. */
  signMessage?(message: Uint8Array): Promise<Uint8Array>;
  /** Seconds since epoch from the cluster clock (falls back to the local clock). */
  nowSecs(): number;

  stream(address: string): Promise<StreamView | undefined>;
  call(address: string): Promise<CallView | undefined>;
  callAt(stream: string, index: number): Promise<{ address: string; view?: CallView }>;
  ride(address: string): Promise<RideView | undefined>;
  callPosition(call: string, owner: string): Promise<CallPositionView | undefined>;
  rider(ride: string, owner: string): Promise<RiderView | undefined>;
  balances(owner: string): Promise<Record<Mode, bigint>>;
  eligible(owner: string): Promise<boolean>;
  perp(address: string): Promise<PerpView | undefined>;
  perpPosition(address: string): Promise<PerpPositionView | undefined>;
  market(link: string): Promise<MarketView | undefined>;
  tokenBalance(owner: string, mint: string): Promise<bigint>;
  verdict(subject: string): Promise<VerdictView | undefined>;
  frameRoot(subject: string): Promise<FrameRootView | undefined>;
  creator(authority: string): Promise<CreatorView | undefined>;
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
  stakeResolver(): Promise<TxResult>;
  openDispute(i: { subject: string; claimedOutcome: number }): Promise<TxResult>;
  vote(i: { subject: string; uphold: boolean }): Promise<TxResult>;
  postBond(i: { amount: bigint; mode: Mode }): Promise<TxResult>;
}
