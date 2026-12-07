/** The three house channels on top of HouseChannel. */
import {
  BOTBALL_QUESTIONS,
  hiloOutcome,
  BotballSim,
  BotballWindow,
  botballLine,
  botballRulesFor,
  ATTEST_DECLINE,
  bytesToHex,
  ChessSim,
  chessLine,
  ENGINE_QUESTIONS,
  ENGINE_VERSION,
  datasetRootHex,
  derivePack,
  hiloPackId,
  engineFallbackMove,
  EngineWindow,
  headlineOverlaps,
  HiloWindow,
  hiloStateHash,
  HOUSE_ENGINES,
  LLM_FALLBACK_NODES,
  makePairing,
  OPEN_MS,
  packProof,
  PHYSICS_VERSION,
  pickQuestionIndex,
  positionHashOf,
  randomBytes,
  roundAt,
  SAMPLE_FACT_SETS,
  SIM_VERSION,
  verifyAttestationSig,
  WATCH_MS,
  type HeadlineSchedule,
  type PackSeed,
  type BotballFrame,
  type BotballSnapshot,
  type BundleInitial,
  type BundleQuestion,
  type ChessState,
  type Coach,
  type CoachPick,
  type HiloState,
  type MoveProvider,
  type Pack,
  type PackSecrets,
  type PlayerCfg,
  type ReplayBundle,
  type UciClient,
  type WindowInput,
  type WindowRun,
} from "@onair/house-sim";
import { llmMove, type AiGateway } from "./ai.ts";
import { HouseChannel, type ChannelDeps, type CurrentWindow, type Trust } from "./channel.ts";

/* ================= Botball ================= */

/**
 * The Botball rules of the sim version this runner commits in the config root (SIM_VERSION, so 0.1.1: corner referee).
 * Every live sim, restored save and window plays under them, so the bundles replay under the committed version's rules.
 * A save written by a 0.1.0 runner restores fine (snapshots are the same in every version) and plays on under these.
 */
const BOTBALL_RULES = botballRulesFor(SIM_VERSION)!;

export interface BotballSave {
  snapshot: BotballSnapshot;
  windowsInMatch: number;
  matchNo: number;
}

export class BotballChannel extends HouseChannel<BotballSave> {
  sim: BotballSim;
  coaches: [Coach, Coach];
  matchWindows: number;
  windowsInMatch = 0;
  matchNo = 1;
  private picks: Promise<[CoachPick, CoachPick]> | null = null;
  /** Frames at 20 Hz waiting for the next batch flush. */
  frameBuf: BotballFrame[] = [];

  constructor(deps: ChannelDeps, opts: { coaches: [Coach, Coach]; matchWindows?: number; seed?: Uint8Array }) {
    super("botball", deps);
    this.coaches = opts.coaches;
    this.matchWindows = opts.matchWindows ?? 20;
    this.sim = BotballSim.create(opts.seed ?? randomBytes(32), BOTBALL_RULES);
  }

  simTick(): number {
    return this.sim.game.tick;
  }

  protected async stepLive(): Promise<void> {
    this.sim.step();
    this.afterTick(null);
  }

  protected liveStateHash(): Uint8Array {
    return this.sim.stateHash();
  }

  protected bindState(): BundleInitial {
    return { channel: "botball", snapshot: this.sim.snapshot() };
  }

  protected bindHashOf(state: BundleInitial): Uint8Array {
    if (state.channel !== "botball") throw new Error("bind channel");
    const sim = BotballSim.restore(state.snapshot, BOTBALL_RULES);
    try {
      return sim.stateHash();
    } finally {
      sim.free();
    }
  }

  private afterTick(cur: CurrentWindow | null): void {
    for (const e of this.sim.drainEvents()) {
      const line = botballLine(e);
      if (line) {
        this.deps.emit({ type: "pbp", channel: "botball", tick: e.tick, kind: e.kind, line });
        if (cur) ((cur.display.pbp ??= []) as string[]).push(line);
      }
    }
    if (this.sim.game.tick % 3 === 0) this.frameBuf.push(this.sim.frame());
    if (this.frameBuf.length > 200) this.frameBuf.splice(0, this.frameBuf.length - 200);
  }

  protected drawQuestion(windowId: number): BundleQuestion {
    const q = BOTBALL_QUESTIONS[pickQuestionIndex(BOTBALL_QUESTIONS.length, windowId, this.prevEntropy)]!;
    return { channel: "botball", id: q.id, text: q.text, pred: q.pred };
  }

  protected onOpen(cur: CurrentWindow): void {
    const g = this.sim.game;
    const ctx = (team: 0 | 1) => ({ team, windowId: cur.windowId, score: [g.score[0], g.score[1]] as [number, number], cards: [g.cards[0], g.cards[1]] as [typeof g.cards[0], typeof g.cards[1]], stats: structuredClone(g.stats), matchSeconds: g.tick / 60 });
    const p = Promise.all([this.coaches[0].pick(ctx(0)), this.coaches[1].pick(ctx(1))]);
    this.picks = p;
    void p.then(
      (picks) => {
        if (this.cur !== cur) return;
        cur.display.coaches = picks.map((pk, team) => ({ team, card: pk.card, reason: pk.reason, source: pk.source }));
        this.deps.emit({ type: "coach", channel: "botball", windowId: cur.windowId, picks: cur.display.coaches });
      },
      () => undefined,
    );
  }

  protected async lockInputs(cur: CurrentWindow): Promise<WindowInput[]> {
    const picks = await (this.picks ?? Promise.reject(new Error("no picks")));
    this.picks = null;
    cur.display.coaches ??= picks.map((pk, team) => ({ team, card: pk.card, reason: pk.reason, source: pk.source }));
    return picks.map((pk, team) => ({ offset: 0, actor: team, payload: `card:${pk.card}` }));
  }

  protected makeRun(cur: CurrentWindow, entropy: Uint8Array, inputs: WindowInput[]): { run: WindowRun; initial: BundleInitial } {
    const q = cur.question;
    if (q.channel !== "botball") throw new Error("question channel");
    const snapshot = this.sim.snapshot();
    const run = new BotballWindow(snapshot, entropy, inputs, q.pred, BOTBALL_RULES);
    // The window's restored sim becomes the live sim (both paths run identical code).
    this.sim.free();
    this.sim = run.sim;
    return { run, initial: { channel: "botball", snapshot } };
  }

  protected afterStep(cur: CurrentWindow): void {
    this.afterTick(cur);
  }

  protected adoptRun(): { reveal?: { answer: string; salt: string } } {
    return {};
  }

  protected afterVerdict(cur: CurrentWindow | null): void {
    if (!cur) return;
    this.windowsInMatch += 1;
    if (this.windowsInMatch >= this.matchWindows) {
      const final = [...this.sim.game.score];
      this.sim.free();
      this.sim = BotballSim.create(this.prevEntropy ?? randomBytes(32), BOTBALL_RULES);
      this.windowsInMatch = 0;
      this.matchNo += 1;
      this.deps.emit({ type: "pbp", channel: "botball", tick: this.sim.game.tick, kind: "full_time", line: `Full time: Red ${final[0]}, Blue ${final[1]}. New match coming up.` });
    }
  }

  saveSim(): BotballSave {
    return { snapshot: this.sim.snapshot(), windowsInMatch: this.windowsInMatch, matchNo: this.matchNo };
  }

  loadSim(s: BotballSave): void {
    this.sim.free();
    this.sim = BotballSim.restore(s.snapshot, BOTBALL_RULES);
    this.windowsInMatch = s.windowsInMatch;
    this.matchNo = s.matchNo;
  }

  protected simInfo(): ReplayBundle["sim"] {
    return { version: SIM_VERSION, physics: PHYSICS_VERSION };
  }

  /**
   * The match as it stands now (the house market resolver reads it inside a checkpoint event, so it is the state that checkpoint signs).
   * Score order is the sim's: Red (team 0), Blue (team 1).
   */
  marketObservation(): { matchNo: number; windowsInMatch: number; score: { red: number; blue: number }; simTick: number } {
    const g = this.sim.game;
    return { matchNo: this.matchNo, windowsInMatch: this.windowsInMatch, score: { red: g.score[0], blue: g.score[1] }, simTick: g.tick };
  }

  takeFrames(): BotballFrame[] {
    const f = this.frameBuf;
    this.frameBuf = [];
    return f;
  }
}

/* ================= Engine Room ================= */

export interface EngineSave {
  state: ChessState;
  headlineDay: string;
}

export class EngineChannel extends HouseChannel<EngineSave> {
  sim!: ChessSim;
  engine: UciClient;
  gateway: AiGateway | null;
  headlineModels: [string, string];
  headlineUtc: string;
  headlineDay = "";
  /** Allow calls on LLM headline games. */
  headlineWindows: boolean;
  /** P4-11: the committed headline schedule (null = no headline game). Applied inside the sim at game boundaries. */
  readonly schedule: HeadlineSchedule | null;
  /**
   * P4-01: the gateway attestation key pinned in the config root (null = the gateway signs nothing: LLM moves are operator-trusted and
   * calls on a headline game are honoured on Play-mode streams only).
   */
  readonly attestKey: string | null;
  /** An LLM move since the bind has no gateway attestation (the gateway could not be reached): Real-mode windows then void. */
  private attestGap = false;
  /** When the gateway last failed to attest a move (ms), 0 = it is answering. A Real-mode stream opens no headline call while it is down. */
  private attestFailedAt = 0;
  readonly attestRetryMs = 20_000;

  /**
   * P4-01: how Real-mode streams may take calls on LLM headline games (see RunnerConfig.headlineRealStreams). "off": never. "rederivable": the
   * pinned local model plays and the verifier re-derives every move. "independent-key": cloud models, key held by an independent signer.
   */
  private readonly realStreams: "off" | "rederivable" | "independent-key";
  /** The re-derivable local model the gateway reported (null = none). */
  private readonly local: { model: string; manifest: string; modelId: string } | null;
  /** The model ids a cloud attestation may name (committed in the config root). */
  private readonly cloudIds: string[];

  /** The game as it stands now (the house market resolver reads it inside a checkpoint event, so it is the state that checkpoint signs). */
  marketObservation(): { gameNo: number; plies: number; result: "" | "1-0" | "0-1" | "1/2-1/2"; evalCp: number; simTick: number } {
    const s = this.sim.state;
    return { gameNo: s.gameNo, plies: s.moves.length, result: s.result, evalCp: s.evalCp, simTick: s.tick };
  }

  constructor(deps: ChannelDeps, opts: { engine: UciClient; gateway: AiGateway | null; headlineModels: [string, string]; headlineUtc: string; headlineWindows?: boolean; schedule?: HeadlineSchedule | null; attestKey?: string | null; realStreams?: "off" | "rederivable" | "independent-key"; local?: { model: string; manifest: string; modelId: string } | null; cloudIds?: string[] }) {
    super("engine-room", deps);
    this.headlineWindows = opts.headlineWindows ?? true;
    this.engine = opts.engine;
    this.gateway = opts.gateway;
    this.headlineModels = opts.headlineModels;
    this.headlineUtc = opts.headlineUtc;
    this.schedule = opts.schedule !== undefined ? opts.schedule : opts.gateway && opts.headlineUtc ? { utc: opts.headlineUtc, durationMs: 3_600_000, models: opts.headlineModels } : null;
    this.attestKey = opts.attestKey ?? null;
    this.realStreams = opts.realStreams ?? "off";
    this.local = opts.local ?? null;
    this.cloudIds = opts.cloudIds ?? [];
  }

  async init(seed?: Uint8Array, players: [PlayerCfg, PlayerCfg] = HOUSE_ENGINES): Promise<void> {
    this.sim = await ChessSim.create(this.engine, { players, seed: seed ?? randomBytes(32) });
    this.sim.setPairing(this.pairingFn());
  }

  /** The headline schedule on the channel's committed house clock (read lazily: the clock is fixed after resume, when start() runs). */
  private pairingFn() {
    // Rounded the way the committed clock part is (clockPartValue), so the runner and verify() decide a boundary identically.
    return (p: Parameters<ReturnType<typeof makePairing>>[0]) => {
      const c = this.clock();
      return makePairing(this.schedule, { epochMs: Math.round(c.epochMs), baseTick: Math.round(c.baseTick) })(p);
    };
  }

  simTick(): number {
    return this.sim.state.tick;
  }

  private attestOn(): boolean {
    return this.headlineWindows && !!this.gateway && !!this.attestKey;
  }

  /** Real-mode (and unknown-mode) streams need an attestation for every LLM move; Play-mode streams fall back to operator-trusted. */
  private attestRequired(): boolean {
    return this.deps.chain.modeFor?.(this.name) !== "play";
  }

  /**
   * P4-01: an independent check of the attested moves exists (the verifier can re-derive them, or an independent signer holds the key).
   * Without it a gateway signature only proves "signed by the key the operator named", so Real-mode streams take no headline calls.
   */
  private realIndependent(): boolean {
    if (this.realStreams === "rederivable") return !!this.local;
    return this.realStreams === "independent-key";
  }

  private askMode(): "cloud" | "local" {
    return this.realStreams === "rederivable" && this.local ? "local" : "cloud";
  }

  /** Attestations may be relied on for this stream: Play streams always (operator-trusted label), Real streams only with an independent check. */
  private attestUsable(): boolean {
    return this.attestOn() && (!this.attestRequired() || this.realIndependent());
  }

  private attestHealthy(): boolean {
    return this.attestFailedAt === 0 || this.deps.clock.now() - this.attestFailedAt >= this.attestRetryMs;
  }

  protected attestHeadNow(): { seq: number; h: string } | undefined {
    return this.attestKey && this.gateway?.witness ? this.gateway.witness.head() : undefined;
  }

  protected onBind(): void {
    this.attestGap = false;
  }

  /**
   * The model's move for an input player, attested by the gateway (single-shot: asking again gives the same answer). Null when the gateway
   * could not give a checkable attestation; the caller then plays the engine fallback and the window is not attested.
   */
  private async attestedMove(sim: ChessSim): Promise<{ uci: string; illegal: number } | null> {
    const gw = this.gateway!;
    const ply = sim.state.tick;
    const fen = sim.fen();
    const legal = sim.legalMoves();
    const wid = this.attestWindowId();
    const configRoot = bytesToHex(this.deps.configRoot);
    // Nobody watches the room: the model is not asked (the engine plays), and that is not a gateway failure.
    if (gw.active && !gw.active("headline_move")) return null;
    try {
      const got = await gw.attestMove({ configRoot, windowId: wid ?? this.nextWindowId, ply, fen, history: sim.state.moves, mode: this.askMode() });
      const a = got.attestation;
      if (got.key !== this.attestKey) throw new Error("the gateway signs with another key than the one committed in the config root");
      if (this.askMode() === "local" ? a.modelId !== this.local!.modelId : !this.cloudIds.includes(a.modelId) && a.move !== ATTEST_DECLINE) throw new Error(`the attestation names model ${a.modelId}, which the config root does not commit`);
      if (a.ply !== ply || a.windowId !== (wid ?? this.nextWindowId) || a.positionHash.toLowerCase() !== bytesToHex(positionHashOf(fen))) throw new Error("the attestation is for another ply, window or position");
      if (!verifyAttestationSig(this.attestKey!, this.deps.configRoot, a)) throw new Error("the attestation signature does not verify");
      if (a.move !== ATTEST_DECLINE && !legal.includes(a.move)) throw new Error("the attested move is not legal");
      this.attestFailedAt = 0;
      if (wid !== null) this.noteAttestation(a);
      const uci = a.move === ATTEST_DECLINE ? await engineFallbackMove(this.engine, sim.state.moves, legal, LLM_FALLBACK_NODES) : a.move;
      return { uci, illegal: a.illegal };
    } catch (e) {
      this.attestFailedAt = this.deps.clock.now() || 1;
      this.deps.log(`[engine-room] move attestation failed at tick ${ply}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** Moves for input players (the headline game): the attested model move, else the LLM through the gateway, engine fallback. */
  private provider(record: ((color: "w" | "b", uci: string, illegal: number) => void) | null): MoveProvider {
    return async (color, sim) => {
      if (this.attestUsable()) {
        const got = await this.attestedMove(sim);
        if (got) {
          record?.(color, got.uci, got.illegal);
          return got;
        }
        // No attestation (the gateway is down or refused): the ply is the engine fallback and the window cannot be gateway-attested.
        this.attestGap = true;
        const uci = await engineFallbackMove(this.engine, sim.state.moves, sim.legalMoves(), LLM_FALLBACK_NODES);
        record?.(color, uci, 0);
        return { uci, illegal: 0 };
      }
      const player = sim.state.players[color === "w" ? 0 : 1];
      const got = await llmMove({ gateway: this.gateway, model: player.name, fen: sim.fen(), moves: sim.state.moves, legal: sim.legalMoves(), engine: this.engine, fallbackNodes: LLM_FALLBACK_NODES });
      record?.(color, got.uci, got.illegal);
      return { uci: got.uci, illegal: got.illegal };
    };
  }

  protected async stepLive(): Promise<void> {
    this.announceHeadline();
    await this.sim.step(this.engine, this.provider(null));
    this.afterTick(null);
  }

  protected liveStateHash(): Uint8Array {
    return this.sim.stateHash();
  }

  protected bindState(): BundleInitial {
    return { channel: "engine-room", state: this.sim.snapshot() };
  }

  protected bindHashOf(state: BundleInitial): Uint8Array {
    if (state.channel !== "engine-room") throw new Error("bind channel");
    return ChessSim.restore(state.state).stateHash();
  }

  private afterTick(cur: CurrentWindow | null): void {
    for (const e of this.sim.drainEvents()) {
      if (e.kind === "ply") this.deps.emit({ type: "ply", channel: "engine-room", ply: e.ply, fen: this.sim.fen() });
      else this.deps.emit({ type: "game", channel: "engine-room", ...e });
      const line = chessLine(e);
      if (line) {
        this.deps.emit({ type: "pbp", channel: "engine-room", tick: this.sim.state.tick, kind: e.kind, line });
        if (cur) ((cur.display.pbp ??= []) as string[]).push(line);
      }
    }
  }

  /** Announces the day's headline game once, when its hour starts. Pure announcement: who plays is decided inside the sim at the game boundary. */
  private announceHeadline(): void {
    if (!this.schedule) return;
    const now = new Date(this.deps.clock.now());
    const day = now.toISOString().slice(0, 10);
    if (this.headlineDay === day) return;
    const [h, m] = this.schedule.utc.split(":").map(Number);
    const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h ?? 0, m ?? 0);
    if (now.getTime() >= start && now.getTime() < start + this.schedule.durationMs) {
      this.headlineDay = day;
      this.deps.emit({ type: "pbp", channel: "engine-room", tick: this.sim.state.tick, kind: "headline", line: `Headline game next: ${this.schedule.models[0]} against ${this.schedule.models[1]}.` });
    }
  }

  protected drawQuestion(windowId: number): BundleQuestion {
    const q = ENGINE_QUESTIONS[pickQuestionIndex(ENGINE_QUESTIONS.length, windowId, this.prevEntropy)]!;
    return { channel: "engine-room", id: q.id, text: q.text, pred: q.pred };
  }

  /** Headline-game calls on a Play-mode stream (no real value at stake), when not switched off. */
  private headlineCallsAllowed(): boolean {
    return this.headlineWindows && this.deps.chain.modeFor?.(this.name) === "play";
  }

  /** An LLM game is on, or the headline hour starts close enough that a window could contain its first move. */
  private headlineInvolved(): boolean {
    const inputs = (ps: PlayerCfg[] | null | undefined) => !!ps && ps.some((p) => p.kind === "input");
    if (inputs(this.sim.state.players) || inputs(this.sim.state.next)) return true;
    if (!this.schedule) return false;
    const now = this.deps.clock.now();
    return headlineOverlaps(this.schedule, now, now + (this.deps.openTimeoutMs ?? 30_000) + 8_000 + WATCH_MS + OPEN_MS);
  }

  /**
   * An LLM headline game's moves are picked by the operator's gateway after the window has started. With the gateway's signed single-shot
   * attestations (P4-01) a window on it is verifiable and may take calls in any mode; without them (no key pinned, or the gateway is down on a
   * Real-mode stream) it may not: Play mode only, labelled operator-trusted. The game itself always airs live.
   */
  private headlineAllowed(): boolean {
    return this.attestUsable() || this.headlineCallsAllowed();
  }

  protected canOpen(): boolean {
    if (!this.headlineInvolved()) return true;
    if (this.attestUsable()) return !this.attestRequired() || this.attestHealthy();
    return this.headlineCallsAllowed();
  }

  /** "gateway-attested" now means independently checkable (re-derivable or independent key); a Play stream's signed moves are still operator-trusted. */
  protected trustLabel(): Trust {
    if (!this.headlineInvolved()) return "deterministic";
    return this.attestOn() && !this.attestGap && this.realIndependent() ? "gateway-attested" : "operator-trusted";
  }

  /** RT-C-5: never play a window on a headline game that cannot be verified (any mode), however it got queued. */
  protected windowForbidden(): string | null {
    if (this.headlineInvolved() && !this.headlineAllowed()) return "an LLM headline game is on or queued on a Real-mode stream without gateway attestation";
    if (this.attestUsable() && this.attestRequired() && this.attestGap) return "an LLM headline move was not attested by the gateway on a Real-mode stream";
    return null;
  }

  protected statusExtra(): Record<string, unknown> {
    return { headline: { schedule: this.schedule, attested: this.attestOn(), realStreams: this.realStreams, independent: this.realIndependent(), attestKey: this.attestKey, gatewayHealthy: this.attestHealthy(), llmGameOn: this.sim.state.players.some((p) => p.kind === "input") } };
  }

  protected makeRun(cur: CurrentWindow, entropy: Uint8Array, inputs: WindowInput[]): { run: WindowRun; initial: BundleInitial } {
    const q = cur.question;
    if (q.channel !== "engine-room") throw new Error("question channel");
    const state = this.sim.snapshot();
    let run: EngineWindow;
    const record = (color: "w" | "b", uci: string, illegal: number) => {
      const offset = run.sim.state.tick - run.startTick;
      const s = cur.recorder.addInput({ offset, actor: color === "w" ? 0 : 1, payload: `move:${uci}${illegal > 0 ? ` ill:${illegal}` : ""}` });
      this.deps.emit({ type: "input", channel: "engine-room", windowId: cur.windowId, ...s });
    };
    run = new EngineWindow(state, this.engine, entropy, inputs, q.pred, this.provider(record), this.pairingFn());
    this.sim = run.sim;
    return { run, initial: { channel: "engine-room", state } };
  }

  protected afterStep(cur: CurrentWindow): void {
    this.afterTick(cur);
  }

  protected adoptRun(): { reveal?: { answer: string; salt: string } } {
    return {};
  }

  saveSim(): EngineSave {
    return { state: this.sim.snapshot(), headlineDay: this.headlineDay };
  }

  loadSim(s: EngineSave): void {
    this.sim = ChessSim.restore(s.state);
    this.sim.setPairing(this.pairingFn());
    this.headlineDay = s.headlineDay;
  }

  protected simInfo(): ReplayBundle["sim"] {
    return { version: SIM_VERSION, engine: ENGINE_VERSION };
  }
}

/* ================= Higher or Lower Live ================= */

export interface HiloSave {
  state: HiloState;
  packId: string;
  packNo: number;
  packSeed?: PackSeed | null;
  /** The last question played to a verdict (a house market's rule reads it). */
  lastPlayed?: { windowId: number; question: number; outcome: "YES" | "NO" } | null;
}

/**
 * P4-03: packs are no longer authored by the operator. A pack is derived from the committed public dataset (its Merkle root is the config
 * part `hilo.dataset`) and a drand beacon: the lock round of this channel's latest window, which is fixed on chain and cannot be ground (the
 * first pack after a fresh start uses an already published round). Pairings, order and salts all derive from that signature, so neither the
 * operator nor anyone close to it knows or picks the questions before that round exists. The pack root is still committed on chain, and
 * verify() re-derives the pack from the dataset and the beacon in the bundle.
 */
export class HiloChannel extends HouseChannel<HiloSave> {
  state: HiloState = { v: 1, tick: 0, packRoot: "00".repeat(32), cursor: 0 };
  pack: Pack | null = null;
  secrets: PackSecrets | null = null;
  packSeed: PackSeed | null = null;
  packNo = 0;
  packSize: number;
  /** The last question played to a verdict, kept across restarts (HiloSave). */
  lastPlayed: { windowId: number; question: number; outcome: "YES" | "NO" } | null = null;

  constructor(deps: ChannelDeps, opts: { packSize?: number } = {}) {
    super("hilo", deps);
    this.packSize = opts.packSize ?? 60;
  }

  /** Derive from the dataset and a beacon, store and commit a fresh pack. */
  async newPack(): Promise<void> {
    this.packNo += 1;
    let beacon = this.lastBeacon;
    if (!beacon) {
      // Nothing locked yet on this channel: an already published round, a few seconds old, fetched and BLS-verified.
      const chain = this.deps.beacon.chain;
      const round = Math.max(1, roundAt(chain, this.deps.clock.now() - 6_000));
      beacon = { round, sig: await this.deps.beacon.get(round) };
    }
    // The pack id is derived from the seed round, never free text (P4-03): the round is the only free variable and it is a chain-fixed lock round.
    const packId = hiloPackId(beacon.round);
    // `call`: the on-chain call whose lock round this is (absent for the fresh-start round above), so a verifier pins the seed to it however many calls came between
    const seedCall = (beacon as { call?: string }).call;
    const seed: PackSeed = { round: beacon.round, signature: beacon.sig, packId, count: this.packSize, ...(seedCall ? { call: seedCall } : {}) };
    const { pack, secrets } = derivePack(SAMPLE_FACT_SETS, seed, `Higher or Lower Live #${this.packNo}`);
    this.deps.store.writeJson(`private/packs/${packId}.json`, { pack, secrets, seed });
    this.deps.store.writeJson(`packs/${packId}.json`, { ...pack, seed, datasetRoot: datasetRootHex(SAMPLE_FACT_SETS) });
    this.pack = pack;
    this.secrets = secrets;
    this.packSeed = seed;
    this.state = { ...this.state, packRoot: pack.root, cursor: 0 };
    this.deps.emit({ type: "pack", channel: "hilo", packId, root: pack.root, count: pack.entries.length, title: pack.title, seed: { round: seed.round }, datasetRoot: datasetRootHex(SAMPLE_FACT_SETS) });
    await this.deps.chain.commitPack({ packId, root: pack.root, count: pack.entries.length });
  }

  private loadPack(packId: string): void {
    const p = this.deps.store.readJson<{ pack: Pack; secrets: PackSecrets; seed?: PackSeed }>(`private/packs/${packId}.json`);
    if (!p) throw new Error(`pack ${packId} missing from the private store`);
    this.pack = p.pack;
    this.secrets = p.secrets;
    this.packSeed = p.seed ?? null;
  }

  simTick(): number {
    return this.state.tick;
  }

  protected async stepLive(): Promise<void> {
    this.state.tick += 1;
  }

  protected liveStateHash(): Uint8Array {
    return hiloStateHash(this.state);
  }

  protected bindState(): BundleInitial {
    return { channel: "hilo", state: structuredClone(this.state) };
  }

  protected bindHashOf(state: BundleInitial): Uint8Array {
    if (state.channel !== "hilo") throw new Error("bind channel");
    return hiloStateHash(state.state);
  }

  protected drawQuestion(): BundleQuestion {
    if (!this.pack || this.state.cursor >= this.pack.entries.length) throw new Error("pack exhausted (call ensurePack between windows)");
    const i = this.state.cursor;
    const entry = this.pack.entries[i]!;
    return { channel: "hilo", id: i, text: entry.question.text, entry, proof: packProof(this.pack, i), packRoot: this.pack.root, ...(this.packSeed ? { seed: this.packSeed } : {}) };
  }

  protected onOpen(cur: CurrentWindow): void {
    if (cur.question.channel === "hilo") this.deps.emit({ type: "hilo", channel: "hilo", windowId: cur.windowId, question: cur.question.entry.question, commitment: cur.question.entry.commitment, packRoot: cur.question.packRoot });
  }

  protected makeRun(cur: CurrentWindow): { run: WindowRun; initial: BundleInitial } {
    const q = cur.question;
    if (q.channel !== "hilo") throw new Error("question channel");
    const state = structuredClone(this.state);
    const run = new HiloWindow(state, q.entry.question, null);
    this.state = run.state; // live state is the window's state while it plays
    return { run, initial: { channel: "hilo", state } };
  }

  protected adoptRun(cur: CurrentWindow): { reveal?: { answer: string; salt: string } } {
    const run = cur.run as HiloWindow;
    const q = cur.question;
    if (q.channel !== "hilo") throw new Error("question channel");
    const reveal = this.secrets!.answers[q.id]!;
    run.reveal(reveal.answer);
    this.state = structuredClone(run.state);
    this.lastPlayed = { windowId: cur.windowId, question: q.id, outcome: hiloOutcome(q.entry.question, reveal.answer) };
    return { reveal: { answer: reveal.answer, salt: reveal.salt } };
  }

  protected afterVerdict(cur: CurrentWindow | null): void {
    // A voided question is skipped: its answer stays sealed and the next window plays the next one.
    if (!cur && this.pack) this.state.cursor = Math.min(this.state.cursor + 1, this.pack.entries.length);
  }

  /** Make sure the next window has a question (a new pack when the current one is used up). */
  async ensurePack(): Promise<void> {
    if (!this.pack || this.state.cursor >= this.pack.entries.length) await this.newPack();
  }

  async advance(now: number, maxSteps?: number): Promise<void> {
    if (this.phase === "verdict" || this.phase === "idle") await this.ensurePack();
    return super.advance(now, maxSteps);
  }

  saveSim(): HiloSave {
    return { state: structuredClone(this.state), packId: this.pack?.packId ?? "", packNo: this.packNo, packSeed: this.packSeed, lastPlayed: this.lastPlayed };
  }

  /** What a house market's rule reads at the checkpoint after its end time. */
  marketObservation(): { packNo: number; cursor: number; lastPlayed: { windowId: number; question: number; outcome: "YES" | "NO" } | null; simTick: number } {
    return { packNo: this.packNo, cursor: this.state.cursor, lastPlayed: this.lastPlayed ? { ...this.lastPlayed } : null, simTick: this.state.tick };
  }

  loadSim(s: HiloSave): void {
    this.state = structuredClone(s.state);
    this.packNo = s.packNo;
    this.lastPlayed = s.lastPlayed ?? null;
    if (s.packId) this.loadPack(s.packId);
  }

  protected simInfo(): ReplayBundle["sim"] {
    return { version: SIM_VERSION };
  }
}
