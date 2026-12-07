/** Domain model. These types are the contract between UI and the data layer. */
export type Mode = "play" | "real";
export type Side = "YES" | "NO";
export type Category = "IRL" | "Gaming" | "Game Shows" | "Live TV" | "Sports" | "Music";

/** Bond, exposure and cap are in SOL-equivalent units (Play shows them as points, 1 SOL = 100 pts). */
export interface Creator { id: string; name: string; handle: string; hue: string; verified: boolean; coin?: string; bond: number; exposure: number; exposureCap: number; house?: boolean; demo?: boolean }

/** "creator" streams come in over LiveKit; "house" streams are Onair's own channels drawn in the browser from the house tick feed. */
export type StreamKind = "creator" | "house";
export type StreamRenderer = "livekit" | "botball" | "chess" | "show";

export interface Stream {
  id: string;
  title: string;
  creatorId: string;
  category: Category;
  kind: StreamKind;
  renderer: StreamRenderer;
  video: string; // url to looping clip (creator streams)
  poster: string;
  vertical?: boolean;
  viewers: number;
  coin?: string;
  tagline: string;
  markets: number;
  segment: string; // e.g. "Round 7 of 12"
  /** How a call on this stream settles: F feed, C commit, R replay, M moment (AI + panel). */
  grade: ProofGrade;
  /** "Bring your own game" examples that stay switched off until the game's publisher says yes in writing. */
  notCleared?: boolean;
  /** Streams with a Ride: the bust question each rung asks. */
  bust?: string;
  /** Solana mode: unix seconds until which the void-rate gate keeps this channel closed (set only while it is in the future). */
  voidGateUntil?: number;
}

/**
 * open: calls accepted (20 s) → closed: locked, waiting for the window to start (house channels wait for the drand round)
 * → watch: the 30-second window plays → resolving: verdict (about 4 s) → resolved: paid, next call opens.
 */
export type CallStatus = "open" | "closed" | "watch" | "resolving" | "resolved";

export interface LiveCall {
  id: string; // e.g. "#48213"
  streamId: string;
  question: string;
  opensAt: number;
  /** Same instant as lockAt. Kept because every countdown in the UI counts down to it. */
  closesAt: number;
  lockAt: number;
  /** When the 30-second window starts (lock + beacon delay on house channels). */
  watchAt: number;
  watchEndsAt: number;
  yesPool: number; // SOL-denominated (points = SOL*100)
  noPool: number;
  status: CallStatus;
  outcome?: Side;
  /** A house window whose secret was never revealed voids and refunds; the operator's bond pays the players their share and, on a seeded window, a seed bonus (2x the seed, at most the players' stake) to the Sentinel side (HouseVoidPenalized.seed_bonus). A void made by a dispute ruling costs the operator nothing. */
  voided?: boolean;
  /**
   * A call voided only because nobody called it (`voidReason` "no_callers") or nobody called the winning side ("no_winners") still had a
   * signed verdict: its side. Every stake was refunded all the same, so `voided` stays true. Unset for any other void.
   */
  result?: Side;
  voidReason?: VoidReason;
  history: Side[];
  /** drand round fixed at lock (house channels). */
  drandRound?: number;
}

/** Why a call refunded although its verdict was YES / NO (onair_calls void_reason NO_CALLERS 2, NO_WINNERS 3). */
export type VoidReason = "no_callers" | "no_winners";

export interface SegmentMarket {
  /** `volume`: the liquidity in the pool, SOL-equivalent (the indexer's LiquidityDeposited sum; Play shows it x100 as points). Not traded volume. */
  id: string; streamId: string; question: string; yes: number; volume: number; closesIn: string; kind: "Segment" | "Stream" | "Season";
  /** When trading stops (unix ms, the chain's end_ts); unset when no source says. */
  endsAt?: number;
  /** Trading is over: past its end, resolved, voided or collected. Buys and sells are refused by the program from then on. */
  ended?: boolean;
  /** Resolved: the side that won. */
  outcome?: Side;
  /** Voided (a VOID verdict, or no verdict 2 days after the end): each YES or NO share refunds 0.5 until refundEndsAt (ms). */
  voided?: boolean; refundEndsAt?: number;
}

/** Bounded turbo perp on a market's odds. Mark is the YES price in cents. */
export interface Perp {
  sym: string; title: string; streamId: string; mark: number; change24h: number; oi: number;
  /** Hourly borrow fee on notional, as a fraction (0.0002 = 0.02% per hour). Replaces funding. */
  borrowPerHour: number;
  /** Moment markets (odds jump on one event) cap gain at 2x collateral; continuous ones at 3x. */
  moment: boolean;
  series: { time: number; value: number }[];
  /** On chain (wave 1h): open notional cap per side at a 50% price, and the notional each side can still open at the mark (mode units). */
  oiCap?: number;
  room?: { long: number; short: number };
  /** The window (s) the mark averages the pm-AMM price over (PerpMarket.twap_window_secs); unset when no source says. */
  twapSecs?: number | null;
  /** How often a new mark lands (s): the median gap between recent mark samples (the mock ticks every second); unset = unknown. */
  markEverySecs?: number | null;
  /** When the last mark landed (unix ms, PerpMarket.last_mark_ts); unset = unknown. */
  lastMarkAt?: number | null;
  /** PerpMarket.cut_ts (unix ms): the perp is cut and settles after it; unset = unknown. */
  cutAt?: number | null;
  /** When opens stop (unix ms): cut_ts less PerpMarket.close_only_secs; only closes go through from then. Unset = unknown (use cutAt). */
  closeOnlyAt?: number | null;
  /** The perp has settled (PerpMarket.settled_at, or the indexer's settle_kind). */
  settled?: boolean;
}
export interface PerpQuote { notional: number; openFee: number; knockOut: number; maxGain: number; maxGainAt: number; borrowPerHour: number; maxLev: number; lev: number }

/** One rung of a Show Coin's holder ladder. `tier` is the holder level ("Fan" … "Co-host"); `hold` is tokens needed. */
export interface PerkTier { tier: string; name: string; hold: number; desc: string; icon: "chat" | "vote" | "spark" | "gift" | "studio" }
export interface Vote {
  id: string; q: string; options: [string, string]; split: number; endsIn: string; spawnsMarket: boolean;
  /** Solana mode: when the vote ends (unix ms, from the chain). */
  endsAt?: number;
  /** Solana mode: the vote on chain (a holder's tokens are locked on a side until it ends). */
  chain?: { open: boolean; passed?: boolean; canExecute: boolean; /** A passed spend vote (holder fund or holder base): it can be paid out once its payee timelock ran, and a holder with 1% of the supply may veto it while it runs. */ spend?: { canPay: boolean; canVeto: boolean; timelockEndsAt?: number; /** the vote is still open: a veto staked now counts twice and decides when the vote is settled */ vetoWhileOpen?: boolean; /** while open: the stake still counts twice (false in the vote's last 5 minutes, when it counts once) */ vetoDoubles?: boolean; vetoed?: boolean; /** the wallet staked tokens against it (held in the vote's escrow) and whether the lock ran out so they can be taken back */ vetoStaked?: boolean; canReleaseVeto?: boolean }; /** the wallet's own lock: side, and whether it can take its tokens back */ mine?: { option: number; canUnlock: boolean }; /** yes and no tokens locked, whole tokens */ tally: [number, number] };
}
export interface Coin {
  sym: string; name: string; creatorId: string; hue: string;
  /** The one-line reason to hold, shown wherever the coin is pitched. */
  pitch: string;
  /** Which level the pitch comes from (index into perks). */
  pitchAt?: number;
  supply: number; maxSupply: number; // in millions of tokens; maxSupply is the graduation point
  holders: number; change24h: number;
  /** What change24h measures (Solana mode): the last 24 h, or since launch for a coin younger than a day. Unset = 24 h. */
  changeBasis?: "24h" | "since_launch";
  perks: PerkTier[]; votes: Vote[];
  fund?: {
    title: string; raised: number; goal: number; backers: number;
    /** Solana mode: the fund on chain (SOL-equivalent amounts above). */
    chain?: ChainFundState;
  };
  topHolders: { name: string; amount: number }[];
  /**
   * Solana mode: which figures have a real source yet. A figure marked false is unknown (shown as "—", not as 0): supply and
   * maxSupply until the coin's DBC pool was read, holders and change24h when the indexer has no number for them. Unset = all known (mock).
   */
  known?: { supply?: boolean; holders?: boolean; change24h?: boolean };
}

/** A creator fund on chain (a viewer challenge is one with a single milestone). */
export interface ChainFundState {
  id: string; status: "raising" | "funded" | "done" | "failed"; deadline: number; released: number;
  /** What the wallet put in (SOL-equivalent), and what it can do now. */
  mine?: number; canBack: boolean; canRefund: boolean;
  /** Creator side: the fund is funded and its deadline passed, so the creator may propose the release vote of the next milestone (P3-03). */
  canProposeRelease?: boolean;
  /** A holder vote to release the next milestone: still open (`open`), or ended and ready to settle on the fund (`canRelease`). */
  release?: { vote: string; open: boolean; canRelease: boolean; /** a passed vote the backers have not approved yet: settling waits (ms) until they do or until this time, with the reason */ releaseWaitsUntil?: number; releaseNote?: string };
  /** A backer (not the creator) may approve or reject the next milestone; `voted` is what this wallet chose (P3-01). */
  canBackerVote?: boolean; backerVoted?: "yes" | "no";
}
export interface Vault { id: string; name: string; tagline: string; navChange30d: number; tvl: number; agents: number; quorum: [number, number]; risk: "Low" | "Medium" | "High"; drawdown: number; alloc: [string, number][]; series: number[]; log: [string, string][] }
export interface VaultLogEntry { id: string; vault: string; agent: string; text: string; signed: [number, number]; tx: string; at: number }

export type PositionKind = "call" | "perp" | "coin" | "ride" | "market" | "vault";
export interface Position {
  id: string; kind: PositionKind;
  label: string; side?: Side | "LONG" | "SHORT"; size: number; entry: number; lev?: number; sym?: string;
  callId?: string; streamId?: string; status: "pending" | "open" | "won" | "lost" | "closed"; payout?: number; tx?: string; mode: Mode; at: number;
  /** perps: knock-out and gain cap fixed at open */
  knockOut?: number; maxGain?: number;
  /** rides: ride id, rung joined at (entry holds the index at entry) and rungs survived when it ended */
  rideId?: string; rung?: number; rungs?: number;
  /** markets: market id and shares held */
  marketId?: string; shares?: number;
}

export type ProofGrade = "F" | "C" | "R" | "M";
export interface ProofStep { key: string; label: string; detail: string; state: "done" | "active" | "todo" }
export interface Proof {
  callId: string; question: string;
  /** Unset until a verdict is posted (the sheet shows "Pending"); never defaulted to YES. */
  outcome?: Side; confidence: number;
  grade: ProofGrade;
  steps: ProofStep[]; frames: string[]; resolvers: { name: string; vote: Side; stake: number }[];
  /** Grade F and R: the signature from the bonded feed key (Bridge or house runner). */
  feedSig?: string;
  /** Frame root (video streams) or state checkpoint root (house channels), one per call. */
  root: { kind: "frame" | "checkpoint"; hash: string };
  drandRound?: number;
  /** Grade R: replay bundle anyone can re-run in the browser. */
  replayUrl?: string;
  disputeEndsAt: number; slot: number; sig: string;
  /** The verdict is VOID (refunds); with `provisional` it can still be disputed (a review panel with no seat majority). */
  voided?: boolean; provisional?: boolean;
  /** A verdict is posted on chain (provisional or final). False while the call is still being decided. */
  verdictIn?: boolean;
}

/** Result of Verify clip: frames re-hashed in the browser and checked against the on-chain root. */
export interface ClipCheck { ok: boolean; checked: number; total: number; detail: string; /** What the check proved, for the toast title. */ title?: string }

export interface Receipt { ok: true; tx: string; at: number; position: Position }

/* ---------------- Ride ---------------- */
export interface RideRung { rung: number; step: number; survived: boolean; callId: string }
export interface Ride {
  id: string; streamId: string; question: string;
  rung: number; index: number;
  riders: number; survivePool: number; bustPool: number; // SOL-equivalent
  phase: "boarding" | "locked" | "watch" | "verdict" | "bust";
  history: RideRung[];
  /** next step if the current rung survives at today's pools */
  nextStep: number;
  /** current rung's call id */
  callId: string;
}

/* ---------------- Studio / shows / resolvers / house ---------------- */
export interface ShowQuestion { q: string; answer: Side; salt: string; hash?: string; /** Bridge-judged calls: the game template and its params, published with the question text so the relay can hand the call to the creator's Bridge. */ template?: string; params?: Record<string, unknown> }
export interface ShowPack { id: string; title: string; root: string; questions: ShowQuestion[]; committedAt: number; /** Solana mode: whether the sealed backup reached the indexer (the pack always stays on this device). */ backup?: { state: "saved" | "failed"; reason?: string; at: number } }
export type ResolverTier = "Bronze" | "Silver" | "Gold";
export interface Resolver { name: string; tier: ResolverTier; stake: number; accuracy: number; votes: number; house?: boolean; you?: boolean; status: "active" | "panel" | "cooldown"; /** Solana mode: the pool the stake sits in (Play stakes points, Real stakes wrapped SOL); `stake` is SOL-equivalent either way. */ mode?: Mode }
export interface Dispute { /** Solana mode: a bond or reward the ruling parked in the escrow for this wallet (SOL-equivalent): claim_dispute_refund pulls it. */ refundDue?: number; id: string; callId: string; question: string; bond: number; opener: string; status: "open" | "upheld" | "rejected"; endsAt: number; votes: { uphold: number; reject: number }; panel: number; marketSubject?: boolean; /** The stream of the disputed call, when this app knows it (the stream room lists its challenges). */ streamId?: string }

export interface BotballTick { kind: "botball"; t: number; ball: [number, number]; cars: { team: "red" | "blue"; x: number; y: number; a: number }[]; score: { red: number; blue: number } }
export interface ChessTick { kind: "chess"; t: number; board: string[]; lastMove?: [number, number]; evalCp: number; moveNo: number; white: string; black: string; illegal: { white: number; black: number } }
export interface ShowTick { kind: "show"; t: number; prompt: string; value: string; revealed?: Side; chain: number }
export type HouseTick = BotballTick | ChessTick | ShowTick;
export interface CoachCard { team: "red" | "blue"; coach: string; card: string; reason: string }
export interface ReplayBundle { callId: string; streamId: string; seed: number; drandRound: number; checkpoints: string[]; stateHash: string; events: { t: number; what: string }[]; /** Solana mode: who this window's play depends on ("operator-trusted" for an LLM headline game, "gateway-attested"); absent for a fully replayable window. */ trust?: string }

/* ---------------- creator profile (Become a creator) ---------------- */
export type CreatorKind = "IRL" | "Game show" | "Game stream";
export interface CreatorProfile { name: string; handle: string; kind: CreatorKind; hue: string; avatar?: string /* data: URL, <= 24 KB, 128px */; demo?: boolean; wallet?: string; createdAt: number }
export interface ProfileInput { name: string; handle: string; kind: CreatorKind; avatar?: string }
export interface EarningRow { id: "calls" | "markets" | "coin"; label: string; rate: string; amount: number /* SOL-equivalent, 30d */ }
export interface EarningsBreakdown { rows: EarningRow[]; total: number }
export interface OwnCreator { creator: Creator; stream: Stream; coin?: Coin }
