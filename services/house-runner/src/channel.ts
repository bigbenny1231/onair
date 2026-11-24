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
  hexToBytes,
  lockRound,
  OPEN_MS,
  randomBytes,
  roundTimeMs,
  secretHash as sealSecret,
  startTickFor,
  TICK_HZ,
  VERDICT_MS,
  windowEntropy,
  WindowRecorder,
  type BundleInitial,
  type BundleQuestion,
  type ChannelName,
  type Checkpoint,
  type FeedSigner,
  type Outcome,
  type ReplayBundle,
  type WindowInput,
  type WindowRun,
} from "@onair/house-sim";
import type { BeaconSource, ChainAdapter, Clock, DiskStore } from "./infra.ts";

export type Phase = "idle" | "open" | "beacon" | "watch" | "verdict";

export type FeedEvent = { type: string; channel: ChannelName; [k: string]: unknown };

export interface ChannelDeps {
  clock: Clock;
  signer: FeedSigner;
  beacon: BeaconSource;
  chain: ChainAdapter;
  store: DiskStore;
  configRoot: Uint8Array;
  emit: (e: FeedEvent) => void;
  log: (m: string) => void;
  publicBaseUrl: string;
  /** HOUSE_CLOCK=chain only: delay a window's open to this time (see alignOpenToRound). */
  alignOpen?: (at: number) => number;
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
  sim: S;
}

interface Inflight {
  windowId: number;
  openAtMs: number;
  lockAtMs: number;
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
  /** Last signed live (out-of-window) checkpoint: the anchor a window's checkpoint 0 links to. */
  private lastLive: { windowId: number; tick: number; stateHash: string; prevDigest: string; sig: string } | null = null;
  voidedWindows = 0;
  playedWindows = 0;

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
  protected abstract drawQuestion(windowId: number): BundleQuestion;
  /** Called at open (after the seal): start coach picks and the like. */
  protected onOpen(_cur: CurrentWindow): void {}
  /** Called at lock: return the inputs that take effect at window start. */
  protected async lockInputs(_cur: CurrentWindow): Promise<WindowInput[]> {
    return [];
  }
  /** Whether a new window may open now (Engine Room: not while an LLM headline game is on, unless opted in). */
  protected canOpen(): boolean {
    return true;
  }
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

  /** Start ticking from the current sim tick at `now`, with the first open at `now`. */
  start(now: number): void {
    this.epochMs = now;
    this.baseTick = this.simTick();
    this.phase = "verdict";
    this.phaseEndsAt = now;
  }

  tickTime(tick: number): number {
    return this.epochMs + ((tick - this.baseTick) * 1000) / this.hz;
  }

  private nextEventAt(): number {
    switch (this.phase) {
      case "open":
      case "verdict":
        return this.phaseEndsAt;
      case "beacon": {
        const cur = this.cur!;
        const t = roundTimeMs(this.deps.beacon.chain, cur.round!);
        return cur.fetchStarted ? cur.lockAtMs + BEACON_TIMEOUT_MS : t;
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
    if (this.phase === "open") return this.lock(at);
    if (this.phase === "beacon") {
      const cur = this.cur!;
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
      if (t === cur.startTick && cur.beaconSig && this.lastLive && this.lastLive.tick < t) return this.startWindow(at);
      if (t >= cur.startTick) return this.voidWindow(at, t > cur.startTick ? `start tick ${cur.startTick} passed` : `drand round ${cur.round} not in hand at the committed start tick ${cur.startTick}${cur.beaconError ? ` (${cur.beaconError})` : ""}`);
    }
    this.sinceCkpt += 1;
    if (this.sinceCkpt >= CHECKPOINT_TICKS[this.name]) {
      this.sinceCkpt = 0;
      this.signCheckpoint(this.cur?.windowId ?? Math.max(0, this.nextWindowId - 1), { tick: this.simTick(), stateHash: this.liveStateHash() }, null);
    }
  }

  private signCheckpoint(windowId: number, c: Checkpoint, cur: CurrentWindow | null): void {
    const signed = this.ck.sign(windowId, c);
    if (cur) cur.recorder.addCheckpoint(signed);
    else this.lastLive = { windowId, tick: signed.tick, stateHash: signed.stateHash, prevDigest: signed.prevDigest, sig: signed.sig };
    this.lastCheckpoint = { tick: signed.tick, stateHash: signed.stateHash, sig: signed.sig, windowId };
    this.deps.emit({ type: "checkpoint", channel: this.name, windowId, tick: signed.tick, stateHash: signed.stateHash, prevDigest: signed.prevDigest, sig: signed.sig, inWindow: !!cur });
  }

  /* ---- phases ---- */

  private async open(at: number): Promise<void> {
    if (!this.canOpen()) {
      this.phaseEndsAt = at + VERDICT_MS;
      return;
    }
    const windowId = this.nextWindowId++;
    const question = this.drawQuestion(windowId);
    const secret = randomBytes(32);
    const recorder = new WindowRecorder({ channel: this.name, windowId, signer: this.deps.signer, configRoot: this.deps.configRoot, drandChain: this.deps.beacon.chain, sim: this.simInfo() });
    const openAtMs = Math.round(at);
    let lockAtMs = openAtMs + OPEN_MS;
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId, openAtMs, lockAtMs } satisfies Inflight);
    // The call opens on chain first: open_call fixes lock_at from the block time, and the drand round (and so the start
    // tick) must come from that lock_at, not from this process's clock. The open message is signed after, still long before
    // the beacon exists.
    const secretHashHex = bytesToHex(sealSecret(secret));
    const opened = await this.deps.chain.openCall({ channel: this.name, windowId, questionId: question.id, question: question.text, secretHash: secretHashHex, openAtMs, lockAtMs, secret });
    if (opened && typeof opened.lockAtMs === "number") lockAtMs = opened.lockAtMs;
    if (this.deps.chain.callFor && !this.deps.chain.callFor(this.name, windowId)) {
      const reason = "the call could not be opened on chain";
      this.deps.log(`[${this.name}] skip #${windowId}: ${reason}`);
      this.phase = "verdict";
      this.phaseEndsAt = at + VERDICT_MS;
      this.voidedWindows += 1;
      this.deps.emit({ type: "verdict", channel: this.name, windowId, outcome: "VOID", reason, question: { id: question.id, text: question.text } });
      this.afterVerdict(null);
      this.commit();
      return;
    }
    const openTick = this.simTick();
    const { sig } = recorder.sealOpen({ openAtMs, lockAtMs, openTick, question, secret });
    const round = lockRound(this.deps.beacon.chain, lockAtMs);
    const startTick = startTickFor(this.name, { openTick, openAtMs, roundAtMs: roundTimeMs(this.deps.beacon.chain, round) });
    this.cur = { windowId, question, secret, openAtMs, lockAtMs, openTick, startTick, round, recorder, inputs: [], display: {} };
    this.phase = "open";
    this.phaseEndsAt = lockAtMs;
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId, openAtMs, lockAtMs } satisfies Inflight);
    const open = recorder.open!;
    this.deps.emit({ type: "phase", channel: this.name, phase: "open", windowId, question: { id: question.id, text: question.text }, secretHash: open.secretHash, openAtMs, lockAtMs, openTick, startTick, sig: bytesToHex(sig) });
    this.onOpen(this.cur);
  }

  private async lock(at: number): Promise<void> {
    const cur = this.cur!;
    cur.inputs = await this.lockInputs(cur);
    for (const inp of cur.inputs) {
      const s = cur.recorder.addInput(inp);
      this.deps.emit({ type: "input", channel: this.name, windowId: cur.windowId, ...s });
    }
    this.phase = "beacon";
    this.deps.emit({ type: "phase", channel: this.name, phase: "lock", windowId: cur.windowId, lockAtMs: cur.lockAtMs, drandRound: cur.round, roundAtMs: roundTimeMs(this.deps.beacon.chain, cur.round!), at: Math.round(at) });
    await this.deps.chain.lockCall({ channel: this.name, windowId: cur.windowId, drandRound: cur.round!, lockAtMs: cur.lockAtMs });
  }

  private async startWindow(at: number): Promise<void> {
    const cur = this.cur!;
    cur.recorder.setBeacon(cur.round!, cur.beaconSig!);
    const entropy = windowEntropy(hexToBytes(cur.beaconSig!), cur.secret);
    const { run, initial } = this.makeRun(cur, entropy, cur.inputs);
    cur.run = run;
    cur.recorder.start(run, initial, { ...this.lastLive! });
    this.phase = "watch";
    this.prevEntropy = entropy;
    const call = this.deps.chain.callFor?.(this.name, cur.windowId);
    this.deps.emit({ type: "phase", channel: this.name, phase: "watch", windowId: cur.windowId, drandRound: cur.round, drandSignature: cur.beaconSig, startTick: run.startTick, at: Math.round(at), ...(call ? { call } : {}) });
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
      summary: display.summary,
      ...(this.deps.chain.callFor?.(this.name, cur.windowId) ? { call: this.deps.chain.callFor!(this.name, cur.windowId) } : {}),
    });
    if (outcome === "VOID") throw new Error("a played window cannot be void");
    await this.deps.chain.settle({ channel: this.name, windowId: cur.windowId, outcome, drandRound: cur.round!, verdictMsg, verdictSig, checkpointRoot: bundle.verdict.checkpointRoot, bundleUrl });
    this.cur = null;
    this.afterVerdict(cur);
    this.commit();
  }

  private async voidWindow(at: number, reason: string): Promise<void> {
    const cur = this.cur!;
    this.deps.log(`[${this.name}] void #${cur.windowId}: ${reason}`);
    this.phase = "verdict";
    this.phaseEndsAt = at + VERDICT_MS;
    this.cur = null;
    this.voidedWindows += 1;
    this.deps.emit({ type: "verdict", channel: this.name, windowId: cur.windowId, at: Math.round(at), outcome: "VOID", reason: `${reason}. Entries are refunded on chain: before lock at once, after lock when the reveal deadline passes.`, advisory: true, secret: bytesToHex(cur.secret), question: { id: cur.question.id, text: cur.question.text } });
    await this.deps.chain.voidCall({ channel: this.name, windowId: cur.windowId, reason });
    this.afterVerdict(null);
    this.commit();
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
    }
    if (inflight) {
      this.nextWindowId = Math.max(this.nextWindowId, inflight.windowId + 1);
      const reason = "house runner restarted during the window";
      this.deps.log(`[${this.name}] void #${inflight.windowId}: ${reason}`);
      this.deps.emit({ type: "verdict", channel: this.name, windowId: inflight.windowId, outcome: "VOID", reason });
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
      fatal: this.fatal?.message ?? null,
    };
  }
}
