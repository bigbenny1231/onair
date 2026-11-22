/**
 * Service contracts. The UI only ever talks to these interfaces (via `api` in data/index.ts).
 * `mock/` implements them in-memory. A production build swaps in implementations backed by:
 *  - StreamService  → Onair edge API (stream catalog) + WebSocket/LiveKit room events
 *  - CallService    → Solana program `onair_calls` (MagicBlock ephemeral rollup for 60s calls)
 *  - PerpService    → `onair_perps` program + mark-price websocket
 *  - CoinService    → `onair_coins` bonding-curve program
 *  - VaultService   → `quorum_vaults` program + agent log indexer
 *  - ProofService   → Proof of Moment indexer (frame-hash commits, AI verdict, resolver votes)
 *  - WalletService  → wallet adapter (Phantom/Backpack/Solflare) + eligibility attestation
 */
import type { Coin, LiveCall, Mode, Perp, Position, Proof, Receipt, SegmentMarket, Side, Stream, Vault, Creator } from "../types";

export type Unsub = () => void;

export interface StreamService {
  list(): Promise<Stream[]>;
  get(id: string): Promise<Stream | undefined>;
  creator(id: string): Creator | undefined;
  segmentMarkets(streamId?: string): Promise<SegmentMarket[]>;
  /** Realtime: current call for a stream (open → closed → resolving → resolved → next). */
  subscribeCall(streamId: string, cb: (c: LiveCall) => void): Unsub;
  subscribeChat(streamId: string, cb: (m: ChatMsg) => void): Unsub;
  sendChat(streamId: string, text: string): void;
}

export interface ChatMsg { id: string; who: string; text: string; kind?: "msg" | "call" | "system"; side?: Side; amount?: number }

export interface CallService {
  place(input: { callId: string; streamId: string; side: Side; amount: number; mode: Mode }): Promise<Receipt>;
}

export interface PerpService {
  list(): Promise<Perp[]>;
  subscribeMark(sym: string, cb: (p: { time: number; value: number }) => void): Unsub;
  open(input: { sym: string; side: "LONG" | "SHORT"; collateral: number; lev: number; mode: Mode }): Promise<Receipt>;
  close(positionId: string): Promise<{ pnl: number }>;
}

export interface CoinService {
  list(): Promise<Coin[]>;
  price(sym: string): number;
  quote(sym: string, sol: number): { tokens: number; avg: number; impact: number; after: number };
  buy(input: { sym: string; sol: number; mode: Mode }): Promise<Receipt>;
}

export interface VaultService { list(): Promise<Vault[]>; deposit(input: { id: string; amount: number; mode: Mode }): Promise<Receipt> }

export interface ProofService { get(callId: string): Promise<Proof | undefined> }

export interface WalletState { balance: Record<Mode, number>; positions: Position[]; address: string; eligible: boolean; pnl30: Record<Mode, number> }
export interface WalletService {
  get(): WalletState;
  subscribe(cb: () => void): Unsub;
  checkEligibility(): AsyncGenerator<{ step: string; ok: boolean }, boolean>;
}

export interface Services { streams: StreamService; calls: CallService; perps: PerpService; coins: CoinService; vaults: VaultService; proof: ProofService; wallet: WalletService }
