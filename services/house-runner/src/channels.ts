/** The three house channels on top of HouseChannel. */
import {
  BOTBALL_QUESTIONS,
  BotballSim,
  BotballWindow,
  botballLine,
  buildPack,
  ChessSim,
  chessLine,
  ENGINE_QUESTIONS,
  ENGINE_VERSION,
  EngineWindow,
  HiloWindow,
  hiloStateHash,
  HOUSE_ENGINES,
  packProof,
  PHYSICS_VERSION,
  pickQuestionIndex,
  randomBytes,
  SAMPLE_FACT_SETS,
  sha256,
  SIM_VERSION,
  utf8ToBytes,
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
import { HouseChannel, type ChannelDeps, type CurrentWindow } from "./channel.ts";

/* ================= Botball ================= */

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
    this.sim = BotballSim.create(opts.seed ?? randomBytes(32));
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
    const sim = BotballSim.restore(state.snapshot);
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
    const run = new BotballWindow(snapshot, entropy, inputs, q.pred);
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
      this.sim = BotballSim.create(this.prevEntropy ?? randomBytes(32));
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
    this.sim = BotballSim.restore(s.snapshot);
    this.windowsInMatch = s.windowsInMatch;
    this.matchNo = s.matchNo;
  }

  protected simInfo(): ReplayBundle["sim"] {
    return { version: SIM_VERSION, physics: PHYSICS_VERSION };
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
  /** Allow calls on LLM headline games (honoured on Play-mode streams only). */
  headlineWindows: boolean;
  private pendingPlayers: [PlayerCfg, PlayerCfg] | null = null;

  constructor(deps: ChannelDeps, opts: { engine: UciClient; gateway: AiGateway | null; headlineModels: [string, string]; headlineUtc: string; headlineWindows?: boolean }) {
    super("engine-room", deps);
    this.headlineWindows = opts.headlineWindows ?? true;
    this.engine = opts.engine;
    this.gateway = opts.gateway;
    this.headlineModels = opts.headlineModels;
    this.headlineUtc = opts.headlineUtc;
  }

  async init(seed?: Uint8Array, players: [PlayerCfg, PlayerCfg] = HOUSE_ENGINES): Promise<void> {
    this.sim = await ChessSim.create(this.engine, { players, seed: seed ?? randomBytes(32) });
  }

  simTick(): number {
    return this.sim.state.tick;
  }

  /** Moves for input players (the headline game): the LLM through the gateway, engine fallback. */
  private provider(record: ((color: "w" | "b", uci: string, illegal: number) => void) | null): MoveProvider {
    return async (color, sim) => {
      const player = sim.state.players[color === "w" ? 0 : 1];
      const got = await llmMove({ gateway: this.gateway, model: player.name, fen: sim.fen(), moves: sim.state.moves, legal: sim.legalMoves(), engine: this.engine, fallbackNodes: 2000 });
      record?.(color, got.uci, got.illegal);
      return { uci: got.uci, illegal: got.illegal };
    };
  }

  protected async stepLive(): Promise<void> {
    this.applyPendingPlayers();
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
      if (e.kind === "game_end" && this.sim.state.players.some((p) => p.kind === "input")) this.pendingPlayers = HOUSE_ENGINES;
      const line = chessLine(e);
      if (line) {
        this.deps.emit({ type: "pbp", channel: "engine-room", tick: this.sim.state.tick, kind: e.kind, line });
        if (cur) ((cur.display.pbp ??= []) as string[]).push(line);
      }
    }
  }

  /** A window is opening, open, awaiting its beacon or playing (cur alone misses the open_call in flight). */
  private windowActive(): boolean {
    return this.phase === "opening" || this.phase === "open" || this.phase === "beacon" || this.phase === "watch" || !!this.cur;
  }

  /** Pairing changes touch sim state, so they only happen between windows. */
  private applyPendingPlayers(): void {
    // On a Real-mode stream never queue an LLM pairing while a window is open or playing (it could start inside the window).
    // RT-C-5: the guard must cover the in-flight open_call too (cur is still null while phase is "opening").
    // R2: in every mode. setNextPlayers changes state.next, which is part of the state hash, so a change while a window is open
    // would make the bound world differ from the replayed one and an honest window would fail verification. Defer to after it.
    if (this.windowActive()) return;
    const now = new Date(this.deps.clock.now());
    const day = now.toISOString().slice(0, 10);
    if (this.gateway && this.headlineUtc && this.headlineDay !== day) {
      const [h, m] = this.headlineUtc.split(":").map(Number);
      const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h ?? 0, m ?? 0);
      if (now.getTime() >= start && now.getTime() < start + 3_600_000) {
        this.headlineDay = day;
        this.pendingPlayers = [
          { kind: "input", name: this.headlineModels[0] },
          { kind: "input", name: this.headlineModels[1] },
        ];
        this.deps.emit({ type: "pbp", channel: "engine-room", tick: this.sim.state.tick, kind: "headline", line: `Headline game next: ${this.headlineModels[0]} against ${this.headlineModels[1]}.` });
      }
    }
    if (this.pendingPlayers) {
      this.sim.setNextPlayers(this.pendingPlayers);
      this.pendingPlayers = null;
    }
  }

  protected drawQuestion(windowId: number): BundleQuestion {
    const q = ENGINE_QUESTIONS[pickQuestionIndex(ENGINE_QUESTIONS.length, windowId, this.prevEntropy)]!;
    return { channel: "engine-room", id: q.id, text: q.text, pred: q.pred };
  }

  /** Headline-game calls: only on a Play-mode stream (no real value at stake), and only when not switched off. */
  private headlineCallsAllowed(): boolean {
    return this.headlineWindows && this.deps.chain.modeFor?.(this.name) === "play";
  }

  private headlineInvolved(): boolean {
    const inputs = (ps: PlayerCfg[] | null | undefined) => !!ps && ps.some((p) => p.kind === "input");
    return inputs(this.sim.state.players) || inputs(this.sim.state.next) || inputs(this.pendingPlayers);
  }

  /**
   * An LLM headline game's moves are picked by the operator's gateway after the window has started, so no window on it can
   * be trustless (finding 8). Calls on it are allowed in Play mode only, labelled operator-trusted on the feed events and the
   * bundle display; a Real-mode stream (or one whose mode is unknown) opens none while a headline game is on or queued
   * (the game still airs live).
   */
  protected canOpen(): boolean {
    return !this.headlineInvolved() || this.headlineCallsAllowed();
  }

  protected operatorTrusted(): boolean {
    return this.headlineInvolved();
  }

  /** RT-C-5: never play a window on a headline game on a Real-mode (or unknown-mode) stream, however it got queued. */
  protected windowForbidden(): string | null {
    return this.headlineInvolved() && !this.headlineCallsAllowed() ? "an LLM headline game is on or queued on a Real-mode stream" : null;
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
    run = new EngineWindow(state, this.engine, entropy, inputs, q.pred, this.provider(record));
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
}

/**
 * Packs are built from the public fact sets, committed (Merkle root) before their first question,
 * and their answers and salts stay in the private store until each question's verdict.
 */
export class HiloChannel extends HouseChannel<HiloSave> {
  state: HiloState = { v: 1, tick: 0, packRoot: "00".repeat(32), cursor: 0 };
  pack: Pack | null = null;
  secrets: PackSecrets | null = null;
  packNo = 0;
  packSize: number;

  constructor(deps: ChannelDeps, opts: { packSize?: number } = {}) {
    super("hilo", deps);
    this.packSize = opts.packSize ?? 60;
  }

  /** Build, store privately and commit a fresh pack. */
  async newPack(): Promise<void> {
    this.packNo += 1;
    const packId = `hilo-${new Date(this.deps.clock.now()).toISOString().slice(0, 10)}-${this.packNo}-${Math.floor(this.deps.clock.now() / 1000)}`;
    const salts = Array.from({ length: this.packSize }, () => randomBytes(32));
    const { pack, secrets } = buildPack({ packId, title: `Higher or Lower Live #${this.packNo}`, sets: SAMPLE_FACT_SETS, count: this.packSize, seed: sha256(utf8ToBytes(packId), randomBytes(32)), salt: (i) => salts[i]! });
    this.deps.store.writeJson(`private/packs/${packId}.json`, { pack, secrets });
    this.deps.store.writeJson(`packs/${packId}.json`, pack);
    this.pack = pack;
    this.secrets = secrets;
    this.state = { ...this.state, packRoot: pack.root, cursor: 0 };
    this.deps.emit({ type: "pack", channel: "hilo", packId, root: pack.root, count: pack.entries.length, title: pack.title });
    await this.deps.chain.commitPack({ packId, root: pack.root, count: pack.entries.length });
  }

  private loadPack(packId: string): void {
    const p = this.deps.store.readJson<{ pack: Pack; secrets: PackSecrets }>(`private/packs/${packId}.json`);
    if (!p) throw new Error(`pack ${packId} missing from the private store`);
    this.pack = p.pack;
    this.secrets = p.secrets;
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
    return { channel: "hilo", id: i, text: entry.question.text, entry, proof: packProof(this.pack, i), packRoot: this.pack.root };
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
    return { state: structuredClone(this.state), packId: this.pack?.packId ?? "", packNo: this.packNo };
  }

  loadSim(s: HiloSave): void {
    this.state = structuredClone(s.state);
    this.packNo = s.packNo;
    if (s.packId) this.loadPack(s.packId);
  }

  protected simInfo(): ReplayBundle["sim"] {
    return { version: SIM_VERSION };
  }
}
