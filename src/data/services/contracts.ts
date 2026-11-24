/**
 * Service contracts. The UI only ever talks to these interfaces (via `api` in data/index.ts).
 * `mock/` implements them in memory. `src/data/solana` (VITE_DATA=solana) implements the same contracts on:
 *  - StreamService   → stream catalog + LiveKit room events; calls from `onair_calls` on the MagicBlock ephemeral rollup
 *  - CallService     → `onair_calls` place_call (session-signed). 30-second calls: open 12 s, lock, 30 s watch, verdict
 *  - RideService     → `onair_calls` RideRound: join_ride, cash_out, settle_call steps the index
 *  - MarketService   → `onair_markets` over pm-AMM (segment, stream and season markets), buy and sell early
 *  - PerpService     → `onair_perps` bounded turbo perps, Tempo vault as counterparty, mark from pm-AMM (15 s average)
 *  - CoinService     → Meteora DBC pools + `onair_coins` (buy, sell, graduation with LP locked forever)
 *  - VaultService    → `quorum_vaults` + agent log indexer
 *  - ProofService    → `onair_proof` (grades F/C/R/M, frame or checkpoint roots, drand rounds, AI verdicts, panels)
 *  - ResolverService → `onair_proof` stake_resolver, open_dispute, vote
 *  - StudioService   → `onair_core` register_creator / post_bond, LiveKit ingress keys, Bridge feed keys, coin launch
 *  - ShowService     → `onair_proof` commit_questions / reveal for game show packs and the host console
 *  - HouseService    → house runner WebSocket (tick feed), coach cards, replay bundles for Verify replay
 *  - WalletService   → wallet adapter (Phantom/Backpack/Solflare) + eligibility pass
 */
import type { ClipCheck, CoachCard, Coin, Creator, Dispute, HouseTick, LiveCall, Mode, Perp, PerpQuote, Position, Proof, Receipt, ReplayBundle, Resolver, Ride, SegmentMarket, ShowPack, ShowQuestion, Side, Stream, Vault, VaultLogEntry } from "../types";

export type Unsub = () => void;

export interface StreamService {
  list(): Promise<Stream[]>;
  get(id: string): Promise<Stream | undefined>;
  creator(id: string): Creator | undefined;
  segmentMarkets(streamId?: string): Promise<SegmentMarket[]>;
  /** Realtime: current call for a stream (open → closed → watch → resolving → resolved → next). */
  subscribeCall(streamId: string, cb: (c: LiveCall) => void): Unsub;
  subscribeChat(streamId: string, cb: (m: ChatMsg) => void): Unsub;
  sendChat(streamId: string, text: string): void;
}

export interface ChatMsg {
  id: string; who: string; text: string; kind?: "msg" | "call" | "system"; side?: Side; amount?: number;
  /** Solana mode: the sender holds the stream's Show Coin (indexer badge); unset in mock mode. */
  holder?: boolean;
  /** Unit of a call line's amount (Play points or SOL); Play when unset. */
  mode?: Mode;
}

export interface CallService {
  place(input: { callId: string; streamId: string; side: Side; amount: number; mode: Mode }): Promise<Receipt>;
  /** Parimutuel multiplier for a side at today's pools (2% fee from the losing pool, never below 1). */
  multiplier(call: LiveCall, side: Side): number;
}

export interface RideService {
  /** Streams that run a Ride (their bust question is the rung question). */
  streams(): string[];
  subscribe(streamId: string, cb: (r: Ride) => void): Unsub;
  current(streamId: string): Ride | undefined;
  /** Board at the next rung's open phase. */
  join(input: { streamId: string; amount: number; mode: Mode }): Promise<Receipt>;
  /** Cash out at the current index (open phase only). */
  cashOut(positionId: string): Promise<{ payout: number; rungs: number; index: number }>;
}

export interface MarketService {
  list(streamId?: string): Promise<SegmentMarket[]>;
  quote(input: { id: string; side: Side; amount: number }): { shares: number; avg: number; after: number };
  buy(input: { id: string; side: Side; amount: number; mode: Mode }): Promise<Receipt>;
  /** Sell outcome shares back to the pool before the market resolves. */
  sell(positionId: string): Promise<{ proceeds: number }>;
}

export interface PerpService {
  list(): Promise<Perp[]>;
  mark(sym: string): number;
  subscribeMark(sym: string, cb: (p: { time: number; value: number }) => void): Unsub;
  quote(input: { sym: string; side: "LONG" | "SHORT"; collateral: number; lev: number }): PerpQuote;
  open(input: { sym: string; side: "LONG" | "SHORT"; collateral: number; lev: number; mode: Mode }): Promise<Receipt>;
  close(positionId: string): Promise<{ pnl: number }>;
  /** Live PnL for an open position at today's mark (capped at max gain, floored at the collateral). */
  pnl(position: Position, mark?: number): number;
}

export interface CoinService {
  list(): Promise<Coin[]>;
  price(sym: string): number;
  /** The curve itself: SOL per token at s million sold. */
  curvePrice(s: number): number;
  quote(sym: string, sol: number): { tokens: number; avg: number; impact: number; after: number };
  sellQuote(sym: string, tokens: number): { sol: number; avg: number; impact: number; after: number };
  held(sym: string, mode: Mode): number;
  buy(input: { sym: string; sol: number; mode: Mode }): Promise<Receipt>;
  sell(input: { sym: string; tokens: number; mode: Mode }): Promise<{ sol: number; tx: string }>;
}

export interface VaultService {
  list(): Promise<Vault[]>;
  deposit(input: { id: string; amount: number; mode: Mode }): Promise<Receipt>;
  /** Live agent log across vaults: every move with its signers and transaction. */
  subscribeLog(cb: (e: VaultLogEntry) => void): Unsub;
  log(): VaultLogEntry[];
}

export interface ProofService {
  get(callId: string): Promise<Proof | undefined>;
  /**
   * Verify clip: fetch the call's frames and inclusion proofs from the proof worker, re-hash them here and
   * compare with the frame root stored by onair_proof (grade F: the feed verdict on chain). `undefined` means
   * no check can run (mock data), and the UI must not show a verified result.
   */
  verifyClip(callId: string): Promise<ClipCheck | undefined>;
}

export interface ResolverService {
  list(): Promise<Resolver[]>;
  disputes(): Promise<Dispute[]>;
  subscribe(cb: () => void): Unsub;
  /** Joining takes Silver rep and a stake (10,000 points in Play). */
  requirements(mode: Mode): { stake: number; tier: "Silver"; yourTier: "Bronze" | "Silver" | "Gold" };
  join(input: { stake: number; mode: Mode }): Promise<{ tx: string }>;
  /** Bond is 10% of the pot, min 5, max 50 (SOL-equivalent). */
  disputeBond(callId: string): number;
  openDispute(input: { callId: string; mode: Mode }): Promise<Dispute>;
  vote(input: { disputeId: string; uphold: boolean }): Promise<{ tx: string }>;
}

export interface StudioState {
  live: boolean; ingestUrl: string; streamKey?: string;
  bridge?: { game: string; key: string; at: number };
  bond: number; exposure: number; exposureCap: number;
  fees30d: { calls: number; markets: number; coin: number };
  coinLaunched?: string;
}
export interface StudioService {
  state(): StudioState;
  subscribe(cb: () => void): Unsub;
  goLive(): Promise<{ ingestUrl: string; streamKey: string }>;
  endLive(): Promise<void>;
  connectGame(input: { game: string }): Promise<{ key: string }>;
  postBond(input: { amount: number; mode: Mode }): Promise<{ tx: string }>;
  /** Screening swarm signs, then the coin registers and its DBC pool opens. */
  launchCoin(input: { sym: string; name: string; pitch: string; mode: Mode }): AsyncGenerator<{ step: string; ok: boolean }, { tx: string }>;
}

export interface ShowService {
  /** Salts and hashes every answer, then posts the pack's root before air. */
  commitPack(input: { title: string; questions: { q: string; answer: Side }[] }): Promise<ShowPack>;
  pack(): ShowPack | undefined;
  /** Host console: open a question as a call (posts its hash). */
  open(index: number): Promise<{ callId: string; hash: string }>;
  /** Reveal answer and salt; the program re-hashes and settles. */
  reveal(index: number): Promise<{ ok: boolean; question: ShowQuestion }>;
  subscribe(cb: () => void): Unsub;
}

export interface HouseService {
  subscribeTicks(streamId: string, cb: (t: HouseTick) => void): Unsub;
  coaches(streamId: string): CoachCard[];
  subscribeCoaches(streamId: string, cb: (c: CoachCard[]) => void): Unsub;
  /** Replay bundle for a settled house window. */
  replay(callId: string): Promise<ReplayBundle | undefined>;
  /** Re-run the window in the browser and compare with the posted state hash. */
  verify(bundle: ReplayBundle): Promise<{ ok: boolean; hash: string; detail?: string }>;
}

export interface WalletState {
  balance: Record<Mode, number>; positions: Position[]; address: string; eligible: boolean; pnl30: Record<Mode, number>;
  /** Solana mode: 30-day leaderboard rank in the active mode (indexer), when ranked. */
  rank?: number;
}
export interface WalletService {
  get(): WalletState;
  subscribe(cb: () => void): Unsub;
  checkEligibility(): AsyncGenerator<{ step: string; ok: boolean }, boolean>;
  /** Solana mode: connect a Wallet Standard wallet (or the devnet Play burner). Mock has no wallet to connect. */
  connect?(): Promise<string>;
}

export interface Services {
  streams: StreamService; calls: CallService; rides: RideService; markets: MarketService; perps: PerpService; coins: CoinService;
  vaults: VaultService; proof: ProofService; resolvers: ResolverService; studio: StudioService; shows: ShowService; house: HouseService; wallet: WalletService;
}
