/**
 * Service contracts. The UI only ever talks to these interfaces (via `api` in data/index.ts).
 * `mock/` implements them in memory. `src/data/solana` (VITE_DATA=solana) implements the same contracts on:
 *  - StreamService   → stream catalog + LiveKit room events; calls from `onair_calls` on the MagicBlock ephemeral rollup
 *  - CallService     → `onair_calls` place_call (session-signed). 30-second calls: open 20 s, lock, 30 s watch, verdict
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
import type { ClipCheck, CoachCard, Coin, Creator, CreatorProfile, Dispute, HouseTick, LiveCall, Mode, OwnCreator, PerkTier, Perp, PerpQuote, Position, Proof, ProfileInput, Receipt, ReplayBundle, Resolver, Ride, SegmentMarket, ShowPack, ShowQuestion, Side, Stream, Vault, VaultLogEntry, VoidReason } from "../types";

export type Unsub = () => void;

export interface StreamService {
  list(): Promise<Stream[]>;
  /** Solana mode: pick up streams and Show Coins published since the page loaded (a creator's own); false = some entry could not be checked yet (retry soon). */
  refreshCatalog?(): Promise<boolean | void>;
  get(id: string): Promise<Stream | undefined>;
  creator(id: string): Creator | undefined;
  segmentMarkets(streamId?: string): Promise<SegmentMarket[]>;
  /** Realtime: current call for a stream (open → closed → watch → resolving → resolved → next). */
  subscribeCall(streamId: string, cb: (c: LiveCall) => void): Unsub;
  subscribeChat(streamId: string, cb: (m: ChatMsg) => void): Unsub;
  sendChat(streamId: string, text: string): void;
  /** Solana mode: follow a stream with a signed message to the indexer; `follows` lists the app stream ids this wallet follows. */
  follow?(streamId: string): Promise<void>;
  unfollow?(streamId: string): Promise<void>;
  follows?(): Promise<string[]>;
  /** Solana mode: the stream's newest call on the indexer (open: not settled yet; at: unix ms of its latest phase), null when it has none. */
  recentCall?(streamId: string): Promise<{ open: boolean; at: number } | null>;
  /** Solana mode: called with a followed stream's app id when it goes live (indexer push, topic follows:<wallet>). */
  subscribeLive?(cb: (streamId: string) => void): Unsub;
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
  /** Solana mode: what the approval for this call will also do (first quick-call session: budget deposit, key fee, signing cap), shown before the hold. */
  approvalNote?(input: { amount: number; mode: Mode }): Promise<string | undefined>;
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
  sell(positionId: string): Promise<{ proceeds: number; note?: string }>;
  /** A voided market: hand back every YES and NO share held for 0.5 each (7 days from the void). */
  refund(input: { id: string; mode: Mode }): Promise<{ refunded: number; tx: string }>;
}

export interface PerpService {
  list(): Promise<Perp[]>;
  mark(sym: string): number;
  subscribeMark(sym: string, cb: (p: { time: number; value: number }) => void): Unsub;
  quote(input: { sym: string; side: "LONG" | "SHORT"; collateral: number; lev: number }): PerpQuote;
  open(input: { sym: string; side: "LONG" | "SHORT"; collateral: number; lev: number; mode: Mode }): Promise<Receipt>;
  close(positionId: string): Promise<{ pnl: number; note?: string }>;
  /** Live PnL for an open position at today's mark (capped at max gain, floored at the collateral). */
  pnl(position: Position, mark?: number): number;
}

export interface CoinService {
  list(): Promise<Coin[]>;
  price(sym: string): number;
  /** The curve itself: SOL per token at s million sold. */
  curvePrice(s: number): number;
  /**
   * Solana mode: one coin's own DBC curve, read from its pool config (undefined until the pool was read, or when it cannot be derived):
   * price per token at s million sold, the tokens sold at graduation (millions) and the raise that graduates it (SOL-equivalent).
   */
  curve?(sym: string): { priceAt(s: number): number; maxM: number; gradSol: number } | undefined;
  /** Solana mode: the coin's DBC pool has graduated (migrated, or its curve is full), so it has no live curve price (price() is 0). */
  graduated?(sym: string): boolean;
  /** `exact`: Solana mode computed it from the DBC pool's own curve, fee and price; absent = an estimate (the pool could not be read, or its fee is not the flat base fee). */
  quote(sym: string, sol: number): { tokens: number; avg: number; impact: number; after: number; exact?: boolean };
  sellQuote(sym: string, tokens: number): { sol: number; avg: number; impact: number; after: number; exact?: boolean };
  /** Save a perk level of the creator's own coin (index undefined = add; max 6 perks; `hold` ascending required). */
  savePerk?(i: { sym: string; index?: number; perk: PerkTier; mode: Mode }): Promise<{ tx?: string }>;
  held(sym: string, mode: Mode): number;
  /**
   * Solana mode: has the coin's metadata (and image) changed since the screener judged it? The agents refetch the screened URI and compare digests
   * (cached 5 min there). "changed": the screening no longer describes what the page shows, and buying is refused until it is screened again.
   */
  screening?(sym: string, mode: Mode): Promise<{ status: "unchanged" | "changed" | "unavailable" | "unknown" } | undefined>;
  /** Solana mode: lock the wallet's tokens of `sym` on a side of a holder vote (option 0 is the first option), until the vote ends. */
  castVote?(input: { sym: string; voteId: string; option: 0 | 1; mode: Mode }): Promise<{ tx: string; locked: number }>;
  /** Solana mode: settle an ended vote, or take the tokens a lock holds back once it ended. */
  settleVote?(input: { sym: string; voteId: string; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: back a creator fund (a viewer challenge) with `amount` in the mode's unit. */
  backFund?(input: { sym: string; fundId: string; amount: number; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: a backer's refund of a failed or unfunded fund. */
  refundFund?(input: { sym: string; fundId: string; mode: Mode }): Promise<{ tx: string; refunded: number }>;
  /** Solana mode: the coin creator proposes the holder vote that releases a fund's next milestone. */
  proposeRelease?(input: { sym: string; fundId: string; mode: Mode }): Promise<{ tx: string; vote: string }>;
  /** Solana mode: settle the fund's next milestone with its ended release vote (pays the creator, or starts the failure grace). */
  releaseMilestone?(input: { sym: string; fundId: string; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: a backer approves or rejects the fund's next milestone. */
  backerVote?(input: { sym: string; fundId: string; approve: boolean; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: a holder with 1% of the supply cancels a passed spend vote during its timelock. */
  vetoVote?(input: { sym: string; voteId: string; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: take the tokens staked against a spend vote back once the veto lock ran out. */
  releaseVeto?(input: { sym: string; voteId: string; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: pay a passed spend vote to its payee (permissionless once the payee timelock ran). */
  payoutSpend?(input: { sym: string; voteId: string; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: collect the coin's partner fees into its holder fund: the DBC surplus, the migration fee, or the pool-creation fee (permissionless). */
  claimFees?(input: { sym: string; kind: "surplus" | "migration" | "creation"; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: every fund of a coin, newest first (the stream room lists them as challenges). */
  funds?(sym: string, mode: Mode): Promise<(NonNullable<Coin["fund"]> & { chain: NonNullable<NonNullable<Coin["fund"]>["chain"]> })[]>;
  buy(input: { sym: string; sol: number; mode: Mode }): Promise<Receipt>;
  sell(input: { sym: string; tokens: number; mode: Mode }): Promise<{ sol: number; tx: string; note?: string }>;
}

export interface VaultService {
  list(): Promise<Vault[]>;
  deposit(input: { id: string; amount: number; mode: Mode }): Promise<Receipt>;
  /** Live agent log across vaults: every move with its signers and transaction. */
  subscribeLog(cb: (e: VaultLogEntry) => void): Unsub;
  log(): VaultLogEntry[];
  /** Solana mode: the exit queue. `mine` is the owner's shares and queued withdraw requests; request / cancel move shares in and out of the queue. */
  mine?(id: string, mode: Mode): Promise<{ shares: number; /** what the held shares are worth now (the vault's NAV, in the mode's unit); absent when the NAV cannot be read */ value?: number; requests: { id: string; shares: number; value?: number; readyAt: number }[] }>;
  requestWithdraw?(input: { id: string; mode: Mode; fraction: number }): Promise<{ tx: string }>;
  cancelWithdraw?(input: { id: string; mode: Mode; request: string }): Promise<{ tx: string }>;
}

export interface ProofService {
  get(callId: string): Promise<Proof | undefined>;
  /**
   * Verify clip: fetch the call's frames and inclusion proofs from the proof worker, re-hash them here and
   * compare with the frame root stored by onair_proof (grade F: the feed verdict on chain). `undefined` means
   * no check can run (mock data), and the UI must not show a verified result.
   */
  verifyClip(callId: string): Promise<ClipCheck | undefined>;
  /** Solana mode: the latest settled calls across the catalog's streams (indexer), newest first, for the Home proof band. */
  recent?(limit: number): Promise<{ id: string; question: string; outcome?: Side; voided?: boolean; result?: Side; voidReason?: VoidReason }[]>;
}

export interface ResolverService {
  list(): Promise<Resolver[]>;
  disputes(): Promise<Dispute[]>;
  subscribe(cb: () => void): Unsub;
  /** Joining takes Silver rep and a stake. On solana the stake is paid in points (PTS) in Play (10,000 by default) and in wrapped SOL in Real (0.5 SOL by default), both read from the chain; each mode has its own resolver pool. */
  requirements(mode: Mode): { stake: number; tier: "Silver"; yourTier: "Bronze" | "Silver" | "Gold" };
  join(input: { stake: number; mode: Mode }): Promise<{ tx: string }>;
  /** Solana mode: the wallet's own resolver stake and where its exit stands (undefined when it is not staked). `exitReadyAt` is unix ms. */
  self?(): Promise<{ stake: number; exitRequestedAt?: number; exitReadyAt?: number } | undefined>;
  /** Solana mode: announce an exit (the stake stays drawable for the exit delay), then take the stake back with `unstake`. */
  requestExit?(): Promise<{ tx: string }>;
  unstake?(): Promise<{ tx: string }>;
  /** Solana mode: take an announced exit back (the stake stays in the registry and drawable). */
  cancelExit?(): Promise<{ tx: string }>;
  /** Solana mode: pull the bond or reward a ruling parked in the escrow for this wallet (claim_dispute_refund). */
  claimRefund?(input: { disputeId: string }): Promise<{ tx: string }>;
  /** Bond is 10% of the pot, at least 0.05 and at most 0.5 SOL-equivalent (5 to 50 dispute units: 0.01 SOL in Real, 1 point in Play). */
  disputeBond(callId: string): number;
  openDispute(input: { callId: string; mode: Mode }): Promise<Dispute>;
  vote(input: { disputeId: string; uphold: boolean }): Promise<{ tx: string }>;
}

export interface StudioState {
  live: boolean; ingestUrl: string; streamKey?: string;
  /** MediaMTX takes one encoder at a time: set while the stream server recently refused one because the other ("obs" or "phone") was live. */
  encoderBlockedBy?: "obs" | "phone";
  bridge?: { game: string; key: string; at: number };
  bond: number; exposure: number; exposureCap: number;
  fees30d: { calls: number; markets: number; coin: number };
  /** Solana mode: which of fees30d has a real source (the indexer's settled calls for `calls`); a source marked false is not shown. Unset = all (mock). */
  fees30dKnown?: { calls: boolean; markets: boolean; coin: boolean };
  coinLaunched?: string;
  /** Stream id of the connected creator (appended, creator flow). */
  streamId?: string;
  /** SOL-equivalent the creator has lost to slashing (appended, creator flow). */
  slashed?: number;
  /** Calls the creator has put on air (appended, creator flow). Never reset by going off air; the setup checklist reads it. */
  callsAired?: number;
  /** The creator's profile, mirrored here so useStudio() re-renders when it changes (appended, creator flow). */
  profile?: CreatorProfile;
  /** Solana mode: ticker of the connected creator's registered Show Coin (read from the chain), so the Show Coin tab shows the real coin. */
  coinSym?: string;
  // ---- appended (wave 3: Studio on chain). Optional so older consumers keep working.
  /** "sample": mock data, nothing on chain. "chain": read from the cluster. */
  source?: "sample" | "chain";
  /** onair_core Creator account exists for the connected wallet. */
  registered?: boolean;
  /** Mode the bond, exposure and cap numbers belong to (they are SOL-equivalent, like the rest of the UI). */
  bondMode?: Mode;
  /**
   * How the encoder reaches Onair, from the proof worker: LiveKit ingress, the worker's own RTMP listener, or MediaMTX (OBS over RTMP, the
   * phone over WHIP, viewers over HLS). `whip` is known before a session (GET /studio/config): the phone camera has somewhere to send.
   * `whipToken` is the WHIP bearer token (default: the stream key); `hlsUrl` is where viewers watch; `obs` holds the two OBS fields when they
   * are not simply ingestUrl + streamKey (MediaMTX: the key rides in the server URL and the OBS stream key stays empty).
   */
  ingest?: {
    kind: "livekit" | "rtmp" | "mediamtx" | "sample"; whip?: boolean; whipUrl?: string; whipToken?: string; hlsUrl?: string; obs?: { server: string; streamKey: string };
    proof: "running" | "off" | "sample"; frameRoots?: boolean;
  };
  /** The creator's onair_calls stream for the active mode. */
  streamAddress?: string;
  /** Feed key on chain (public key of the Bridge or the proof worker). */
  feedKey?: string;
  /** Bridge connection: from the relay when one is configured, otherwise only what the chain shows. */
  bridgeStatus?: { state: "connected" | "offline" | "key-on-chain" | "no-key"; via: "relay" | "chain" | "sample"; game?: string; lastEventAt?: number };
  /** Unix ms when withdraw_bond is allowed again (core bond_cooldown after the last exposure change). */
  cooldownEndsAt?: number;
  disputesOpen?: number;
  /** Bond that can leave now (no exposure, no open dispute, cooldown over), SOL-equivalent. */
  withdrawable?: number;
  /** Result of the last coin screening. `sample` in mock mode. `heldReason` says why a held screening could not finish (short, plain text). */
  screening?: { status: "passed" | "failed" | "held"; checks: { id: string; pass: boolean; detail?: string }[]; signer?: string; tx?: string; sample?: boolean; heldReason?: string };
}
export interface StudioService {
  state(): StudioState;
  subscribe(cb: () => void): Unsub;
  /** The creator's profile, undefined until one exists. */
  profile(): CreatorProfile | undefined;
  /** Solana: needs a connected wallet; throws if the handle is invalid or taken. */
  saveProfile(input: ProfileInput): Promise<CreatorProfile>;
  /** The creator's stream and Show Coin, undefined until a profile exists. */
  own(): OwnCreator | undefined;
  /** Mock only: create a demo creator profile. */
  startDemo?(): Promise<CreatorProfile>;
  /** Mock only: back to "new creator". */
  resetDemo?(): void;
  /** Solana mode: `allowScreenShare` lets the worker use a screen share when there is no camera (off by default; frames are public). */
  goLive(opts?: { allowScreenShare?: boolean }): Promise<{ ingestUrl: string; streamKey: string }>;
  endLive(): Promise<void>;
  /** `key` (appended): the Bridge's public key, pasted by the streamer; it becomes the feed key on chain. */
  connectGame(input: { game: string; key?: string }): Promise<{ key: string }>;
  postBond(input: { amount: number; mode: Mode }): Promise<{ tx: string }>;
  /** Appended: withdraw bond (amount in the mode's unit). Refused while exposure or a dispute is open, or in cooldown. */
  withdrawBond?(input: { amount: number; mode: Mode }): Promise<{ tx: string }>;
  /** Screening swarm signs, then the coin registers and its DBC pool opens. */
  launchCoin(input: { sym: string; name: string; pitch: string; mode: Mode }): AsyncGenerator<{ step: string; ok: boolean }, { tx: string }>;
}

/** A host console row: the call opened for one pack question (appended, wave 3). */
export interface HostCall {
  callId: string;
  status: "open" | "locked" | "settled" | "void";
  /** Pools in SOL-equivalent. */
  yes: number; no: number;
  lockAt: number; watchEndsAt: number;
  revealed?: boolean; answer?: Side; ok?: boolean;
  verdict?: "provisional" | "final" | "disputed" | "overturned";
  disputeEndsAt?: number;
  tx?: string;
}
/** A dispute raised against one of the creator's verdicts (appended, wave 3). */
export interface CreatorDispute {
  id: string; callId: string; question?: string; bond: number; mode: Mode; opener: string;
  /** "lapsed": no panel was drawn in time (onair_proof LAPSE_SECS); the verdict stands and the bond went back. */
  status: "open" | "upheld" | "overturned" | "lapsed"; openedAt: number;
  panel?: { closesAt: number; votes: number; seats: number; tallied: boolean };
  /** Unix ms from which anyone may lapse an open dispute that still has no panel. */
  lapseAt?: number;
  /** What the console can crank: seat the panel, rule once it closed, or lapse it once no panel came in time. */
  next?: "draw" | "rule" | "lapse";
}
/** What the Studio's Launch tab puts on air (P6-01). */
export type LaunchTemplate = "call" | "seg" | "ou" | "h2h" | "show" | "perp" | "chal" | "vote";
export interface LaunchInput {
  template: LaunchTemplate;
  /** The question or title typed in step 2. */
  question: string;
  /** The Settings step's length. */
  dur: "30s" | "5m" | "Segment" | "Stream";
  /** The Settings step's max exposure, SOL-equivalent. */
  exposure: number;
  mode: Mode;
}
export interface LaunchResult {
  /** What was opened on chain. */
  kind: "call" | "market" | "perp" | "show" | "fund" | "vote";
  /** Its address (call, market link, perp market, fund or vote). */
  id: string;
  tx: string;
  /** Toast title and body. */
  title: string; body: string;
}
export interface ShowService {
  /**
   * Solana mode: really open what the Launch tab's template names, on chain (call: open_call + proof worker; segment, over/under, head to head: a funded
   * market; season perp: a funded market and its perp; game show: the next question of the committed pack; viewer challenge: a one-milestone creator
   * fund on the creator's coin; holder vote: a coin vote). Absent in mock mode, where the tab only shows its sample toast.
   */
  launch?(input: LaunchInput): Promise<LaunchResult>;
  /** Salts and hashes every answer, then posts the pack's root before air. */
  commitPack(input: { title: string; questions: { q: string; answer: Side; /** Bridge-judged question: the game template and params published with the text. */ template?: string; params?: Record<string, unknown> }[] }): Promise<ShowPack>;
  pack(): ShowPack | undefined;
  /** Solana mode: find this wallet's newest pack again from its encrypted backup (the browser copy was lost). Undefined when there is none. */
  recoverPack?(): Promise<ShowPack | undefined>;
  /** Solana mode: the backups the last recoverPack() found but could not open or read (a pack sealed under a key this wallet cannot reproduce, a service error), root and reason. */
  recoverIssues?(): { root: string; reason: string }[];
  /** Solana mode: calls whose frame proofs the worker could not take because this creator has no real bond (the worker's payer covers bonded creators only); undefined when none are waiting. */
  frameFees?(): { unfunded: number; perCallLamports: number; payer: string; minBondLamports: number } | undefined;
  /** Solana mode: prepay the frame fee of `calls` calls from the creator's own wallet (one transfer to the worker's payer), then register the waiting calls. */
  payFrameFees?(calls?: number): Promise<{ credit: number; paid: number; calls: number; remaining: number }>;
  /** Solana mode: back the sealed pack up to the indexer again after a failed backup; gives the backup state. */
  backupPack?(): Promise<{ state: "saved" | "failed"; reason?: string; at: number } | undefined>;
  /**
   * Solana mode: open ONE call whose question is a Bridge template's canonical sentence (sha256 of it goes on chain) and publish template and params
   * with it, so the creator's Bridge pins the call and judges it from the signed game feed (Grade F). Absent in mock mode.
   */
  openBridgeCall?(input: { template: string; params?: Record<string, string> }): Promise<{ callId: string; question: string }>;
  /** Host console: open a question as a call (posts its hash). */
  open(index: number): Promise<{ callId: string; hash: string }>;
  /** Reveal answer and salt; the program re-hashes and settles. */
  reveal(index: number): Promise<{ ok: boolean; question: ShowQuestion }>;
  subscribe(cb: () => void): Unsub;
  // ---- appended (wave 3)
  /** Live state of each opened question's call, by question index. */
  calls?(): Record<number, HostCall>;
  /** Settle a revealed call once its watch window is over (permissionless settle_call). */
  settle?(index: number): Promise<{ tx: string }>;
  /** Disputes raised against this creator's verdicts. */
  disputes?(): CreatorDispute[];
  /** Crank a dispute: seat its panel or rule on it. */
  advanceDispute?(id: string): Promise<{ tx: string }>;
}

export interface HouseService {
  subscribeTicks(streamId: string, cb: (t: HouseTick) => void): Unsub;
  coaches(streamId: string): CoachCard[];
  subscribeCoaches(streamId: string, cb: (c: CoachCard[]) => void): Unsub;
  /** Solana mode: whether the live house feed is flowing for this channel. Without it there is nothing to show and calls on the channel are closed. Mock: always true. */
  online?(streamId: string): boolean;
  /** Solana mode: what the live window's play depends on ("gateway-attested" or "operator-trusted"), from the feed's own events, so a call shows it while it is open. */
  trust?(streamId: string): string | undefined;
  /** Solana mode: read the house runner's /status for this channel while it is on screen (once now, every 60 s, 8 s while a note shows; errors ignored). Returns the stop. */
  watch?(streamId: string): Unsub;
  /** Solana mode: why a channel with no call has none: "Starting up, first call in a few seconds" or "Paused: house wallet is being topped up". */
  note?(streamId: string): string | undefined;
  /** Replay bundle for a settled house window. */
  replay(callId: string): Promise<ReplayBundle | undefined>;
  /** Re-run the window in the browser and compare with the posted state hash. */
  verify(bundle: ReplayBundle): Promise<{ ok: boolean; hash: string; detail?: string; /** Solana mode: "re-run" when the window was replayed from its seed, "signature chain" when only the signed checkpoints were checked. */ method?: "re-run" | "signature chain"; /** What the window's play depends on after the replay: "gateway-attested" only when the LLM moves were independently checked, else "operator-trusted" (P4-01). */ trust?: "deterministic" | "gateway-attested" | "operator-trusted"; /** How LLM moves were independently checked: re-derived by the committed local model, or signed by an independently pinned gateway key. */ attest?: "rederived" | "expected-key" | null; /** false when the replay is sound and tied to the call but its LLM moves are only operator-trusted (shown as a passed replay with that label, never as a mismatch). */ independent?: boolean; /** false when a Higher or Lower window is sound and tied to the call but its pack seed has no earlier call on chain to be pinned to (the first pack after a restart). */ seedPinned?: boolean }>;
}

export interface WalletState {
  balance: Record<Mode, number>; positions: Position[]; address: string; eligible: boolean; pnl30: Record<Mode, number>;
  /** Solana mode: 30-day leaderboard rank in the active mode (indexer), when ranked. */
  rank?: number;
  /** Solana mode: settled calls waiting for a claim into the app wallet, and wrongly settled ones owed a dispute payout (counts). */
  claimable?: { wins: number; disputes: number };
  /** Solana mode: what the app wallet (the internal balance) holds per mode, SOL-equivalent, as opposed to the owner's own tokens. */
  appWallet?: Record<Mode, number>;
  /** Solana mode, Real: wrapped SOL in the owner's own token account (a sale whose unwrap did not go through); Withdraw turns it into SOL. */
  wrappedSol?: number;
  /** Solana mode: false when a real wallet (not the devnet Play burner) is connected, so the free points button is not offered; unset = not connected yet. */
  freePoints?: boolean;
  /** Solana mode, devnet / localnet: the connected wallet is the test wallet whose key is saved in this browser (the burner). */
  testWallet?: boolean;
  /** Solana mode, Play burner: the fee SOL it holds (devnet SOL). Below ~0.01 a send is refused, and the call sheet offers "Get fee SOL". */
  feeSol?: number;
}
/** What "Get free points" did (Solana mode, Play burner). `points: "already"` only when today's claim was really made earlier. */
export interface FreePointsResult { sol: "ok" | "funded" | "failed" | "skipped"; points: "claimed" | "already" | "failed" | "skipped"; error?: string }
export interface WalletService {
  get(): WalletState;
  subscribe(cb: () => void): Unsub;
  checkEligibility(): AsyncGenerator<{ step: string; ok: boolean }, boolean>;
  /** Solana mode: connect a Wallet Standard wallet (or the devnet Play burner). Mock has no wallet to connect. */
  connect?(): Promise<string>;
  /** Solana mode, Play burner: top up fee SOL and claim today's points; says what happened (never throws for a faucet or claim refusal). */
  freePoints?(): Promise<FreePointsResult>;
  /** Solana mode: send the app wallet balance in `mode` back to the owner's own wallet (Real: as SOL) and end any session key. */
  withdraw?(input: { mode: Mode }): Promise<{ tx: string; amount: number }>;
  /** Solana mode, devnet / localnet: disconnect the test wallet and delete its key from this browser (its test SOL and points stay on that key). */
  forgetTestWallet?(): Promise<void>;
  /** Solana mode: claim settled wins and overturned-verdict dispute payouts into the app wallet (one approval each when no session key is live). */
  claimDue?(): Promise<{ claimed: number }>;
}

export interface Services {
  streams: StreamService; calls: CallService; rides: RideService; markets: MarketService; perps: PerpService; coins: CoinService;
  vaults: VaultService; proof: ProofService; resolvers: ResolverService; studio: StudioService; shows: ShowService; house: HouseService; wallet: WalletService;
}
