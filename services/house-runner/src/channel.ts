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
  type WindowInput,
  type WindowRun,
} from "@onair/house-sim";
import type { BeaconSource, ChainAdapter, Clock, DiskStore } from "./infra.ts";

/** "opening": open_call is in flight (the sim and the checkpoint stream keep running meanwhile). */
export type Phase = "idle" | "opening" | "open" | "beacon" | "watch" | "verdict";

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
  /** True when the window's play depends on the operator (an LLM headline game): Play mode only, labelled operator-trusted. */
  operatorTrusted: boolean;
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

/** open_call in flight. `res` is set when it has resolved or failed. */
interface Opening {
  windowId: number;
  question: BundleQuestion;
  secret: Uint8Array;
  openAtMs: number;
  operatorTrusted: boolean;
  bind: NonNullable<ReplayBundle["bind"]>;
  res?: { ok: true; value: void | { lockAtMs: number } } | { ok: false; error: string };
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
  /** True while the window's play depends on the operator (Engine Room headline game): shown as operator-trusted. */
  protected operatorTrusted(): boolean {
    return false;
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

  /** Start ticking from the current sim tick at `now`, with the first open at `now`. */
  start(now: number): void {
    this.epochMs = now;
    this.baseTick = this.simTick();
    this.phase = "verdict";
    this.phaseEndsAt = now;
  }

  /** The house clock committed in the config root: sim tick baseTick happens at epochMs. Valid after start(). */
  clock(): HouseClock {
    return { epochMs: this.epochMs, baseTick: this.baseTick };
  }

  tickTime(tick: number): number {
    return this.epochMs + ((tick - this.baseTick) * 1000) / this.hz;
  }

  private nextEventAt(): number {
    switch (this.phase) {
      case "open":
      case "verdict":
        return this.phaseEndsAt;
      case "opening":
        return this.opening!.openAtMs + OPEN_CALL_TIMEOUT_MS;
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
        if (this.phase === "opening") {
          // open_call runs off the loop; look at its result between ticks (never block the sim or the checkpoint stream).
          await new Promise<void>((r) => setImmediate(r));
          if (this.opening!.res) {
            await this.finishOpen();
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
      return this.skipOpen(o, `open_call did not answer within ${OPEN_CALL_TIMEOUT_MS / 1000} s`, at);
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
    if (!this.canOpen()) {
      this.phaseEndsAt = at + VERDICT_MS;
      return;
    }
    const windowId = this.nextWindowId++;
    const question = this.drawQuestion(windowId);
    // RT-C-1: the secret is derived from the live world NOW (before open_call, so before the drand round exists); the
    // on-chain window commitment therefore pins the world the window will start from. verify() re-derives both.
    const nonce = randomBytes(32);
    const bindTick = this.simTick();
    const bind = { nonce: bytesToHex(nonce), tick: bindTick, state: this.bindState() };
    const secret = bindSecret({ channel: this.name, windowId, configRoot: this.deps.configRoot, bindTick, bindStateHash: this.liveStateHash(), nonce });
    const openAtMs = Math.round(at);
    const lockGuess = openAtMs + OPEN_MS;
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId, openAtMs, lockAtMs: lockGuess, bind } satisfies Inflight);
    // The call opens on chain first: open_call fixes lock_at from the block time, and the drand round (and so the start
    // tick) come from that lock_at, never from this process's clock. Nothing is signed before the chain answers.
    const o: Opening = { windowId, question, secret, openAtMs, operatorTrusted: this.operatorTrusted(), bind };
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
    if (!res.ok) return this.skipOpen(o, `open_call failed (${res.error})`, at);
    const chain = this.deps.chain;
    const onChain = !!chain.callFor; // adapters that write to a chain can tell whether the call exists
    if (onChain && !chain.callFor!(this.name, o.windowId)) return this.skipOpen(o, "the call could not be opened on chain", at);
    let lockAtMs = o.openAtMs + OPEN_MS;
    const chainLock = res.value && typeof res.value.lockAtMs === "number" ? res.value.lockAtMs : null;
    if (chainLock !== null) {
      // Bound the chain's lock_at by the local clock: a validator clock a few seconds off would fix a drand round that is
      // already public at true time (or leave a 0 s / minutes-long betting phase).
      const skew = chainLock - o.openAtMs;
      if (skew < LOCK_MIN_AFTER_OPEN_MS || skew > LOCK_MAX_AFTER_OPEN_MS) {
        return this.skipOpen(o, `the chain's lock time is ${skew} ms after the open, outside ${LOCK_MIN_AFTER_OPEN_MS} to ${LOCK_MAX_AFTER_OPEN_MS} ms (clock skew)`, at, true);
      }
      lockAtMs = chainLock;
    } else if (onChain) {
      // The call exists but its lock_at is unknown: never play a window on a guessed clock. It is still OPEN: void it now.
      return this.skipOpen(o, "the call's lock_at could not be read back from the chain", at, true);
    }
    const { windowId, question, secret, openAtMs } = o;
    const recorder = new WindowRecorder({ channel: this.name, windowId, signer: this.deps.signer, configRoot: this.deps.configRoot, configParts: this.deps.configParts, drandChain: this.deps.beacon.chain, sim: this.simInfo() });
    const openTick = this.simTick();
    const { sig } = recorder.sealOpen({ openAtMs, lockAtMs, openTick, question, secret });
    recorder.setBind(o.bind);
    const round = lockRound(this.deps.beacon.chain, lockAtMs);
    const startTick = startTickFor(this.name, { clock: this.clock(), roundAtMs: roundTimeMs(this.deps.beacon.chain, round) });
    this.cur = { windowId, question, secret, openAtMs, lockAtMs, openTick, startTick, recorder, operatorTrusted: o.operatorTrusted, round, inputs: [], display: o.operatorTrusted ? { trust: "operator-trusted" } : {} };
    this.phase = "open";
    this.phaseEndsAt = lockAtMs;
    this.deps.store.writeJson(`inflight/${this.name}.json`, { windowId, openAtMs, lockAtMs, bind: o.bind } satisfies Inflight);
    const open = recorder.open!;
    this.deps.emit({ type: "phase", channel: this.name, phase: "open", windowId, question: { id: question.id, text: question.text }, secretHash: open.secretHash, openAtMs, lockAtMs, openTick, startTick, sig: bytesToHex(sig), ...(o.operatorTrusted ? { trust: "operator-trusted" } : {}) });
    this.onOpen(this.cur);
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
    this.deps.emit({ type: "phase", channel: this.name, phase: "lock", windowId: cur.windowId, lockAtMs: cur.lockAtMs, drandRound: cur.round, roundAtMs: roundTimeMs(this.deps.beacon.chain, cur.round!), at: Math.round(at) });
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
    const entropy = windowEntropy(hexToBytes(cur.beaconSig!), cur.secret);
    const { run, initial } = this.makeRun(cur, entropy, cur.inputs);
    if (bytesToHex(run.initialStateHash) !== anchor.stateHash) throw new Error(`window #${cur.windowId}: the initial state hash differs from the live state at the start tick (sim restore mismatch)`);
    cur.run = run;
    cur.recorder.start(run, initial, anchor, prefix);
    if (this.operatorTrusted()) {
      cur.operatorTrusted = true;
      cur.display.trust = "operator-trusted";
    }
    this.phase = "watch";
    this.prevEntropy = entropy;
    const call = this.deps.chain.callFor?.(this.name, cur.windowId);
    this.deps.emit({ type: "phase", channel: this.name, phase: "watch", windowId: cur.windowId, drandRound: cur.round, drandSignature: cur.beaconSig, startTick: run.startTick, at: Math.round(at), ...(call ? { call } : {}), ...(cur.operatorTrusted ? { trust: "operator-trusted" } : {}) });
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
      ...(cur.operatorTrusted ? { trust: "operator-trusted" } : {}),
      summary: display.summary,
      ...(this.deps.chain.callFor?.(this.name, cur.windowId) ? { call: this.deps.chain.callFor!(this.name, cur.windowId) } : {}),
    });
    if (outcome === "VOID") throw new Error("a played window cannot be void");
    try {
      await this.deps.chain.settle({ channel: this.name, windowId: cur.windowId, outcome, drandRound: cur.round!, verdictMsg, verdictSig, checkpointRoot: bundle.verdict.checkpointRoot, bundleUrl });
    } catch (e) {
      // RT-C-13: the bundle (with the secret) is already public; a settle that does not land is a logged fault, not a silent void.
      this.fault("settle_failed", cur.windowId, at, e instanceof Error ? e.message : String(e));
      throw e;
    }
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
      const locked = this.deps.clock.now() >= inflight.lockAtMs;
      // R2: the record is best effort. A corrupt or incompatible inflight file must never stop the void itself.
      try {
        const secret = inflight.bind && locked ? bindSecret({ channel: this.name, windowId: inflight.windowId, configRoot: this.deps.configRoot, bindTick: inflight.bind.tick, bindStateHash: this.bindHashOf(inflight.bind.state), nonce: hexToBytes(inflight.bind.nonce) }) : null;
        this.writeVoid({ windowId: inflight.windowId, at: this.deps.clock.now(), reason, kind: locked ? "post_lock" : "pre_lock", ...(secret && inflight.bind ? { secret: bytesToHex(secret), bind: inflight.bind } : {}) });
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
      fatal: this.fatal?.message ?? null,
    };
  }
}
