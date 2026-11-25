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
import type { PackSeed } from "./hilo/dataset.ts";
import type { SignedAttestation } from "./attest.ts";
import type { BotballPredicate, EnginePredicate } from "./questions.ts";
import type { ChannelName } from "./timing.ts";
import type { HiloState } from "./window.ts";
import type { ConfigPart } from "./config.ts";

export const BUNDLE_VERSION = 1;

export interface SignedInput {
  offset: number;
  actor: number;
  payload: string;
  /** Ed25519 over encodeInput(), hex. */
  sig: string;
}

export interface LiveCheckpoint {
  windowId: number;
  tick: number;
  stateHash: string;
  prevDigest: string;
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
  | { channel: "hilo"; id: number; text: string; entry: PackEntry; proof: MerkleStep[]; packRoot: string; seed?: PackSeed };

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
  /**
   * Every part hashed into configRoot (houseConfigRoot). verify() recomputes the root from them and reads the committed
   * house clock (part `clock.<channel>`) from here; pin configRoot to the on-chain commitment.
   */
  configParts: ConfigPart[];
  sim: { version: string; physics?: string; engine?: string };
  drandChain: DrandChain;
  open: { openAtMs: number; lockAtMs: number; openTick: number; secretHash: string; questionId: number; questionHash: string; sig: string };
  question: BundleQuestion;
  drand: { round: number; signature: string };
  /** Window secret revealed at verdict, hex (32 bytes). */
  secret: string;
  startTick: number;
  /**
   * The signed live checkpoint AT the start tick, taken before the window reseeds: its state hash is the initial
   * snapshot's hash, and checkpoint 0 links to it by prevDigest.
   */
  liveAnchor: LiveCheckpoint;
  /**
   * The live checkpoints before the anchor, oldest first, linked by prevDigest, the first at or before the drand round's
   * time (signed before the beacon existed). Anyone who recorded the live feed can compare them.
   */
  livePrefix: LiveCheckpoint[];
  initial: BundleInitial;
  /**
   * RT-C-1: the pre-beacon live world the window secret is derived from (see bindSecret): secret = bindSecret(nonce, tick, hash(state)).
   * verify() re-derives the secret from it and re-steps the live sim from `state` to startTick, which must land on the anchor.
   */
  bind?: {
    nonce: string;
    tick: number;
    state: BundleInitial;
    /**
     * P4-02: the signed live checkpoint taken AT the bind tick (the public anchor of the bound world). verify() requires its state hash to
     * be the bound state's hash, so a fictitious world cannot be bound; sha256(open message || its digest) is committed on chain at open.
     */
    checkpoint?: LiveCheckpoint;
    /**
     * Final integration: the AI gateway's decision-log head ({seq, h}) at the bind tick, for a headline window. It is part of the open anchor's
     * preimage, so it is committed on chain with the anchor. Every attestation of the window carries a log record after it.
     */
    attestHead?: { seq: number; h: string };
  };
  /**
   * P4-01: gateway attestations of every LLM move from the bind tick to the window's end (Engine Room headline games). Pinned by the
   * `gateway.attest.key` config part; without it LLM moves are operator-trusted.
   */
  attestations?: SignedAttestation[];
  inputs: SignedInput[];
  checkpoints: SignedCheckpoint[];
  /** Higher or Lower only: the revealed answer and salt. */
  reveal?: { answer: string; salt: string };
  verdict: { outcome: Outcome; initialStateHash: string; finalStateHash: string; checkpointRoot: string; sig: string };
  /** Display only (not verified): stats, play-by-play lines, coach reasons. */
  display?: Record<string, unknown>;
}

export type HiloPublicQuestion = HiloQuestion;
