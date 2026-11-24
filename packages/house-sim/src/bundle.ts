/**
 * Replay bundle: everything needed to re-run one window and check every signature, published by
 * the house runner per window (JSON, served at /bundles/<channel>/<windowId>.json).
 * Hex strings are lowercase; byte layouts of the signed messages are in docs/build/HOUSE_FEED.md.
 */
import type { BotballSnapshot } from "./botball/sim.ts";
import type { ChessState } from "./chess/sim.ts";
import type { DrandChain } from "./drand.ts";
import type { MerkleStep, Outcome } from "./feed.ts";
import type { HiloQuestion, PackEntry } from "./hilo/pack.ts";
import type { BotballPredicate, EnginePredicate } from "./questions.ts";
import type { ChannelName } from "./timing.ts";
import type { HiloState } from "./window.ts";

export const BUNDLE_VERSION = 1;

export interface SignedInput {
  offset: number;
  actor: number;
  payload: string;
  /** Ed25519 over encodeInput(), hex. */
  sig: string;
}

export interface SignedCheckpoint {
  tick: number;
  stateHash: string;
  prevDigest: string;
  sig: string;
}

export type BundleQuestion =
  | { channel: "botball"; id: number; text: string; pred: BotballPredicate }
  | { channel: "engine-room"; id: number; text: string; pred: EnginePredicate }
  | { channel: "hilo"; id: number; text: string; entry: PackEntry; proof: MerkleStep[]; packRoot: string };

export type BundleInitial =
  | { channel: "botball"; snapshot: BotballSnapshot }
  | { channel: "engine-room"; state: ChessState }
  | { channel: "hilo"; state: HiloState };

export interface ReplayBundle {
  v: 1;
  channel: ChannelName;
  windowId: number;
  /** Ed25519 house feed public key, hex. */
  feedKey: string;
  /** House config root posted before air (code, sim build, tables, coach prompts, models), hex. */
  configRoot: string;
  sim: { version: string; physics?: string; engine?: string };
  drandChain: DrandChain;
  open: { openAtMs: number; lockAtMs: number; openTick: number; secretHash: string; questionId: number; questionHash: string; sig: string };
  question: BundleQuestion;
  drand: { round: number; signature: string };
  /** Window secret revealed at verdict, hex (32 bytes). */
  secret: string;
  startTick: number;
  /**
   * The last signed live checkpoint before the window (same continuous chain; checkpoint 0 links to it by prevDigest).
   * It ties the initial snapshot to the public feed: anyone who recorded the live feed can compare it.
   */
  liveAnchor: { windowId: number; tick: number; stateHash: string; prevDigest: string; sig: string };
  initial: BundleInitial;
  inputs: SignedInput[];
  checkpoints: SignedCheckpoint[];
  /** Higher or Lower only: the revealed answer and salt. */
  reveal?: { answer: string; salt: string };
  verdict: { outcome: Outcome; initialStateHash: string; finalStateHash: string; checkpointRoot: string; sig: string };
  /** Display only (not verified): stats, play-by-play lines, coach reasons. */
  display?: Record<string, unknown>;
}

export type HiloPublicQuestion = HiloQuestion;
