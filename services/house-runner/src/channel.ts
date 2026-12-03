/**
 * One house channel: a fixed-tick sim plus the call cycle around it.
 *
 *   open (12 s)    question drawn, window secret sealed, signed open sent to the chain adapter
 *   lock           drand round fixed (first round 2 s or more after lock), inputs recorded
 *   beacon (2-5 s) round fetched at its time and BLS-verified; void after 10 s without it
 *   watch (30 s)   the window plays from its snapshot with entropy = sha256(sig || secret)
 *   verdict (4 s)  secret revealed, replay bundle written, settle sent; then the next open
 *
 * The sim never stops: between windows it keeps ticking and the channel keeps signing a checkpoint
 * every 2 s on one continuous chain. `advance(now)` processes every tick and phase change due up to
 * `now` in time order, so tests drive it with a manual clock and production with a timer.
 */
import {
  BEACON_TIMEOUT_MS,
  bytesToHex,
  CHECKPOINT_TICKS,
  CheckpointChain,
  digest,
  encodeCheckpoint,
  hexToBytes,
  lockRound,
  base58Decode,
  openAnchorCommitment,
  OPEN_MS,
  randomBytes,
  bindSecret,
  roundTimeMs,
  secretHash as sealSecret,
  startTickFor,
  tickAtMs,
  TICK_HZ,
  VERDICT_MS,
  windowEntropy,
  WindowRecorder,
  type BundleInitial,
  type BundleQuestion,
  type ChannelName,
  type Checkpoint,
  type ConfigPart,
  type FeedSigner,
  type HouseClock,
  type LiveCheckpoint,
  type Outcome,
  type ReplayBundle,
  type SignedAttestation,
  type WindowInput,
  type WindowRun,
} from "@onair/house-sim";
import type { BeaconSource, ChainAdapter, Clock, DiskStore, SettleArgs } from "./infra.ts";
import { chainErrorName, explainRpcError } from "./rpc-stats.ts";

/**
 * P1-04 (programs/onair_calls state.rs): a house stream refuses open_call (HouseVoidRate) while HOUSE_VOID_CAP of its last
 * HOUSE_VOID_WINDOW calls voided without a reveal, until HOUSE_VOID_COOLOFF_SECS have passed since the last such void.
 */
const HOUSE_VOID_WINDOW = 20;
const HOUSE_VOID_CAP = 3;
const HOUSE_VOID_COOLOFF_MS = 3_600_000;
/** When the stream's void record cannot be read, opening is retried after this long. */
const VOID_RATE_RETRY_MS = 300_000;

function popcount(bits: number): number {
  let n = 0;
  for (let b = bits >>> 0; b; b >>>= 1) n += b & 1;
  return n;
}

/** "opening": open_call is in flight (the sim and the checkpoint stream keep running meanwhile). */
export type Phase = "idle" | "opening" | "anchoring" | "open" | "beacon" | "watch" | "verdict";

/** Who a window's play depends on (P4-07: one source for the trust label). */
export type Trust = "deterministic" | "gateway-attested" | "operator-trusted";

/** The open-anchor commitment (P4-02) must land on chain this soon after open_call, before bets are taken for long. */
export const ANCHOR_TIMEOUT_MS = 6_000;
/** ...and never later than this long before the call locks: the void that follows a failed anchor must still land before lock_at. */
export const ANCHOR_LOCK_MARGIN_MS = 2_500;
/** Pause backoff after open_call refusals the chain will not clear by itself: 30 s, doubling, at most 5 min. */
export const REFUSAL_BACKOFF_BASE_MS = 30_000;
export const REFUSAL_BACKOFF_MAX_MS = 300_000;
/** A pending settle older than this is dropped on restart (the call voided at its reveal deadline long ago). */
const SETTLE_PENDING_MAX_AGE_MS = 6 * 3_600_000;
/** While waiting for viewers the channel looks again this often. */
const VIEWER_POLL_MS = 1_000;

/** P4-05 defaults, the ledger's values for the on-chain cap of P1-04 (HOUSE_VOID_RATE_MAX in OF calls); read from the runner config. */
export const DEFAULT_VOID_CAP = { max: 3, of: 20, cooldownMs: 3_600_000 };

/** open_call may take at most this long inside the channel (then the window is skipped and the call reconciled on chain). */
export const OPEN_CALL_TIMEOUT_MS = 10_000;
/** The chain's lock_at must land this far after the local open time (open_call latency included), else the window is skipped. */
export const LOCK_MIN_AFTER_OPEN_MS = 8_000;
export const LOCK_MAX_AFTER_OPEN_MS = OPEN_MS + OPEN_CALL_TIMEOUT_MS;

export type FeedEvent = { type: string; channel: ChannelName; [k: string]: unknown };

export interface ChannelDeps {
  clock: Clock;
  signer: FeedSigner;
  beacon: BeaconSource;
  chain: ChainAdapter;
  store: DiskStore;
  /** Set by the runner once the clock parts are in (the root committed on chain before any window opens). */
  configRoot: Uint8Array;
  configParts: ConfigPart[];
  emit: (e: FeedEvent) => void;
  log: (m: string) => void;
  publicBaseUrl: string;
  /** HOUSE_CLOCK=chain only: delay a window's open to this time (see alignOpenToRound). */
  alignOpen?: (at: number) => number;
  /**
   * The longest an open may take from the bind to the lock (ms), committed in the config root part `timing` (P4-06). The chain's lock_at
   * must land within it, and verify() derives its bind replay bound from the same number. Default OPEN_MS + OPEN_CALL_TIMEOUT_MS.
   */
  openTimeoutMs?: number;
  /** P4-05: stop opening house calls when this many of the last `of` locked windows (within the cooldown) were voided after lock. */
  voidCap?: { max: number; of: number; cooldownMs: number };
  /** Demand gate: whether anyone is watching this channel (see ViewerGate). Unset: windows run regardless. */
  demand?: { wants(channel: ChannelName, now: number): boolean };
}

/** A settle that has not landed yet: kept on disk (settle-pending/) until it does, so a restart runs it again. */
interface SettlePending {
  v: 1;
  at: number;
  windowId: number;
  outcome: "YES" | "NO";
  drandRound: number;
  verdictMsg: string;
  verdictSig: string;
  checkpointRoot: string;
  bundleUrl: string;
}

export interface CurrentWindow {
  windowId: number;
  question: BundleQuestion;
  secret: Uint8Array;
  openAtMs: number;
  /** The call's lock time: the chain's lock_at when the adapter reports it (read after open_call), else openAtMs + OPEN_MS. */
  lockAtMs: number;
  /** Sim tick at open, signed in the open message. */
  openTick: number;
  /** The one tick the window may start at: fixed from (openTick, drand round) before the beacon exists. */
  startTick: number;
  recorder: WindowRecorder;
  /** Who the window's play depends on (see Trust). */
  trust: Trust;
  /** P4-02: sha256(open message || bind checkpoint digest), hex: committed on chain right after open_call. */
  openAnchor?: string;
  round?: number;
  beaconSig?: string;
  beaconError?: string;
  fetchStarted?: boolean;
  run?: WindowRun;
  inputs: WindowInput[];
  display: Record<string, unknown>;
}

/** Persisted after every verdict or void: the "last committed window" the watchdog resumes from. */
export interface ChannelSave<S> {
  v: 1;
  channel: ChannelName;
  nextWindowId: number;
  prevEntropy: string | null;
  checkpointPrev: string;
  savedAtMs: number;
  /** P4-05: recent locked windows (played or voided after lock), newest last, for the rolling void rate. */
  recent?: { windowId: number; at: number; postLockVoid: boolean }[];
  /** The latest drand beacon this channel obtained at a lock (Higher or Lower seeds its packs from it). */
  lastBeacon?: { round: number; sig: string; call?: string } | null;
  sim: S;
}

/** open_call in flight. `res` is set when it has resolved or failed. */
interface Opening {
  windowId: number;
  question: BundleQuestion;
  secret: Uint8Array;
  openAtMs: number;
  trust: Trust;
  bind: NonNullable<ReplayBundle["bind"]>;
  res?: { ok: true; value: void | { lockAtMs: number } } | { ok: false; error: string };
}

/** The open-anchor commit in flight. `res` is set when it has resolved or failed. */
interface AnchorState {
  o: Opening;
  startedAt: number;
  res?: { ok: true } | { ok: false; error: string };
}

interface Inflight {
  windowId: number;
  openAtMs: number;
  lockAtMs: number;
  /** RT-C-13: kept so a restart can still publish the void record (and so the secret) once the window is locked. */
  bind?: NonNullable<ReplayBundle["bind"]>;
}

/**
 * RT-C-13: a window that was voided AFTER lock is a public, logged fault. The operator knows secret and beacon at that moment,
 * so it could compute the outcome and walk away when it is unfavourable. The record carries everything a third party needs to run
 * the window it declined to play (secret, bind state, the public beacon signature) and see whether voids correlate with outcomes.
 */
export interface VoidRecord {
  v: 1;
  channel: ChannelName;
  windowId: number;
  at: number;
  reason: string;
  /** "post_lock" voids are faults; pre-lock voids refund at once and are not. */
  kind: "post_lock" | "pre_lock";
  open?: ReplayBundle["open"];
  question?: { id: number; text: string };
  drandRound?: number;
  drandSignature?: string;
  secret?: string;
  bind?: ReplayBundle["bind"];
  configRoot: string;
}

export abstract class HouseChannel<S> {
  readonly name: ChannelName;
  readonly hz: number;
  protected deps: ChannelDeps;
  phase: Phase = "idle";
  cur: CurrentWindow | null = null;
  nextWindowId = 1;
  prevEntropy: Uint8Array | null = null;
  protected ck: CheckpointChain;
  private sinceCkpt = 0;
  private epochMs = 0;
  private baseTick = 0;
  /** When the current phase ends (open: lock time; verdict: next open). */
  private phaseEndsAt = 0;
  lastCheckpoint: { tick: number; stateHash: string; sig: string; windowId: number } | null = null;
  settled: { windowId: number; outcome: Outcome; path: string }[] = [];
  /** Set when a step throws; the runner exits so the watchdog restarts from the last save. */
  fatal: Error | null = null;
  /** Recent signed live (out-of-window) checkpoints, oldest first: the chain a window's anchor hangs off. */
  private liveTail: LiveCheckpoint[] = [];
  private opening: Opening | null = null;
  voidedWindows = 0;
  playedWindows = 0;
  /** The open anchor commit in flight (phase "anchoring"). */
  private anchor: AnchorState | null = null;
  /** Attestations of plies played while open_call was in flight (cur is not set yet); flushed into the recorder at finishOpen. */
  private attestBuf: SignedAttestation[] = [];
  /** Set by the runner's graceful stop: no window opens from now on; the windows already open run to their settlement. */
  draining = false;
  /** Opening is paused until this time: the chain refused open_call (void-rate limit or another refusal; no voids are emitted meanwhile). Persisted (pause/<channel>.json). */
  private pausedUntil: number | null = null;
  private pausedReason = "chain void limit";
  /** Waiting for a viewer (demand gate): nothing opens, nothing is voided. */
  private waitingForViewers = false;
  /** Set when the channel left the viewer wait; cleared at the first window start: status shows "warming up" meanwhile. */
  private warmingUp = false;
  /** The chain's own refusal (keeper out of SOL and the like): { reason }, while it holds. */
  private blocked: string | null = null;
  /** open_call failures in a row (reset by an open that works): drives the backoff. */
  private refusals = 0;
  /** The stream's void record was read from chain before opening (once per start and after each pause). */
  private chainVoidChecked = false;
  /** Extra delay of this channel's first open (and its first open after a viewer wait), so the three channels' chain writes do not line up. */
  openStaggerMs = 0;
  /** P4-05: recent locked windows for the rolling void rate. */
  private recent: { windowId: number; at: number; postLockVoid: boolean }[] = [];
  private voidCapNoted = false;
  /** The latest drand beacon this channel obtained at a lock (round, signature): the public randomness a Higher or Lower pack is seeded from. */
  protected lastBeacon: { round: number; sig: string; call?: string } | null = null;
  /** Played windows by trust label (P4-07), since this process started. */
  protected trustCounts: Record<Trust, number> = { deterministic: 0, "gateway-attested": 0, "operator-trusted": 0 };

  constructor(name: ChannelName, deps: ChannelDeps) {
    this.name = name;
    this.hz = TICK_HZ[name];
    this.deps = deps;
    this.ck = new CheckpointChain(name, deps.signer);
  }

  /* ---- per-channel hooks ---- */
  abstract simTick(): number;
  /** One tick of the live sim outside a window. */
  protected abstract stepLive(): Promise<void>;
  protected abstract liveStateHash(): Uint8Array;
  /** RT-C-1: a full copy of the live sim now (the window secret is derived from it before the beacon exists). */
  protected abstract bindState(): BundleInitial;
  protected abstract drawQuestion(windowId: number): BundleQuestion;
  /** Called at open (after the seal): start coach picks and the like. */
  protected onOpen(_cur: CurrentWindow): void {}
  /** Called at lock: return the inputs that take effect at window start. */
  protected async lockInputs(_cur: CurrentWindow): Promise<WindowInput[]> {
    return [];
  }
  /** Whether a new window may open now (Engine Room: not while an LLM headline game is on, unless this is a Play-mode stream). */
  protected canOpen(): boolean {
    return true;
  }
  /** Who the window's play depends on right now (Engine Room headline game: gateway-attested or operator-trusted). */
  protected trustLabel(): Trust {
    return "deterministic";
  }
  /** The AI gateway's decision-log head a headline window commits with its open anchor (none for a channel without attested moves). */
  protected attestHeadNow(): { seq: number; h: string } | undefined {
    return undefined;
  }

  /** Called when a window's bind is taken (before open_call): reset per-window state. */
  protected onBind(): void {}
  /** Extra fields for status() from the concrete channel. */
  protected statusExtra(): Record<string, unknown> {
    return {};
  }
  /** RT-C-5: a reason this window may not play on this stream (checked again when it starts), else null. */
  protected windowForbidden(): string | null {
    return null;
  }
  /** Hash of a bound state (resume path: the live sim is not the bound one). */
  protected abstract bindHashOf(state: BundleInitial): Uint8Array;
  protected abstract makeRun(cur: CurrentWindow, entropy: Uint8Array, inputs: WindowInput[]): { run: WindowRun; initial: BundleInitial };
  /** After each in-window step (drain events, frames). */
  protected afterStep(_cur: CurrentWindow): void {}
  /** Window finished: adopt run state as the live sim; return the reveal for Higher or Lower. */
  protected abstract adoptRun(cur: CurrentWindow): { reveal?: { answer: string; salt: string } };
  protected afterVerdict(_cur: CurrentWindow | null): void {}
  abstract saveSim(): S;
  abstract loadSim(s: S): void;
  /** Version info written into bundles. */
  protected abstract simInfo(): ReplayBundle["sim"];

  /* ---- clock ---- */

  /**
   * Start ticking from the current sim tick at `now`. The first open is `openDelayMs` later (stagger); the committed house clock
   * (epochMs, baseTick) is not affected, only when the first window opens.
   */
  start(now: number, openDelayMs = 0): void {
    this.epochMs = now;
    this.baseTick = this.simTick();
    this.phase = "verdict";
    this.phaseEndsAt = now + Math.max(0, openDelayMs);
  }

  /** The house clock committed in the config root: sim tick baseTick happens at epochMs. Valid after start(). */
  clock(): HouseClock {
    return { epochMs: this.epochMs, baseTick: this.baseTick };
  }

  tickTime(tick: number): number {
    return this.epochMs + ((tick - this.baseTick) * 1000) / this.hz;
  }

  /**
   * How long open_call may take before the window is skipped: the committed open timeout less the betting phase (OPEN_TIMEOUT_MS=30000
   * gives a slow shared RPC 18 s), so a call that confirms in time also passes the lock_at bound in finishOpen. Default 10 s.
   */
  private openCallTimeoutMs(): number {
    const t = this.deps.openTimeoutMs;
    return t && t - OPEN_MS > OPEN_CALL_TIMEOUT_MS ? t - OPEN_MS : OPEN_CALL_TIMEOUT_MS;
  }

  private nextEventAt(): number {
    switch (this.phase) {
      case "open":
      case "verdict":
        return this.phaseEndsAt;
      case "opening":
        return this.opening!.openAtMs + this.openCallTimeoutMs();
      case "anchoring": {
        // Give up on the anchor early enough for the void to land before lock_at (never later than the timeout).
        const a = this.anchor!;
        const lock = this.cur?.lockAtMs ?? Infinity;
        return Math.max(a.startedAt + 1, Math.min(a.startedAt + ANCHOR_TIMEOUT_MS, lock - ANCHOR_LOCK_MARGIN_MS));
      }
      case "beacon": {
        const cur = this.cur!;
        // Nothing to time out once the beacon is in hand; otherwise give the relays until the window's start time and a second.
        if (cur.beaconSig) return Infinity;
        const t = roundTimeMs(this.deps.beacon.chain, cur.round!);
        return cur.fetchStarted ? Math.max(cur.lockAtMs + BEACON_TIMEOUT_MS, this.tickTime(cur.startTick) + 1000) : t;
      }
      default:
        return Infinity;
    }
  }

  /** Process everything due up to `now`. At most `maxSteps` ticks per call so the loop can breathe. */
  async advance(now: number, maxSteps = 600): Promise<void> {
    if (this.fatal) return;
    try {
      let steps = 0;
      for (;;) {
        if (this.phase === "opening" || this.phase === "anchoring") {
          // open_call and the open-anchor commit run off the loop; look at their result between ticks (never block the sim or the checkpoint stream).
          await new Promise<void>((r) => setImmediate(r));
          if (this.phase === "opening" && this.opening!.res) {
            await this.finishOpen();
            continue;
          }
          if (this.phase === "anchoring" && this.anchor!.res) {
            await this.finishAnchor();
            continue;
          }
        }
        const tNext = this.tickTime(this.simTick() + 1);
        const tEvent = this.nextEventAt();
        if (Math.min(tNext, tEvent) > now) break;
        if (tEvent <= tNext) {
          await this.handleEvent(tEvent);
          continue;
        }
        if (steps >= maxSteps) break;
        await this.tick(tNext);
        steps += 1;
      }
    } catch (e) {
      this.fatal = e instanceof Error ? e : new Error(String(e));
      this.deps.log(`[${this.name}] fatal: ${this.fatal.stack ?? this.fatal.message}`);
    }
  }

  private async handleEvent(at: number): Promise<void> {
    if (this.phase === "verdict") {
      const t = this.deps.alignOpen?.(at) ?? at;
      if (t > at) { this.phaseEndsAt = t; return; }
      return this.open(at);
    }
    if (this.phase === "opening") {
      const o = this.opening!;
      if (o.res) return this.finishOpen();
      this.opening = null;
      return this.skipOpen(o, `open_call did not answer within ${this.openCallTimeoutMs() / 1000} s`, at);
    }
    if (this.phase === "anchoring") {
      const a = this.anchor!;
      if (a.res) return this.finishAnchor();
      return this.abortAnchor(a, `the open anchor was not committed in time (${Math.round((at - a.startedAt) / 100) / 10} s, lock at ${this.cur ? Math.round(this.cur.lockAtMs - at) : "?"} ms away)`, at);
    }
    if (this.phase === "open") return this.lock(at);
    if (this.phase === "beacon") {
      const cur = this.cur!;
      if (cur.beaconSig) return;
      if (!cur.fetchStarted) {
        cur.fetchStarted = true;
        const round = cur.round!;
        this.deps.beacon.get(round).then(
          (sig) => {
            if (this.cur === cur) cur.beaconSig = sig;
          },
          (e: unknown) => {
            if (this.cur === cur) cur.beaconError = e instanceof Error ? e.message : String(e);
            this.retryBeacon(cur, round);
          },
        );
        return;
      }
      return this.voidWindow(at, `drand round ${cur.round} not received within ${BEACON_TIMEOUT_MS / 1000} s of lock${cur.beaconError ? ` (${cur.beaconError})` : ""}`);
    }
  }

  /** Relays can lag a moment behind the round time: retry every 500 ms until the timeout. */
  private retryBeacon(cur: CurrentWindow, round: number): void {
    setTimeout(() => {
      if (this.cur !== cur || cur.beaconSig || this.phase !== "beacon") return;
      if (this.deps.clock.now() >= cur.lockAtMs + BEACON_TIMEOUT_MS) return;
      this.deps.beacon.get(round).then(
        (sig) => {
          if (this.cur === cur) cur.beaconSig = sig;
        },
        (e: unknown) => {
          if (this.cur === cur) cur.beaconError = e instanceof Error ? e.message : String(e);
          this.retryBeacon(cur, round);
        },
      );
    }, 500).unref?.();
  }

  private async tick(at: number): Promise<void> {
    if (this.phase === "watch") {
      const cur = this.cur!;
      const run = cur.run!;
      const c = await run.step();
      // A move nobody can verify (an unattested LLM move on a Real-mode stream) ends the window: it cannot settle trustlessly.
      const forbidden = this.windowForbidden();
      if (forbidden) return this.voidWindow(at, forbidden);
      if (c) this.signCheckpoint(cur.windowId, c, cur);
      this.afterStep(cur);
      if (run.done()) await this.finish(at);
      return;
    }
    await this.stepLive();
    // The window starts at the one tick fixed at open (openTick + the drand round's time + START_GRACE_MS), never
    // earlier or later, so the operator cannot choose it once the beacon is known. No beacon in hand then: void.
    if (this.phase === "beacon" && this.cur) {
      const cur = this.cur;
      const t = this.simTick();
      if (t === cur.startTick && cur.beaconSig) return this.startWindow(at);
      if (t >= cur.startTick) return this.voidWindow(at, t > cur.startTick ? `start tick ${cur.startTick} passed` : `drand round ${cur.round} not in hand at the committed start tick ${cur.startTick}${cur.beaconError ? ` (${cur.beaconError})` : ""}`);
    }
    this.sinceCkpt += 1;
    if (this.sinceCkpt >= CHECKPOINT_TICKS[this.name]) {
      this.sinceCkpt = 0;
      this.signLive();
    }
  }

  /** Sign a live (out-of-window) checkpoint at the current tick; it joins the tail a window's anchor hangs off. */
  private signLive(): LiveCheckpoint {
    return this.signCheckpoint(this.cur?.windowId ?? Math.max(0, this.nextWindowId - 1), { tick: this.simTick(), stateHash: this.liveStateHash() }, null)!;
  }

  private signCheckpoint(windowId: number, c: Checkpoint, cur: CurrentWindow | null): LiveCheckpoint | null {
    const signed = this.ck.sign(windowId, c);
    let live: LiveCheckpoint | null = null;
    if (cur) cur.recorder.addCheckpoint(signed);
    else {
      live = { windowId, tick: signed.tick, stateHash: signed.stateHash, prevDigest: signed.prevDigest, sig: signed.sig };
      this.liveTail.push(live);
      if (this.liveTail.length > 12) this.liveTail.shift();
    }
    this.lastCheckpoint = { tick: signed.tick, stateHash: signed.stateHash, sig: signed.sig, windowId };
    this.deps.emit({ type: "checkpoint", channel: this.name, windowId, tick: signed.tick, stateHash: signed.stateHash, prevDigest: signed.prevDigest, sig: signed.sig, inWindow: !!cur });
    return live;
  }

  /* ---- phases ---- */

  /**
   * Starts a window: draws the question, seals the secret and sends open_call WITHOUT waiting for it. The sim and the
   * checkpoint stream keep running while it is in flight (phase "opening"); finishOpen() takes the result between ticks.
   */
  private async open(at: number): Promise<void> {
    // A draining stop opens nothing new; the retry is a timer only, so the windows already open settle undisturbed.
    if (this.draining) {
      this.phaseEndsAt = at + VERDICT_MS;
      return;
    }
    if (this.pausedUntil !== null) {
      if (at < this.pausedUntil) {
        this.phaseEndsAt = this.pausedUntil;
        return;
      }
      this.clearPause();
      // The chain's clock decided the cooloff: read the record again before opening.
      this.chainVoidChecked = false;
    }
    if (!this.canOpen()) {
      this.phaseEndsAt = at + VERDICT_MS;
      return;
    }
    // P4-05: near the on-chain void-rate cap (P1-04) the house stops opening calls instead of running into the refusal.
    const vr = this.voidRate(at);
    if (vr.atCap) {
      if (!this.voidCapNoted) {
        this.voidCapNoted = true;
        this.deps.log(`[${this.name}] not opening: ${vr.postLockVoids} of the last ${vr.locked} locked windows were voided after lock (cap ${vr.cap.max} in ${vr.cap.of})`);
        this.deps.emit({ type: "fault", channel: this.name, kind: "void_cap", windowId: Math.max(0, this.nextWindowId - 1), at: Math.round(at), reason: `post-lock void rate at its cap (${vr.postLockVoids} of ${vr.locked}); opening paused until the cooldown passes` });
      }
      this.phaseEndsAt = at + VERDICT_MS;
      return;
    }
    this.voidCapNoted = false;
    // The chain refuses to pay (the keeper is out of SOL): wait and look again, no void, no failed transaction.
    const block = this.deps.chain.openBlock?.(this.name) ?? null;
    if (block) {
      if (this.blocked !== block.reason) this.deps.log(`[${this.name}] not opening: ${block.reason}`);
      this.blocked = block.reason;
      this.phaseEndsAt = at + Math.max(1_000, block.retryMs);
      return;
    }
    this.blocked = null;
    // Demand gate: windows cost the house keeper rent, so they run only while someone watches. Nothing is voided or slashed while waiting.
    if (this.deps.demand) {
      if (!this.deps.demand.wants(this.name, at)) {
        if (!this.waitingForViewers) this.deps.log(`[${this.name}] waiting for viewers: no window opens until someone watches`);
        this.waitingForViewers = true;
        this.phaseEndsAt = at + VIEWER_POLL_MS;
        return;
      }
      if (this.waitingForViewers) {
        this.waitingForViewers = false;
        this.warmingUp = true;
        this.deps.log(`[${this.name}] a viewer arrived: opening`);
        if (this.openStaggerMs > 0) {
          this.phaseEndsAt = at + this.openStaggerMs;
          return;
        }
      }
    }
    // A restart during the cooloff: the stream's own record says so before an open_call is wasted (and a window voided) on it.
    if (!this.chainVoidChecked && this.deps.chain.voidRecord) {
      this.chainVoidChecked = true;
      const rec = await this.readVoidRecord();
      const until = this.cooloffUntil(rec);
      if (until !== null && until > this.deps.clock.now()) {
        this.setPause(until, "chain void limit");
        this.deps.log(`[${this.name}] opening paused before the first open: the stream's void record is at its limit until ${new Date(until).toISOString()}`);
        this.phaseEndsAt = until;
        return;
      }
    }
    const windowId = this.nextWindowId++;
    const question = this.drawQuestion(windowId);
    // RT-C-1: the secret is derived from the live world NOW (before open_call, so before the drand round exists); the
    // on-chain window commitment therefore pins the world the window will start from. verify() re-derives both.
    const nonce = randomBytes(32);
    const bindTick = this.simTick();
    // P4-02: a signed live checkpoint AT the bind tick, so the bound world hangs off the public checkpoint stream (verify() requires its
    // state hash to be the bound state's hash; sha256(open message || its digest) is committed on chain right after open_call).
    this.attestBuf = [];
    this.onBind();
    const bindCkpt = this.signLive();
    // A headline window also pins the AI gateway's decision-log head as of now (before any of its LLM moves is decided): it goes into the open anchor.
    const attestHead = this.attestHeadNow();
    const bind = { nonce: bytesToHex(nonce), tick: bindTick, state: this.bindState(), checkpoint: bindCkpt, ...(attestHead ? { attestHead } : {}) };
    const secret = bindSecret({ channel: this.name, windowId, configRoot: this.deps.configRoot, bindTick, bindStateHash: this.liveStateHash(), nonce });
    const openAtMs = Math.round(at);
    const lockGuess = openAtMs + OPEN_MS;
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId, openAtMs, lockAtMs: lockGuess, bind } satisfies Inflight);
    // The call opens on chain first: open_call fixes lock_at from the block time, and the drand round (and so the start
    // tick) come from that lock_at, never from this process's clock. Nothing is signed before the chain answers.
    const o: Opening = { windowId, question, secret, openAtMs, trust: this.trustLabel(), bind };
    this.opening = o;
    this.phase = "opening";
    const secretHashHex = bytesToHex(sealSecret(secret));
    void Promise.resolve()
      .then(() => this.deps.chain.openCall({ channel: this.name, windowId, questionId: question.id, question: question.text, secretHash: secretHashHex, openAtMs, lockAtMs: lockGuess, secret }))
      .then(
        (value) => {
          o.res = { ok: true, value };
        },
        (e: unknown) => {
          o.res = { ok: false, error: e instanceof Error ? e.message : String(e) };
        },
      );
  }

  /** open_call answered (or failed): check it, then seal the open message and start the open phase. */
  private async finishOpen(): Promise<void> {
    const o = this.opening!;
    this.opening = null;
    const at = o.openAtMs;
    const res = o.res!;
    if (!res.ok) return this.refusedOpen(o, res.error, at);
    const chain = this.deps.chain;
    const onChain = !!chain.callFor; // adapters that write to a chain can tell whether the call exists
    if (onChain && !chain.callFor!(this.name, o.windowId)) {
      // The adapter answered without the call: its own record of the failure says why (the void reason names the chain's error).
      const error = chain.openError?.(this.name, o.windowId);
      return error ? this.refusedOpen(o, error, at) : this.skipOpen(o, "the call could not be opened on chain", at);
    }
    this.refusals = 0;
    let lockAtMs = o.openAtMs + OPEN_MS;
    const chainLock = res.value && typeof res.value.lockAtMs === "number" ? res.value.lockAtMs : null;
    if (chainLock !== null) {
      // Bound the chain's lock_at by the local clock: a validator clock a few seconds off would fix a drand round that is
      // already public at true time (or leave a 0 s / minutes-long betting phase).
      const skew = chainLock - o.openAtMs;
      const maxSkew = this.deps.openTimeoutMs ?? LOCK_MAX_AFTER_OPEN_MS;
      if (skew < LOCK_MIN_AFTER_OPEN_MS || skew > maxSkew) {
        return this.skipOpen(o, `the chain's lock time is ${skew} ms after the open, outside ${LOCK_MIN_AFTER_OPEN_MS} to ${maxSkew} ms (clock skew)`, at, true);
      }
      lockAtMs = chainLock;
    } else if (onChain) {
      // The call exists but its lock_at is unknown: never play a window on a guessed clock. It is still OPEN: void it now.
      return this.skipOpen(o, "the call's lock_at could not be read back from the chain", at, true);
    }
    const { windowId, question, secret, openAtMs } = o;
    const recorder = new WindowRecorder({ channel: this.name, windowId, signer: this.deps.signer, configRoot: this.deps.configRoot, configParts: this.deps.configParts, drandChain: this.deps.beacon.chain, sim: this.simInfo() });
    const openTick = this.simTick();
    const { msg: openMsg, sig } = recorder.sealOpen({ openAtMs, lockAtMs, openTick, question, secret });
    recorder.setBind(o.bind);
    for (const a of this.attestBuf) if (a.windowId === windowId) recorder.addAttestation(a);
    this.attestBuf = [];
    const bc = o.bind.checkpoint!;
    // The commitment binds the call's address when the chain adapter knows it (a 32-byte base58 address), so it cannot be reused for another call.
    const callAddr = this.deps.chain.callFor?.(this.name, windowId);
    const callBytes = callAddr ? base58Decode(callAddr) : null;
    const openAnchor = bytesToHex(openAnchorCommitment(openMsg, digest(encodeCheckpoint({ channel: this.name, windowId: bc.windowId, tick: bc.tick, stateHash: hexToBytes(bc.stateHash), prevDigest: hexToBytes(bc.prevDigest) })), callBytes && callBytes.length === 32 ? callBytes : undefined, o.bind.attestHead));
    const round = lockRound(this.deps.beacon.chain, lockAtMs);
    this.deps.beacon.prefetch?.(round);
    const startTick = startTickFor(this.name, { clock: this.clock(), roundAtMs: roundTimeMs(this.deps.beacon.chain, round) });
    this.cur = { windowId, question, secret, openAtMs, lockAtMs, openTick, startTick, recorder, trust: o.trust, openAnchor, round, inputs: [], display: o.trust !== "deterministic" ? { trust: o.trust } : {} };
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId, openAtMs, lockAtMs, bind: o.bind } satisfies Inflight);
    this.sealedSig = bytesToHex(sig);
    // P4-02: commit sha256(open message || bind checkpoint digest) on chain before the window opens to bets for long; no commit, no window.
    if (!this.deps.chain.commitOpenAnchor) return this.startOpenPhase(o);
    const a: AnchorState = { o, startedAt: this.deps.clock.now() };
    this.anchor = a;
    this.phase = "anchoring";
    void Promise.resolve()
      .then(() => this.deps.chain.commitOpenAnchor!({ channel: this.name, windowId, hash: openAnchor }))
      .then(
        () => { a.res = { ok: true }; },
        (e: unknown) => { a.res = { ok: false, error: e instanceof Error ? e.message : String(e) }; },
      );
  }

  private sealedSig = "";

  /**
   * open_call did not open the call. The chain's error is decoded (Anchor's error name) and goes into the void reason. HouseVoidRate
   * closes the stream for a cooloff: opening pauses until it has passed, instead of voiding a window every few seconds.
   */
  private async refusedOpen(o: Opening, error: string, at: number): Promise<void> {
    const name = chainErrorName(error);
    if (name === "HouseVoidRate") await this.pauseOnVoidRate();
    else {
      // Any other refusal the chain will not clear by itself (a program error, or the same failure again and again) pauses with a growing
      // backoff and says why, instead of a VOID every few seconds.
      this.refusals += 1;
      if (name || this.refusals >= 3) {
        const step = Math.max(0, this.refusals - (name ? 1 : 3));
        const wait = Math.min(REFUSAL_BACKOFF_MAX_MS, REFUSAL_BACKOFF_BASE_MS * 2 ** step);
        const reason = name ? `chain refused open_call: ${name}` : `open_call keeps failing (${this.refusals} in a row)`;
        this.setPause(this.deps.clock.now() + wait, reason);
        this.deps.log(`[${this.name}] opening paused for ${Math.round(wait / 1000)} s: ${reason}`);
      }
    }
    return this.skipOpen(o, `open_call failed${name ? `: ${name}` : ""} (${explainRpcError(error).slice(0, 300)})`, at);
  }

  /** The stream's no-reveal void record, read inside advance(): bounded, so a hung RPC can never stall the tick loop and the heartbeat behind it. */
  private async readVoidRecord(): Promise<{ voidBits: number; lastVoidAt: number } | null> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const rec = (await Promise.race([
      this.deps.chain.voidRecord?.(this.name).catch(() => null) ?? Promise.resolve(null),
      new Promise<null>((r) => { t = setTimeout(() => r(null), 5_000); }),
    ])) ?? null;
    clearTimeout(t);
    return rec;
  }

  /** When the record's cooloff ends (ms), or null when the stream is not at its limit. */
  private cooloffUntil(rec: { voidBits: number; lastVoidAt: number } | null): number | null {
    const limitReached = !!rec && popcount(rec.voidBits & ((1 << HOUSE_VOID_WINDOW) - 1)) >= HOUSE_VOID_CAP && rec.lastVoidAt > 0;
    return limitReached ? rec!.lastVoidAt * 1000 + HOUSE_VOID_COOLOFF_MS : null;
  }

  /**
   * Pauses opening until the stream's cooloff ends: last void + HOUSE_VOID_COOLOFF_SECS, when the stream's void record shows the limit is
   * reached. Without a readable record, opening is retried after VOID_RATE_RETRY_MS.
   */
  private async pauseOnVoidRate(): Promise<void> {
    const now = this.deps.clock.now();
    const rec = await this.readVoidRecord();
    const until = this.cooloffUntil(rec);
    // At least a minute ahead: the chain's clock decides the cooloff, and a local clock a few seconds fast would otherwise reopen, get
    // refused again and void a window every few seconds until the cluster caught up.
    this.setPause(Math.max(until ?? now + VOID_RATE_RETRY_MS, now + 60_000), "chain void limit");
    this.deps.log(`[${this.name}] opening paused: chain void limit (HouseVoidRate) until ${new Date(this.pausedUntil!).toISOString()}`);
  }

  /** Pause opening until `until`, and keep it across a restart (a restart during a cooloff must not open and void one more window). */
  private setPause(until: number, reason: string): void {
    this.pausedUntil = until;
    this.pausedReason = reason;
    try {
      this.deps.store.writeJson(`pause/${this.name}.json`, { until, reason });
    } catch {
      // best effort: the pause itself holds in memory
    }
  }

  private clearPause(): void {
    this.pausedUntil = null;
    try {
      this.deps.store.delete(`pause/${this.name}.json`);
    } catch {
      // best effort
    }
  }

  /** Graceful stop: no window opens from now on (see open()). */
  beginDrain(): void {
    this.draining = true;
  }

  /** No window is being opened, anchored or played: a drain may finish. */
  idle(): boolean {
    return this.cur === null && this.opening === null && this.anchor === null;
  }

  private async finishAnchor(): Promise<void> {
    const a = this.anchor!;
    this.anchor = null;
    if (!a.res!.ok) return this.abortAnchor(a, `the open anchor commitment failed (${(a.res as { error: string }).error})`, a.o.openAtMs);
    this.startOpenPhase(a.o);
  }

  /** The anchor did not land: the call is open on chain and not yet locked, so it is voided now (refunds at once); no window plays. */
  private async abortAnchor(a: AnchorState, reason: string, at: number): Promise<void> {
    this.anchor = null;
    this.cur = null;
    return this.skipOpen(a.o, reason, at, true);
  }

  /** The window is open to bets: lock_at is fixed on chain, the open message is sealed and its anchor is committed. */
  private startOpenPhase(o: Opening): void {
    const cur = this.cur!;
    const { windowId, question, openAtMs } = o;
    this.phase = "open";
    this.phaseEndsAt = cur.lockAtMs;
    const open = cur.recorder.open!;
    this.deps.emit({ type: "phase", channel: this.name, phase: "open", windowId, question: { id: question.id, text: question.text }, secretHash: open.secretHash, openAtMs, lockAtMs: cur.lockAtMs, openTick: cur.openTick, startTick: cur.startTick, sig: this.sealedSig, ...(cur.openAnchor ? { openAnchor: cur.openAnchor } : {}), ...(cur.trust !== "deterministic" ? { trust: cur.trust } : {}) });
    this.onOpen(cur);
  }

  /**
   * No window for this open: say VOID and move on. `voidOnChain` is for a call that did open (its lock_at is unusable);
   * otherwise the open may or may not have landed (a send error, a timeout), so the adapter reconciles it on chain in the
   * background and voids whatever it finds (abandonOpen). The inflight marker stays until that has run.
   */
  private async skipOpen(o: Opening, reason: string, at: number, voidOnChain = false): Promise<void> {
    this.deps.log(`[${this.name}] skip #${o.windowId}: ${reason}`);
    this.phase = "verdict";
    this.phaseEndsAt = at + VERDICT_MS;
    this.voidedWindows += 1;
    this.deps.emit({ type: "verdict", channel: this.name, windowId: o.windowId, at: Math.round(at), outcome: "VOID", reason, advisory: true, question: { id: o.question.id, text: o.question.text } });
    const chain = this.deps.chain;
    const done: Promise<void> = voidOnChain ? chain.voidCall({ channel: this.name, windowId: o.windowId, reason }) : chain.abandonOpen ? chain.abandonOpen({ channel: this.name, windowId: o.windowId, reason }) : Promise.resolve();
    this.afterVerdict(null);
    this.writeVoid({ windowId: o.windowId, at, reason, kind: "pre_lock", question: { id: o.question.id, text: o.question.text } });
    this.commit();
    // commit() cleared the inflight marker; keep it until the reconcile/void has run, so a restart in between still voids the window.
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId: o.windowId, openAtMs: o.openAtMs, lockAtMs: o.openAtMs + OPEN_MS, bind: o.bind } satisfies Inflight);
    const clear = () => {
      const cur = this.deps.store.readJson<Inflight | null>(`inflight/${this.name}.json`);
      if (cur && cur.windowId === o.windowId) this.deps.store.remove(`inflight/${this.name}.json`);
    };
    void done.then(clear, (e: unknown) => this.deps.log(`[${this.name}] reconcile #${o.windowId} failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  private async lock(at: number): Promise<void> {
    const cur = this.cur!;
    cur.inputs = await this.lockInputs(cur);
    for (const inp of cur.inputs) {
      const s = cur.recorder.addInput(inp);
      this.deps.emit({ type: "input", channel: this.name, windowId: cur.windowId, ...s });
    }
    this.phase = "beacon";
    // A live checkpoint signed now is before the drand round (>= BEACON_MIN_DELAY_MS after lock): the window's pre-beacon anchor.
    this.signLive();
    this.sinceCkpt = 0;
    this.deps.emit({ type: "phase", channel: this.name, phase: "lock", windowId: cur.windowId, lockAtMs: cur.lockAtMs, drandRound: cur.round, roundAtMs: roundTimeMs(this.deps.beacon.chain, cur.round!), at: Math.round(at), ...(cur.trust !== "deterministic" ? { trust: cur.trust } : {}) });
    await this.deps.chain.lockCall({ channel: this.name, windowId: cur.windowId, drandRound: cur.round!, lockAtMs: cur.lockAtMs });
  }

  private async startWindow(at: number): Promise<void> {
    const cur = this.cur!;
    const forbidden = this.windowForbidden();
    if (forbidden) return this.voidWindow(at, forbidden);
    // The anchor: a signed live checkpoint AT the start tick, taken before the window reseeds. Its state hash is the
    // initial snapshot's, so the snapshot hangs off the public checkpoint stream.
    const anchorHash = this.liveStateHash();
    const anchor = this.signCheckpoint(cur.windowId, { tick: this.simTick(), stateHash: anchorHash }, null)!;
    const preBeacon = tickAtMs(this.name, this.clock(), roundTimeMs(this.deps.beacon.chain, cur.round!));
    const before = this.liveTail.slice(0, -1);
    let first = -1;
    for (let i = before.length - 1; i >= 0; i--) if (before[i]!.tick <= preBeacon) { first = i; break; }
    if (first < 0) return this.voidWindow(at, "no live checkpoint was signed before the drand round's time");
    const prefix = before.slice(first);
    cur.recorder.setBeacon(cur.round!, cur.beaconSig!);
    this.lastBeacon = { round: cur.round!, sig: cur.beaconSig!, ...this.callOf(cur.windowId) };
    const entropy = windowEntropy(hexToBytes(cur.beaconSig!), cur.secret);
    const { run, initial } = this.makeRun(cur, entropy, cur.inputs);
    if (bytesToHex(run.initialStateHash) !== anchor.stateHash) throw new Error(`window #${cur.windowId}: the initial state hash differs from the live state at the start tick (sim restore mismatch)`);
    cur.run = run;
    cur.recorder.start(run, initial, anchor, prefix);
    cur.trust = this.trustLabel();
    if (cur.trust !== "deterministic") cur.display.trust = cur.trust;
    this.phase = "watch";
    this.warmingUp = false;
    this.prevEntropy = entropy;
    const call = this.deps.chain.callFor?.(this.name, cur.windowId);
    this.deps.emit({ type: "phase", channel: this.name, phase: "watch", windowId: cur.windowId, drandRound: cur.round, drandSignature: cur.beaconSig, startTick: run.startTick, at: Math.round(at), ...(call ? { call } : {}), ...(cur.trust !== "deterministic" ? { trust: cur.trust } : {}) });
    const c0 = await run.begin();
    this.signCheckpoint(cur.windowId, c0, cur);
    this.sinceCkpt = 0;
  }

  private async finish(at: number): Promise<void> {
    const cur = this.cur!;
    const run = cur.run!;
    const { reveal } = this.adoptRun(cur);
    const outcome = run.outcome();
    // verify() defines the final state hash as the window's last signed checkpoint.
    const finalStateHash = run.checkpoints[run.checkpoints.length - 1]!.stateHash;
    const display = { ...cur.display, summary: run.summary() };
    const { bundle, verdictMsg, verdictSig } = cur.recorder.finish({ outcome, finalStateHash, ...(reveal ? { reveal } : {}), display });
    const path = this.deps.store.writeBundle(bundle);
    const bundleUrl = `${this.deps.publicBaseUrl}/bundles/${this.name}/${cur.windowId}.json`;
    this.playedWindows += 1;
    this.trustCounts[cur.trust] += 1;
    this.noteLocked(cur.windowId, at, false);
    this.settled.push({ windowId: cur.windowId, outcome, path });
    if (this.settled.length > 50) this.settled.shift();
    // The window's last checkpoint was 2 s before its end: sign the final state now to keep the cadence.
    this.signCheckpoint(cur.windowId, { tick: this.simTick(), stateHash: this.liveStateHash() }, null);
    this.sinceCkpt = 0;
    this.phase = "verdict";
    this.phaseEndsAt = at + VERDICT_MS;
    this.deps.emit({
      type: "verdict",
      channel: this.name,
      windowId: cur.windowId,
      at: Math.round(at),
      outcome,
      question: { id: cur.question.id, text: cur.question.text },
      secret: bytesToHex(cur.secret),
      drandRound: cur.round,
      checkpointRoot: bundle.verdict.checkpointRoot,
      finalStateHash: bundle.verdict.finalStateHash,
      sig: bundle.verdict.sig,
      bundleUrl,
      ...(reveal ? { reveal } : {}),
      ...(cur.trust !== "deterministic" ? { trust: cur.trust } : {}),
      summary: display.summary,
      ...(this.deps.chain.callFor?.(this.name, cur.windowId) ? { call: this.deps.chain.callFor!(this.name, cur.windowId) } : {}),
    });
    if (outcome === "VOID") throw new Error("a played window cannot be void");
    // The settle runs on the chain lane, not in the tick loop. Its marker stays on disk until it lands: a restart before that runs it again.
    const pending: SettlePending = { v: 1, at: Math.round(this.deps.clock.now()), windowId: cur.windowId, outcome, drandRound: cur.round!, verdictMsg: bytesToHex(verdictMsg), verdictSig: bytesToHex(verdictSig), checkpointRoot: bundle.verdict.checkpointRoot, bundleUrl };
    this.deps.store.writeJson(`settle-pending/${this.name}/${cur.windowId}.json`, pending);
    this.sendSettle(pending, at);
    this.cur = null;
    this.afterVerdict(cur);
    this.commit();
  }

  /** Hands a pending settle to the chain adapter; the marker goes when it lands, a failure is a logged fault (RT-C-13) and the marker stays. */
  private sendSettle(p: SettlePending, at: number): void {
    const args: SettleArgs = { channel: this.name, windowId: p.windowId, outcome: p.outcome, drandRound: p.drandRound, verdictMsg: hexToBytes(p.verdictMsg), verdictSig: hexToBytes(p.verdictSig), checkpointRoot: p.checkpointRoot, bundleUrl: p.bundleUrl };
    let res: Promise<void>;
    try {
      res = Promise.resolve(this.deps.chain.settle(args));
    } catch (e) {
      res = Promise.reject(e);
    }
    void res.then(
      () => {
        try {
          this.deps.store.delete(`settle-pending/${this.name}/${p.windowId}.json`);
        } catch {
          // best effort
        }
      },
      (e: unknown) => this.fault("settle_failed", p.windowId, at, e instanceof Error ? e.message : String(e)),
    );
  }

  /** The on-chain call of a window, when the chain adapter knows it: the Hilo pack seed names it so a verifier can pin the seed round to it. */
  private callOf(windowId: number): { call?: string } {
    const call = this.deps.chain.callFor?.(this.name, windowId);
    return call ? { call } : {};
  }

  private async voidWindow(at: number, reason: string): Promise<void> {
    const cur = this.cur!;
    this.deps.log(`[${this.name}] void #${cur.windowId}: ${reason}`);
    this.phase = "verdict";
    this.phaseEndsAt = at + VERDICT_MS;
    this.cur = null;
    this.voidedWindows += 1;
    if (cur.beaconSig && cur.round !== undefined) this.lastBeacon = { round: cur.round, sig: cur.beaconSig, ...this.callOf(cur.windowId) };
    this.noteLocked(cur.windowId, at, true);
    this.deps.emit({ type: "verdict", channel: this.name, windowId: cur.windowId, at: Math.round(at), outcome: "VOID", reason: `${reason}. Entries are refunded on chain: before lock at once, after lock when the reveal deadline passes.`, advisory: true, secret: bytesToHex(cur.secret), question: { id: cur.question.id, text: cur.question.text } });
    this.writeVoid({
      windowId: cur.windowId, at, reason, kind: "post_lock", question: { id: cur.question.id, text: cur.question.text },
      ...(cur.recorder.open ? { open: cur.recorder.open } : {}),
      ...(cur.round !== undefined ? { drandRound: cur.round } : {}),
      ...(cur.beaconSig ? { drandSignature: cur.beaconSig } : {}),
      secret: bytesToHex(cur.secret),
      ...(cur.recorder.bind ? { bind: cur.recorder.bind } : {}),
    });
    await this.deps.chain.voidCall({ channel: this.name, windowId: cur.windowId, reason });
    this.afterVerdict(null);
    this.commit();
  }

  /** Recent faults (post-lock voids, failed settles), newest last: shown on /status and /faults. */
  faults: { kind: string; windowId: number; at: number; reason: string }[] = [];

  private fault(kind: string, windowId: number, at: number, reason: string): void {
    this.faults.push({ kind, windowId, at: Math.round(at), reason });
    if (this.faults.length > 50) this.faults.shift();
    this.deps.log(`[${this.name}] FAULT ${kind} #${windowId}: ${reason}`);
    this.deps.emit({ type: "fault", channel: this.name, kind, windowId, at: Math.round(at), reason });
  }

  /** Persist and announce a void. Post-lock voids are public faults whose record lets anyone replay the window the operator declined to play. */
  private writeVoid(p: Omit<VoidRecord, "v" | "channel" | "configRoot">): void {
    const rec: VoidRecord = { v: 1, channel: this.name, configRoot: bytesToHex(this.deps.configRoot), ...p };
    this.deps.store.writeJson(`voids/${this.name}/${p.windowId}.json`, rec);
    if (p.kind === "post_lock") this.fault("post_lock_void", p.windowId, p.at, p.reason);
  }

  /* ---- void rate (P4-05) and attestations (P4-01) ---- */

  private noteLocked(windowId: number, at: number, postLockVoid: boolean): void {
    this.recent.push({ windowId, at: Math.round(at), postLockVoid });
    if (this.recent.length > 100) this.recent.splice(0, this.recent.length - 100);
  }

  /** Voids at or before this time no longer count: the program cleared its record after the cooloff (P4-05). */
  private voidResetAt = -1;

  /** The rolling post-lock void rate: the last `of` locked windows no older than the cooldown. */
  voidRate(now: number): { locked: number; postLockVoids: number; rate: number; cap: { max: number; of: number; cooldownMs: number }; atCap: boolean } {
    const cap = this.deps.voidCap ?? DEFAULT_VOID_CAP;
    // The program's rule (house_void_gate): the last `of` resolved calls count; once `max` of them voided the stream is closed until `cooldownMs`
    // after the NEWEST void, and then the record starts over (voids before that moment no longer count). Never age voids one by one.
    let live = this.recent.filter((r) => r.at > this.voidResetAt).slice(-cap.of);
    let voids = live.filter((r) => r.postLockVoid);
    let atCap = cap.max > 0 && voids.length >= cap.max;
    if (atCap) {
      const newest = Math.max(...voids.map((r) => r.at));
      if (now - newest >= cap.cooldownMs) {
        this.voidResetAt = newest;
        live = this.recent.filter((r) => r.at > this.voidResetAt).slice(-cap.of);
        voids = live.filter((r) => r.postLockVoid);
        atCap = false;
      }
    }
    const postLockVoids = voids.length;
    return { locked: live.length, postLockVoids, rate: live.length ? postLockVoids / live.length : 0, cap, atCap };
  }

  /** The window id a ply played right now belongs to (the window being opened or played), or null outside any window. */
  protected attestWindowId(): number | null {
    return this.cur?.windowId ?? this.opening?.windowId ?? null;
  }

  /** Keep a gateway attestation for the window it belongs to (it goes into that window's bundle). */
  protected noteAttestation(a: SignedAttestation): void {
    if (this.cur && this.cur.windowId === a.windowId) this.cur.recorder.addAttestation(a);
    else if (this.opening && this.opening.windowId === a.windowId) this.attestBuf.push(a);
  }

  /** Recent voids, for /status and the public /voids list. */
  recentWindows(): { windowId: number; at: number; postLockVoid: boolean }[] {
    return this.recent.slice(-50);
  }

  /* ---- persistence ---- */

  commit(): void {
    const save: ChannelSave<S> = {
      v: 1,
      channel: this.name,
      nextWindowId: this.nextWindowId,
      prevEntropy: this.prevEntropy ? bytesToHex(this.prevEntropy) : null,
      checkpointPrev: bytesToHex(this.ck.prev),
      savedAtMs: Math.round(this.deps.clock.now()),
      recent: this.recent.slice(-100),
      lastBeacon: this.lastBeacon,
      sim: this.saveSim(),
    };
    this.deps.store.writeJson(`state/${this.name}.json`, save);
    this.deps.store.remove(`inflight/${this.name}.json`);
  }

  /**
   * Resume from the last committed window. A window that was open when the process died is voided
   * on chain (its secret died with the process) and its id is not reused.
   */
  async resume(): Promise<boolean> {
    const save = this.deps.store.readJson<ChannelSave<S>>(`state/${this.name}.json`);
    const inflight = this.deps.store.readJson<Inflight | null>(`inflight/${this.name}.json`);
    if (save) {
      this.loadSim(save.sim);
      this.nextWindowId = save.nextWindowId;
      this.prevEntropy = save.prevEntropy ? hexToBytes(save.prevEntropy) : null;
      this.ck = new CheckpointChain(this.name, this.deps.signer, hexToBytes(save.checkpointPrev));
      this.recent = save.recent ?? [];
      this.lastBeacon = save.lastBeacon ?? null;
    }
    // A pause that was on when the process died still holds (a restart during a cooloff would otherwise open one more window and void it).
    try {
      const pause = this.deps.store.readJson<{ until: number; reason: string } | null>(`pause/${this.name}.json`);
      if (pause && typeof pause.until === "number" && pause.until > this.deps.clock.now()) {
        this.pausedUntil = pause.until;
        this.pausedReason = typeof pause.reason === "string" ? pause.reason : "chain void limit";
      } else if (pause) this.clearPause();
    } catch {
      // an unreadable pause file is no pause
    }
    // Windows that played to a verdict but whose settle had not landed when the process died: run the settle again (idempotent on chain).
    for (const f of this.deps.store.list(`settle-pending/${this.name}`)) {
      const rel = `settle-pending/${this.name}/${f}`;
      try {
        const p = this.deps.store.readJson<SettlePending | null>(rel);
        if (!p) {
          this.deps.store.delete(rel);
          continue;
        }
        if (this.deps.clock.now() - p.at > SETTLE_PENDING_MAX_AGE_MS) {
          this.deps.store.delete(rel);
          continue;
        }
        this.deps.log(`[${this.name}] settle #${p.windowId} had not landed before the restart: sending it again`);
        this.sendSettle(p, this.deps.clock.now());
      } catch (e) {
        this.deps.log(`[${this.name}] pending settle ${f} unreadable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (inflight) {
      this.nextWindowId = Math.max(this.nextWindowId, inflight.windowId + 1);
      const reason = "house runner restarted during the window";
      this.deps.log(`[${this.name}] void #${inflight.windowId}: ${reason}`);
      this.deps.emit({ type: "verdict", channel: this.name, windowId: inflight.windowId, outcome: "VOID", reason });
      const locked = this.deps.clock.now() >= inflight.lockAtMs;
      // R2: the record is best effort. A corrupt or incompatible inflight file must never stop the void itself.
      try {
        const secret = inflight.bind && locked ? bindSecret({ channel: this.name, windowId: inflight.windowId, configRoot: this.deps.configRoot, bindTick: inflight.bind.tick, bindStateHash: this.bindHashOf(inflight.bind.state), nonce: hexToBytes(inflight.bind.nonce) }) : null;
        this.writeVoid({ windowId: inflight.windowId, at: this.deps.clock.now(), reason, kind: locked ? "post_lock" : "pre_lock", ...(secret && inflight.bind ? { secret: bytesToHex(secret), bind: inflight.bind } : {}) });
        if (locked) this.noteLocked(inflight.windowId, this.deps.clock.now(), true);
      } catch (e) {
        this.deps.log(`[${this.name}] void #${inflight.windowId}: could not write the void record (${e instanceof Error ? e.message : String(e)}); voiding on chain anyway`);
        try {
          this.writeVoid({ windowId: inflight.windowId, at: this.deps.clock.now(), reason, kind: locked ? "post_lock" : "pre_lock" });
        } catch {
          // best effort only
        }
      }
      await this.deps.chain.voidCall({ channel: this.name, windowId: inflight.windowId, reason });
      this.deps.store.remove(`inflight/${this.name}.json`);
    }
    return !!save;
  }

  status(): Record<string, unknown> {
    return {
      channel: this.name,
      phase: this.phase,
      tick: this.simTick(),
      windowId: this.cur?.windowId ?? null,
      nextWindowId: this.nextWindowId,
      question: this.cur ? { id: this.cur.question.id, text: this.cur.question.text } : null,
      openAtMs: this.cur?.openAtMs ?? null,
      lockAtMs: this.cur?.lockAtMs ?? null,
      secretHash: this.cur?.recorder.open?.secretHash ?? null,
      drandRound: this.cur?.round ?? null,
      lastCheckpoint: this.lastCheckpoint,
      lastSettled: this.settled.at(-1) ?? null,
      voidedWindows: this.voidedWindows,
      playedWindows: this.playedWindows,
      faults: this.faults.slice(-10),
      postLockVoids: this.faults.filter((f) => f.kind === "post_lock_void").length,
      voidRate: this.voidRate(this.deps.clock.now()),
      trust: { current: this.cur?.trust ?? this.trustLabel(), played: { ...this.trustCounts } },
      draining: this.draining,
      paused: this.pausedUntil !== null ? { reason: this.pausedReason, until: this.pausedUntil } : this.blocked ? { reason: this.blocked, until: null } : this.waitingForViewers ? { reason: "waiting for viewers", until: null } : null,
      warmingUp: this.warmingUp && this.pausedUntil === null && !this.blocked,
      ...this.statusExtra(),
      fatal: this.fatal?.message ?? null,
    };
  }
}
