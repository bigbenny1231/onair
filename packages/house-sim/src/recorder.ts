/**
 * Producer side of the replay bundle: signs the open seal, inputs, checkpoints and verdict in the
 * exact byte layouts verify() checks. The house runner drives it live; tests drive it offline.
 */
import { bytesToHex } from "./bytes.ts";
import type { SignedAttestation } from "./attest.ts";
import type { BundleInitial, BundleQuestion, LiveCheckpoint, ReplayBundle, SignedCheckpoint, SignedInput } from "./bundle.ts";
import type { ConfigPart } from "./config.ts";
import type { DrandChain } from "./drand.ts";
import {
  digest,
  encodeCheckpoint,
  encodeInput,
  encodeOpen,
  encodeVerdict,
  merkleRoot,
  outcomeCode,
  questionHash,
  secretHash,
  ZERO32,
  type FeedSigner,
  type Outcome,
} from "./feed.ts";
import { hexToBytes } from "./bytes.ts";
import type { ChannelName } from "./timing.ts";
import type { Checkpoint, WindowInput, WindowRun } from "./window.ts";

/** Continuous signed checkpoint chain for one channel (every 2 s, in and out of windows). */
export class CheckpointChain {
  readonly channel: ChannelName;
  private signer: FeedSigner;
  prev: Uint8Array;

  constructor(channel: ChannelName, signer: FeedSigner, prev: Uint8Array = ZERO32) {
    this.channel = channel;
    this.signer = signer;
    this.prev = prev;
  }

  sign(windowId: number, c: Checkpoint): SignedCheckpoint & { digest: Uint8Array } {
    const msg = encodeCheckpoint({ channel: this.channel, windowId, tick: c.tick, stateHash: c.stateHash, prevDigest: this.prev });
    const out = { tick: c.tick, stateHash: bytesToHex(c.stateHash), prevDigest: bytesToHex(this.prev), sig: bytesToHex(this.signer.sign(msg)), digest: digest(msg) };
    this.prev = out.digest;
    return out;
  }
}

export interface RecorderInit {
  channel: ChannelName;
  windowId: number;
  signer: FeedSigner;
  configRoot: Uint8Array;
  /** The parts the config root was hashed from (published in the bundle so verify() can recompute it). */
  configParts: ConfigPart[];
  drandChain: DrandChain;
  sim: ReplayBundle["sim"];
}

export class WindowRecorder {
  readonly init: RecorderInit;
  open?: ReplayBundle["open"];
  question?: BundleQuestion;
  secret?: Uint8Array;
  inputs: SignedInput[] = [];
  drand?: { round: number; signature: string };
  initial?: BundleInitial;
  startTick?: number;
  liveAnchor?: LiveCheckpoint;
  livePrefix: LiveCheckpoint[] = [];
  bind?: ReplayBundle["bind"];
  attestations: SignedAttestation[] = [];
  initialStateHash?: Uint8Array;
  checkpoints: (SignedCheckpoint & { digest: Uint8Array })[] = [];

  constructor(init: RecorderInit) {
    this.init = init;
  }

  /** Seal the window and hand back the signed open message bytes for the chain adapter. */
  sealOpen(p: { openAtMs: number; lockAtMs: number; openTick: number; question: BundleQuestion; secret: Uint8Array }): { msg: Uint8Array; sig: Uint8Array } {
    const sh = secretHash(p.secret);
    const qh = questionHash(p.question.text);
    const msg = encodeOpen({ channel: this.init.channel, windowId: this.init.windowId, openAtMs: p.openAtMs, lockAtMs: p.lockAtMs, openTick: p.openTick, secretHash: sh, questionId: p.question.id, questionHash: qh, configRoot: this.init.configRoot });
    const sig = this.init.signer.sign(msg);
    this.open = { openAtMs: p.openAtMs, lockAtMs: p.lockAtMs, openTick: p.openTick, secretHash: bytesToHex(sh), questionId: p.question.id, questionHash: bytesToHex(qh), sig: bytesToHex(sig) };
    this.question = p.question;
    this.secret = p.secret;
    return { msg, sig };
  }

  /** RT-C-1: record the pre-beacon world the window secret was derived from. */
  setBind(b: NonNullable<ReplayBundle["bind"]>): void {
    this.bind = structuredClone(b);
  }

  /** P4-01: a gateway attestation of an LLM move (from the bind tick on). */
  addAttestation(a: SignedAttestation): void {
    this.attestations.push({ ...a });
  }

  addInput(inp: WindowInput): SignedInput {
    const msg = encodeInput({ channel: this.init.channel, windowId: this.init.windowId, offset: inp.offset, actor: inp.actor, payload: inp.payload });
    const s = { offset: inp.offset, actor: inp.actor, payload: inp.payload, sig: bytesToHex(this.init.signer.sign(msg)) };
    this.inputs.push(s);
    return s;
  }

  setBeacon(round: number, signatureHex: string): void {
    this.drand = { round, signature: signatureHex.toLowerCase() };
  }

  start(run: WindowRun, initial: BundleInitial, liveAnchor: LiveCheckpoint, livePrefix: LiveCheckpoint[] = []): void {
    this.liveAnchor = liveAnchor;
    this.livePrefix = livePrefix.map((c) => ({ ...c }));
    this.initial = structuredClone(initial);
    this.startTick = run.startTick;
    this.initialStateHash = run.initialStateHash;
  }

  addCheckpoint(signed: SignedCheckpoint & { digest: Uint8Array }): void {
    this.checkpoints.push(signed);
  }

  /** Sign the verdict and assemble the bundle. */
  finish(p: { outcome: Outcome; finalStateHash: Uint8Array; reveal?: { answer: string; salt: string }; display?: Record<string, unknown> }): { bundle: ReplayBundle; verdictMsg: Uint8Array; verdictSig: Uint8Array } {
    if (!this.open || !this.question || !this.secret || !this.drand || !this.initial || !this.liveAnchor || this.startTick === undefined || !this.initialStateHash) {
      throw new Error("window recorder is incomplete");
    }
    const root = merkleRoot(this.checkpoints.map((c) => c.digest));
    const verdictMsg = encodeVerdict({
      channel: this.init.channel,
      windowId: this.init.windowId,
      drandRound: this.drand.round,
      drandSignature: hexToBytes(this.drand.signature),
      secret: this.secret,
      initialStateHash: this.initialStateHash,
      finalStateHash: p.finalStateHash,
      checkpointRoot: root,
      outcome: outcomeCode(p.outcome),
      questionId: this.open.questionId,
    });
    const verdictSig = this.init.signer.sign(verdictMsg);
    const bundle: ReplayBundle = {
      v: 1,
      channel: this.init.channel,
      windowId: this.init.windowId,
      feedKey: bytesToHex(this.init.signer.publicKey),
      configRoot: bytesToHex(this.init.configRoot),
      configParts: this.init.configParts,
      sim: this.init.sim,
      drandChain: this.init.drandChain,
      open: this.open,
      question: this.question,
      drand: this.drand,
      secret: bytesToHex(this.secret),
      startTick: this.startTick,
      liveAnchor: this.liveAnchor,
      livePrefix: this.livePrefix,
      initial: this.initial,
      ...(this.bind ? { bind: this.bind } : {}),
      ...(this.attestations.length ? { attestations: this.attestations } : {}),
      inputs: this.inputs,
      checkpoints: this.checkpoints.map(({ tick, stateHash, prevDigest, sig }) => ({ tick, stateHash, prevDigest, sig })),
      verdict: {
        outcome: p.outcome,
        initialStateHash: bytesToHex(this.initialStateHash),
        finalStateHash: bytesToHex(p.finalStateHash),
        checkpointRoot: bytesToHex(root),
        sig: bytesToHex(verdictSig),
      },
      ...(p.reveal ? { reveal: p.reveal } : {}),
      ...(p.display ? { display: p.display } : {}),
    };
    return { bundle, verdictMsg, verdictSig };
  }
}
