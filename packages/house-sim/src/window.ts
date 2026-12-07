/**
 * One watch window per channel, driven tick by tick. The live runner and verify() use these same
 * classes, so a replay re-runs exactly the code that produced the live window.
 *
 * Order inside a window (all channels):
 *   begin(): initialStateHash = hash(state as restored); reseed with entropy; apply offset-0 inputs;
 *            checkpoint at offset 0.
 *   step():  advance one tick (applying that offset's inputs); checkpoint every CHECKPOINT_TICKS.
 *   After WATCH_TICKS steps the window is done; outcome() evaluates the question.
 */
import { hexToBytes } from "./bytes.ts";
import { BotballSim, statsDelta, type BotballSnapshot, type BotballStats } from "./botball/sim.ts";
import { isCardId } from "./botball/cards.ts";
import type { BotballRules } from "./botball/rules.ts";
import { ChessSim, chessStatsDelta, type ChessState, type ChessStats, type MoveProvider } from "./chess/sim.ts";
import type { UciClient } from "./chess/uci.ts";
import { hiloOutcome, type HiloQuestion } from "./hilo/pack.ts";
import { ByteWriter, sha256 } from "./bytes.ts";
import { evalBotball, evalEngine, type BotballPredicate, type EnginePredicate } from "./questions.ts";
import { CHECKPOINT_TICKS, WATCH_TICKS, type ChannelName } from "./timing.ts";
import type { Outcome } from "./feed.ts";

export interface WindowInput {
  offset: number;
  actor: number;
  payload: string;
}

export interface Checkpoint {
  tick: number;
  stateHash: Uint8Array;
}

export interface WindowRun {
  readonly channel: ChannelName;
  readonly startTick: number;
  initialStateHash: Uint8Array;
  checkpoints: Checkpoint[];
  begin(): Promise<Checkpoint>;
  step(): Promise<Checkpoint | null>;
  done(): boolean;
  outcome(): Outcome;
  /** Stats over the window for the verdict card. */
  summary(): Record<string, unknown>;
}

/* ---------------- Botball ---------------- */

export function parseCardInput(inp: WindowInput): { team: 0 | 1; card: string } {
  if (inp.offset !== 0) throw new Error("Botball inputs take effect at window start (offset 0)");
  if (inp.actor !== 0 && inp.actor !== 1) throw new Error("Botball input actor must be 0 (Red) or 1 (Blue)");
  const m = /^card:([a-z_]+)$/.exec(inp.payload);
  if (!m || !isCardId(m[1]!)) throw new Error(`bad Botball input payload ${inp.payload}`);
  return { team: inp.actor as 0 | 1, card: m[1]! };
}

export class BotballWindow implements WindowRun {
  readonly channel = "botball" as const;
  readonly startTick: number;
  sim: BotballSim;
  initialStateHash: Uint8Array;
  checkpoints: Checkpoint[] = [];
  private entropy: Uint8Array;
  private inputs: WindowInput[];
  private pred: BotballPredicate;
  private startStats: BotballStats;
  private n = 0;

  /**
   * Restores the sim from `snap` (the live runner passes its own snapshot too, so both paths match). `rules` are the
   * committed sim version's (botballRulesFor); left out, the live version's.
   */
  constructor(snap: BotballSnapshot, entropy: Uint8Array, inputs: WindowInput[], pred: BotballPredicate, rules?: Readonly<BotballRules>) {
    this.sim = BotballSim.restore(snap, rules);
    this.startTick = this.sim.game.tick;
    this.initialStateHash = this.sim.stateHash();
    this.entropy = entropy;
    this.inputs = inputs;
    this.pred = pred;
    this.startStats = structuredClone(this.sim.game.stats);
  }

  async begin(): Promise<Checkpoint> {
    this.sim.reseed(this.entropy);
    const seen = new Set<number>();
    for (const inp of this.inputs) {
      const { team, card } = parseCardInput(inp);
      if (seen.has(team)) throw new Error("one card per team per window");
      seen.add(team);
      this.sim.setCard(team, card as never);
    }
    return this.mark();
  }

  private mark(): Checkpoint {
    const c = { tick: this.sim.game.tick, stateHash: this.sim.stateHash() };
    this.checkpoints.push(c);
    return c;
  }

  async step(): Promise<Checkpoint | null> {
    if (this.done()) throw new Error("window already finished");
    this.sim.step();
    this.n += 1;
    return this.n % CHECKPOINT_TICKS.botball === 0 ? this.mark() : null;
  }

  done(): boolean {
    return this.n >= WATCH_TICKS.botball;
  }

  delta(): BotballStats {
    return statsDelta(this.sim.game.stats, this.startStats);
  }

  outcome(): Outcome {
    return evalBotball(this.pred, this.delta()) ? "YES" : "NO";
  }

  summary(): Record<string, unknown> {
    return { ...this.delta(), score: [...this.sim.game.score], cards: [...this.sim.game.cards] };
  }
}

/* ---------------- Engine Room ---------------- */

export function parseMoveInput(inp: WindowInput): { uci: string; illegal: number } {
  const m = /^move:([a-h][1-8][a-h][1-8][qrbn]?)(?: ill:(\d{1,3}))?$/.exec(inp.payload);
  if (!m) throw new Error(`bad Engine Room input payload ${inp.payload}`);
  return { uci: m[1]!, illegal: m[2] ? Number(m[2]) : 0 };
}

export class EngineWindow implements WindowRun {
  readonly channel = "engine-room" as const;
  readonly startTick: number;
  sim: ChessSim;
  initialStateHash: Uint8Array;
  checkpoints: Checkpoint[] = [];
  private engine: UciClient;
  private entropy: Uint8Array;
  private inputs: WindowInput[];
  private pred: EnginePredicate;
  private provider: MoveProvider;
  private startStats: ChessStats;
  private evalStart: number;
  private n = 0;

  /**
   * `liveProvider` is the runner's source of input-player moves (LLM via the AI gateway); it must
   * return the move it also records as a signed input at this offset. verify() leaves it out and
   * replays the recorded inputs.
   */
  constructor(state: ChessState, engine: UciClient, entropy: Uint8Array, inputs: WindowInput[], pred: EnginePredicate, liveProvider?: MoveProvider, pairing?: Parameters<ChessSim["setPairing"]>[0]) {
    this.sim = ChessSim.restore(state);
    if (pairing) this.sim.setPairing(pairing);
    this.startTick = this.sim.state.tick;
    if (this.startTick % 2 !== 0) throw new Error("Engine Room windows start on an even tick");
    this.initialStateHash = this.sim.stateHash();
    this.engine = engine;
    this.entropy = entropy;
    this.inputs = inputs;
    this.pred = pred;
    this.startStats = structuredClone(this.sim.state.stats);
    this.evalStart = this.sim.state.evalCp;
    this.provider =
      liveProvider ??
      (async (color) => {
        const offset = this.sim.state.tick - this.startTick;
        const actor = color === "w" ? 0 : 1;
        const inp = this.inputs.find((i) => i.offset === offset && i.actor === actor);
        return inp ? parseMoveInput(inp) : undefined;
      });
  }

  async begin(): Promise<Checkpoint> {
    this.sim.reseed(this.entropy);
    return this.mark();
  }

  private mark(): Checkpoint {
    const c = { tick: this.sim.state.tick, stateHash: this.sim.stateHash() };
    this.checkpoints.push(c);
    return c;
  }

  async step(): Promise<Checkpoint | null> {
    if (this.done()) throw new Error("window already finished");
    await this.sim.step(this.engine, this.provider);
    this.n += 1;
    return this.n % CHECKPOINT_TICKS["engine-room"] === 0 ? this.mark() : null;
  }

  done(): boolean {
    return this.n >= WATCH_TICKS["engine-room"];
  }

  outcome(): Outcome {
    return evalEngine(this.pred, { delta: chessStatsDelta(this.sim.state.stats, this.startStats), evalStart: this.evalStart, evalEnd: this.sim.state.evalCp }) ? "YES" : "NO";
  }

  summary(): Record<string, unknown> {
    return { ...chessStatsDelta(this.sim.state.stats, this.startStats), evalStart: this.evalStart, evalEnd: this.sim.state.evalCp, fen: this.sim.fen(), gameNo: this.sim.state.gameNo };
  }
}

/* ---------------- Higher or Lower Live ---------------- */

export interface HiloState {
  v: 1;
  tick: number;
  packRoot: string;
  /** Index of the next question in the pack. */
  cursor: number;
}

export function hiloStateHash(s: HiloState): Uint8Array {
  return sha256(new ByteWriter().ascii("hilo/v1").u64(s.tick).bytes(hexToBytes(s.packRoot), 32).u32(s.cursor).finish());
}

export class HiloWindow implements WindowRun {
  readonly channel = "hilo" as const;
  readonly startTick: number;
  state: HiloState;
  initialStateHash: Uint8Array;
  checkpoints: Checkpoint[] = [];
  private question: HiloQuestion;
  private answer: string | null;
  private n = 0;

  /** `answer` is null while live (revealed at verdict); verify() passes the revealed answer. */
  constructor(state: HiloState, question: HiloQuestion, answer: string | null) {
    this.state = structuredClone(state);
    this.startTick = state.tick;
    this.initialStateHash = hiloStateHash(this.state);
    this.question = question;
    this.answer = answer;
  }

  async begin(): Promise<Checkpoint> {
    // The window plays question `cursor`; the cursor moves on as the window opens.
    this.state.cursor = this.question.index + 1;
    return this.mark();
  }

  private mark(): Checkpoint {
    const c = { tick: this.state.tick, stateHash: hiloStateHash(this.state) };
    this.checkpoints.push(c);
    return c;
  }

  async step(): Promise<Checkpoint | null> {
    if (this.done()) throw new Error("window already finished");
    this.state.tick += 1;
    this.n += 1;
    return this.n % CHECKPOINT_TICKS.hilo === 0 ? this.mark() : null;
  }

  done(): boolean {
    return this.n >= WATCH_TICKS.hilo;
  }

  reveal(answer: string): void {
    this.answer = answer;
  }

  outcome(): Outcome {
    if (this.answer === null) throw new Error("answer not revealed yet");
    return hiloOutcome(this.question, this.answer);
  }

  summary(): Record<string, unknown> {
    return { question: this.question.index, answer: this.answer };
  }
}
