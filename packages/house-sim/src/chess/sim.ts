/**
 * Engine Room: chess around the clock. A ply lands every 2 s (every second tick of a 1 Hz loop).
 * Engine players search at fixed nodes with MultiPV 3 and pick among near-equal moves with the
 * window's entropy (bounded jitter, never a blunder by chance). Input players (the headline
 * Claude vs Gemini game) play moves that arrive as signed inputs. A single judge search at fixed
 * nodes scores every position, which settles eval questions on the server and in the browser.
 */
import { Chess } from "chess.js";
import { ByteWriter, sha256 } from "../bytes.ts";
import { Prng } from "../prng.ts";
import { MATE_CP, type UciClient } from "./uci.ts";

export type PlayerCfg =
  | { kind: "engine"; name: string; nodes: number }
  | { kind: "input"; name: string };

export interface ChessConfig {
  /** Nodes for the judge search that scores every position. */
  judgeNodes: number;
  multipv: number;
  /** Engine players choose uniformly among moves within this many centipawns of the best line. */
  jitterCp: number;
  /** A game longer than this is declared drawn. */
  maxPlies: number;
  /** Plies of rest between games. */
  restPlies: number;
}

export const DEFAULT_CHESS_CONFIG: ChessConfig = { judgeNodes: 20_000, multipv: 3, jitterCp: 25, maxPlies: 200, restPlies: 3 };

/** Off-hours pairing: two Stockfish settings. Colours swap every game. */
export const HOUSE_ENGINES: [PlayerCfg, PlayerCfg] = [
  { kind: "engine", name: "Stockfish Deep", nodes: 40_000 },
  { kind: "engine", name: "Stockfish Quick", nodes: 600 },
];

export interface ChessStats {
  plies: number;
  checks: number;
  captures: number;
  /** Non-pawn pieces captured by White and by Black. */
  pieceCaptures: [number, number];
  blunders: number;
  castles: number;
  promotions: number;
  gameEnds: number;
}

export interface ChessState {
  v: 1;
  tick: number;
  gameNo: number;
  moves: string[];
  /** [white, black] for the current game. */
  players: [PlayerCfg, PlayerCfg];
  /** Pairing queued for the next game (headline game); null = swap colours. */
  next: [PlayerCfg, PlayerCfg] | null;
  rest: number;
  result: "" | "1-0" | "0-1" | "1/2-1/2";
  /** Judge eval of the current position, centipawns from White's side (mates clamped). */
  evalCp: number;
  /** Illegal move attempts by each colour in this game (input players only). */
  illegal: [number, number];
  rng: [number, number, number, number];
  stats: ChessStats;
  config: ChessConfig;
}

export interface ChessPly {
  tick: number;
  gameNo: number;
  color: "w" | "b";
  player: string;
  uci: string;
  san: string;
  capture: string | null;
  check: boolean;
  mate: boolean;
  castle: boolean;
  promotion: boolean;
  evalBefore: number;
  evalAfter: number;
  blunder: boolean;
  fen: string;
  result: ChessState["result"];
}

export type ChessEvent = { kind: "ply"; ply: ChessPly } | { kind: "game_start"; tick: number; gameNo: number; white: string; black: string } | { kind: "game_end"; tick: number; gameNo: number; result: string; reason: string };

/** Supplies the move for an input player: UCI string plus illegal attempts made before it. */
export type MoveProvider = (color: "w" | "b", sim: ChessSim) => Promise<{ uci: string; illegal: number } | undefined>;

const CLAMP = 2_000;
const BLUNDER_CP = 150;

const emptyStats = (): ChessStats => ({ plies: 0, checks: 0, captures: 0, pieceCaptures: [0, 0], blunders: 0, castles: 0, promotions: 0, gameEnds: 0 });

export class ChessSim {
  state: ChessState;
  private rng: Prng;
  private board: Chess;
  events: ChessEvent[] = [];
  /** P4-11: decides who plays the next game from the wall time and the committed headline schedule (not part of the state hash). */
  private pairing: ((p: { tick: number; gameNo: number; prev: [PlayerCfg, PlayerCfg] }) => [PlayerCfg, PlayerCfg] | null) | null = null;

  private constructor(state: ChessState) {
    this.state = state;
    this.rng = new Prng(state.rng);
    this.board = new Chess();
    for (const m of state.moves) this.board.move(uciToObj(m));
  }

  static async create(judge: UciClient, opts: { config?: ChessConfig; players?: [PlayerCfg, PlayerCfg]; seed?: Uint8Array } = {}): Promise<ChessSim> {
    const config = opts.config ?? DEFAULT_CHESS_CONFIG;
    const state: ChessState = {
      v: 1,
      tick: 0,
      gameNo: 1,
      moves: [],
      players: opts.players ?? [HOUSE_ENGINES[0], HOUSE_ENGINES[1]],
      next: null,
      rest: 0,
      result: "",
      evalCp: 0,
      illegal: [0, 0],
      rng: Prng.fromSeed(opts.seed ?? new Uint8Array(32)).state(),
      stats: emptyStats(),
      config,
    };
    const sim = new ChessSim(state);
    sim.state.evalCp = await sim.judge(judge, []);
    return sim;
  }

  static restore(state: ChessState): ChessSim {
    if (state.v !== 1) throw new Error("unknown Engine Room state version");
    return new ChessSim(structuredClone(state));
  }

  snapshot(): ChessState {
    this.state.rng = this.rng.state();
    return structuredClone(this.state);
  }

  reseed(entropy: Uint8Array): void {
    this.rng = Prng.fromSeed(entropy);
    this.state.rng = this.rng.state();
  }

  setPairing(fn: ChessSim["pairing"]): void {
    this.pairing = fn;
  }

  /** Players for the next game (legacy / tests); the headline schedule goes through setPairing(). */
  setNextPlayers(players: [PlayerCfg, PlayerCfg] | null): void {
    this.state.next = players;
  }

  fen(): string {
    return this.board.fen();
  }

  turn(): "w" | "b" {
    return this.board.turn();
  }

  legalMoves(): string[] {
    return this.board.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ""));
  }

  isPlyTick(tick: number): boolean {
    return tick % 2 === 0;
  }

  /** Advance one 1 Hz tick; a ply happens on even ticks. */
  async step(engine: UciClient, provider?: MoveProvider): Promise<void> {
    this.state.tick += 1;
    if (!this.isPlyTick(this.state.tick)) return;
    const s = this.state;
    if (s.result !== "") {
      if (s.rest > 0) {
        s.rest -= 1;
        return;
      }
      await this.newGame(engine);
      return;
    }
    await this.ply(engine, provider);
  }

  private async newGame(engine: UciClient): Promise<void> {
    const s = this.state;
    const prev = s.players;
    s.gameNo += 1;
    s.players = s.next ?? this.pairing?.({ tick: s.tick, gameNo: s.gameNo, prev }) ?? [prev[1], prev[0]];
    s.next = null;
    s.moves = [];
    s.result = "";
    s.illegal = [0, 0];
    this.board = new Chess();
    s.evalCp = await this.judge(engine, []);
    this.events.push({ kind: "game_start", tick: s.tick, gameNo: s.gameNo, white: s.players[0].name, black: s.players[1].name });
  }

  private async ply(engine: UciClient, provider?: MoveProvider): Promise<void> {
    const s = this.state;
    const color = this.board.turn();
    const ci = color === "w" ? 0 : 1;
    const player = s.players[ci];
    let uci: string;
    if (player.kind === "engine") {
      const res = await engine.search({ moves: s.moves, nodes: player.nodes, multipv: s.config.multipv });
      const lines = res.lines.length ? res.lines : [{ multipv: 1, move: res.best, cp: 0, mate: null, depth: 0 }];
      const best = lines[0]!.cp;
      const near = lines.filter((l) => l.cp >= best - s.config.jitterCp && l.move);
      const pick = near.length > 1 ? near[this.rng.int(near.length)]! : lines[0]!;
      uci = pick.move;
    } else {
      if (!provider) throw new Error(`no move provider for input player ${player.name}`);
      const got = await provider(color, this);
      if (!got) throw new Error(`missing move input for ${player.name} at tick ${s.tick}`);
      uci = got.uci;
      s.illegal[ci] += got.illegal;
    }
    let mv;
    try {
      mv = this.board.move(uciToObj(uci));
    } catch {
      throw new Error(`illegal move ${uci} at tick ${s.tick}`);
    }
    s.moves.push(uci);
    const evalBefore = s.evalCp;
    const evalAfter = await this.judge(engine, s.moves);
    s.evalCp = evalAfter;
    const swing = color === "w" ? evalBefore - evalAfter : evalAfter - evalBefore;
    const blunder = swing >= BLUNDER_CP;
    const st = s.stats;
    st.plies += 1;
    const check = this.board.isCheck();
    if (check) st.checks += 1;
    if (mv.captured) {
      st.captures += 1;
      if (mv.captured !== "p") st.pieceCaptures[ci] += 1;
    }
    const castle = mv.isKingsideCastle() || mv.isQueensideCastle();
    if (castle) st.castles += 1;
    if (mv.promotion) st.promotions += 1;
    if (blunder) st.blunders += 1;

    let reason = "";
    if (this.board.isCheckmate()) {
      s.result = color === "w" ? "1-0" : "0-1";
      reason = "checkmate";
    } else if (this.board.isStalemate()) reason = "stalemate";
    else if (this.board.isThreefoldRepetition()) reason = "threefold repetition";
    else if (this.board.isInsufficientMaterial()) reason = "insufficient material";
    else if (this.board.isDrawByFiftyMoves()) reason = "fifty-move rule";
    else if (s.moves.length >= s.config.maxPlies) reason = "move limit";
    if (reason && s.result === "") s.result = "1/2-1/2";

    this.events.push({
      kind: "ply",
      ply: {
        tick: s.tick,
        gameNo: s.gameNo,
        color,
        player: player.name,
        uci,
        san: mv.san,
        capture: mv.captured ?? null,
        check,
        mate: reason === "checkmate",
        castle,
        promotion: !!mv.promotion,
        evalBefore,
        evalAfter,
        blunder,
        fen: this.board.fen(),
        result: s.result,
      },
    });
    if (reason) {
      st.gameEnds += 1;
      s.rest = s.config.restPlies;
      this.events.push({ kind: "game_end", tick: s.tick, gameNo: s.gameNo, result: s.result, reason });
    }
  }

  /** Judge eval from White's side, clamped so a found mate counts as a large but finite swing. */
  private async judge(engine: UciClient, moves: string[]): Promise<number> {
    const b = moves.length === this.state.moves.length ? this.board : replay(moves);
    if (b.isCheckmate()) return b.turn() === "w" ? -CLAMP : CLAMP;
    if (b.isDraw() || b.isStalemate()) return 0;
    const res = await engine.search({ moves, nodes: this.state.config.judgeNodes, multipv: 1 });
    const cp = res.lines[0]?.cp ?? 0;
    const stm = Math.max(-CLAMP, Math.min(CLAMP, Math.abs(cp) >= MATE_CP - 1000 ? Math.sign(cp) * CLAMP : cp));
    return b.turn() === "w" ? stm : -stm;
  }

  stateHash(): Uint8Array {
    const s = this.state;
    s.rng = this.rng.state();
    const w = new ByteWriter(1024).ascii("engine-room/v1").u64(s.tick).u32(s.gameNo).u16(s.moves.length);
    for (const m of s.moves) w.str16(m);
    const players = (ps: PlayerCfg[]) => {
      for (const p of ps) w.str16(p.kind).str16(p.name).u32(p.kind === "engine" ? p.nodes : 0);
    };
    players(s.players);
    w.u8(s.next ? 1 : 0);
    if (s.next) players(s.next);
    w.u16(s.rest).str16(s.result).i32(s.evalCp).u16(s.illegal[0]).u16(s.illegal[1]);
    for (const r of s.rng) w.u32(r);
    const st = s.stats;
    w.u32(st.plies).u32(st.checks).u32(st.captures).u32(st.pieceCaptures[0]).u32(st.pieceCaptures[1]).u32(st.blunders).u32(st.castles).u32(st.promotions).u32(st.gameEnds);
    const c = s.config;
    w.u32(c.judgeNodes).u8(c.multipv).u16(c.jitterCp).u16(c.maxPlies).u16(c.restPlies);
    return sha256(w.finish());
  }

  drainEvents(): ChessEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }
}

export function uciToObj(uci: string): { from: string; to: string; promotion?: string } {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) throw new Error(`bad UCI move ${uci}`);
  return uci.length === 5 ? { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4]! } : { from: uci.slice(0, 2), to: uci.slice(2, 4) };
}

function replay(moves: string[]): Chess {
  const b = new Chess();
  for (const m of moves) b.move(uciToObj(m));
  return b;
}

export function chessStatsDelta(end: ChessStats, start: ChessStats): ChessStats {
  return {
    plies: end.plies - start.plies,
    checks: end.checks - start.checks,
    captures: end.captures - start.captures,
    pieceCaptures: [end.pieceCaptures[0] - start.pieceCaptures[0], end.pieceCaptures[1] - start.pieceCaptures[1]],
    blunders: end.blunders - start.blunders,
    castles: end.castles - start.castles,
    promotions: end.promotions - start.promotions,
    gameEnds: end.gameEnds - start.gameEnds,
  };
}
