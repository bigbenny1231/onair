/** Domain model. These types are the contract between UI and the data layer. */
export type Mode = "play" | "real";
export type Side = "YES" | "NO";
export type Category = "IRL" | "Gaming" | "Game Shows" | "Live TV" | "Chance" | "Sports" | "Music";

export interface Creator { id: string; name: string; handle: string; hue: string; verified: boolean; coin?: string; bondUsdc: number; exposureUsdc: number; exposureCap: number }

export interface Stream {
  id: string;
  title: string;
  creatorId: string;
  category: Category;
  video: string; // url to looping clip
  poster: string;
  vertical?: boolean;
  viewers: number;
  coin?: string;
  tagline: string;
  markets: number;
  segment: string; // e.g. "Round 7 of 12"
}

export type CallStatus = "open" | "closed" | "resolving" | "resolved";

export interface LiveCall {
  id: string; // e.g. "#48213"
  streamId: string;
  question: string;
  opensAt: number;
  closesAt: number;
  yesPool: number; // SOL-denominated (points = SOL*100)
  noPool: number;
  status: CallStatus;
  outcome?: Side;
  history: Side[];
}

export interface SegmentMarket { id: string; streamId: string; question: string; yes: number; volume: number; closesIn: string; kind: "Segment" | "Stream" | "Season" }

export interface Perp { sym: string; title: string; streamId: string; mark: number; change24h: number; oi: number; funding: number; series: { time: number; value: number }[] }

/** One rung of a Show Coin's holder ladder. `tier` is the holder level ("Fan" … "Co-host"); `hold` is tokens needed. */
export interface PerkTier { tier: string; name: string; hold: number; desc: string; icon: "chat" | "vote" | "spark" | "gift" | "studio" }
export interface Vote { id: string; q: string; options: [string, string]; split: number; endsIn: string; spawnsMarket: boolean }
export interface Coin {
  sym: string; name: string; creatorId: string; hue: string;
  /** The one-line reason to hold, shown wherever the coin is pitched. */
  pitch: string;
  /** Which level the pitch comes from (index into perks). */
  pitchAt?: number;
  supply: number; maxSupply: number; // in millions of tokens
  holders: number; change24h: number;
  perks: PerkTier[]; votes: Vote[];
  fund?: { title: string; raised: number; goal: number; backers: number };
  topHolders: { name: string; amount: number }[];
}

export interface Vault { id: string; name: string; tagline: string; apr: number; tvl: number; agents: number; risk: "Low" | "Medium" | "High"; drawdown: number; alloc: [string, number][]; series: number[]; log: [string, string][] }

export interface Position {
  id: string; kind: "call" | "perp" | "coin";
  label: string; side?: Side | "LONG" | "SHORT"; size: number; entry: number; lev?: number; sym?: string;
  callId?: string; streamId?: string; status: "pending" | "open" | "won" | "lost" | "closed"; payout?: number; tx?: string; mode: Mode; at: number;
}

export interface ProofStep { key: string; label: string; detail: string; state: "done" | "active" | "todo" }
export interface Proof {
  callId: string; question: string; outcome: Side; confidence: number;
  steps: ProofStep[]; frames: string[]; resolvers: { name: string; vote: Side; stake: number }[];
  disputeEndsAt: number; slot: number; sig: string;
}

export interface Receipt { ok: true; tx: string; at: number; position: Position }
