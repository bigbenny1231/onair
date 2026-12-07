import { BotballSim, initPhysics, type BotballSnapshot } from "../src/botball/sim.ts";
import { botballRulesFor, RULES_0_1_1 } from "../src/botball/rules.ts";
import { bytesToHex, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { BundleInitial, BundleQuestion, ReplayBundle } from "../src/bundle.ts";
import { ChessSim } from "../src/chess/sim.ts";
import { UciClient } from "../src/chess/uci.ts";
import { ENGINE_VERSION, PHYSICS_VERSION, SIM_VERSION, timingPartValue } from "../src/config.ts";
import { LocalTestBeacon } from "../src/drand-local.ts";
import { lockRound, roundTimeMs } from "../src/drand.ts";
import { bindSecret, signerFromSeed, windowEntropy } from "../src/feed.ts";
import { HEADLINE_MODEL_IDS_PART, HEADLINE_MODEL_PART, headlineModelId, headlineModelPartValue } from "../src/headline-model.ts";
import { ATTEST_DECLINE, ATTEST_KEY_PART, attestationMsg, attestDecisionKey, attestRecordHash, engineFallbackMove, historyHashOf, positionHashOf, type SignedAttestation } from "../src/attest.ts";
import { hexToBytes } from "../src/bytes.ts";
import { packProof, type Pack, type PackSecrets } from "../src/hilo/pack.ts";
import { SAMPLE_FACT_SETS } from "../src/hilo/facts.ts";
import { CHECKPOINT_MS, clockPartKey, clockPartValue, OPEN_MS, START_GRACE_MS, TICK_HZ, VERDICT_MS, WATCH_MS, type ChannelName, type HouseClock } from "../src/timing.ts";
import { datasetRootHex, derivePack, HILO_DATASET_PART, type PackSeed } from "../src/hilo/dataset.ts";
import { tableHash } from "../src/questions.ts";
import { houseConfigRoot, type ConfigPart } from "../src/config.ts";
import { BOTBALL_QUESTIONS, ENGINE_QUESTIONS } from "../src/questions.ts";
import { CheckpointChain, WindowRecorder } from "../src/recorder.ts";
import { BotballWindow, EngineWindow, HiloWindow, hiloStateHash, type WindowInput, type WindowRun } from "../src/window.ts";
import { nodeStockfishTransport } from "../node/index.ts";

export const seed = (s: string) => sha256(utf8ToBytes(s));
export const signer = signerFromSeed(seed("house-sim test feed key"));
export const beacon = new LocalTestBeacon("house-sim-tests");
export const LOCK_AT = 1_764_000_000_000;

/** A house clock whose rule fixes the start tick at `startTick` for LOCK_AT's drand round (baseTick 0). */
export function clockFor(channel: ChannelName, startTick: number): HouseClock {
  const roundAt = roundTimeMs(beacon.chain, lockRound(beacon.chain, LOCK_AT));
  return { epochMs: roundAt + START_GRACE_MS - Math.floor((startTick * 1000) / TICK_HZ[channel]), baseTick: 0 };
}

export function partsFor(channel: ChannelName, clock: HouseClock, extra: ConfigPart[] = [], openTimeoutMs = 22_000): ConfigPart[] {
  const perChannel: ConfigPart[] =
    channel === "botball"
      ? [{ key: "sim.physics", value: PHYSICS_VERSION }, { key: "questions.botball", value: bytesToHex(tableHash(BOTBALL_QUESTIONS)) }]
      : channel === "engine-room"
        ? [{ key: "sim.engine", value: ENGINE_VERSION }, { key: "questions.engine-room", value: bytesToHex(tableHash(ENGINE_QUESTIONS)) }]
        : [{ key: HILO_DATASET_PART, value: datasetRootHex(SAMPLE_FACT_SETS) }];
  const base: ConfigPart[] = [
    { key: "sim.version", value: SIM_VERSION },
    { key: "timing", value: timingPartValue({ OPEN_MS, WATCH_MS, VERDICT_MS, CHECKPOINT_MS, openTimeoutMs }) },
    ...perChannel,
    { key: clockPartKey(channel), value: clockPartValue(channel, clock) },
  ];
  // An extra part with a base key replaces it (an older committed `sim.version`, for one).
  const over = new Set(extra.map((p) => p.key));
  return [...base.filter((p) => !over.has(p.key)), ...extra];
}
export const rootFor = (channel: ChannelName, clock: HouseClock, extra: ConfigPart[] = [], openTimeoutMs = 22_000) => houseConfigRoot(partsFor(channel, clock, extra, openTimeoutMs));

/** RT-C-1: the window secret is derived from the live world at `tick` (before lock), as the runner does it. */
export function makeBind(channel: ChannelName, windowId: number, clock: HouseClock, tick: number, state: BundleInitial, stateHash: Uint8Array, nonceSeed = "nonce", extra: ConfigPart[] = [], openTimeoutMs = 22_000): { secret: Uint8Array; bind: NonNullable<ReplayBundle["bind"]> } {
  const nonce = seed(`${nonceSeed} ${windowId}`);
  const secret = bindSecret({ channel, windowId, configRoot: houseConfigRoot(partsFor(channel, clock, extra, openTimeoutMs)), bindTick: tick, bindStateHash: stateHash, nonce });
  // P4-02: the signed live checkpoint taken at the bind tick (the public anchor of the bound world).
  const c = new CheckpointChain(channel, signer).sign(windowId, { tick, stateHash });
  return { secret, bind: { nonce: bytesToHex(nonce), tick, state, checkpoint: { windowId, tick: c.tick, stateHash: c.stateHash, prevDigest: c.prevDigest, sig: c.sig } } };
}

export async function record(run: WindowRun, initial: BundleInitial, question: BundleQuestion, windowId: number, secret: Uint8Array, inputs: WindowInput[], reveal?: { answer: string; salt: string }, clockOverride?: HouseClock, bind?: ReplayBundle["bind"], extra: ConfigPart[] = [], openTimeoutMs = 22_000, attestations: () => NonNullable<ReplayBundle["attestations"]> = () => []): Promise<ReplayBundle> {
  const clock = clockOverride ?? clockFor(run.channel, run.startTick);
  const parts = partsFor(run.channel, clock, extra, openTimeoutMs);
  const configRoot = houseConfigRoot(parts);
  const rec = new WindowRecorder({ channel: run.channel, windowId, signer, configRoot, configParts: parts, drandChain: beacon.chain, sim: { version: parts.find((p) => p.key === "sim.version")!.value, physics: PHYSICS_VERSION, engine: ENGINE_VERSION } });
  rec.sealOpen({ openAtMs: LOCK_AT - 12_000, lockAtMs: LOCK_AT, openTick: bind ? bind.tick : 0, question, secret });
  if (bind) rec.setBind(bind);
  const round = lockRound(beacon.chain, LOCK_AT);
  rec.setBeacon(round, beacon.sign(round));
  const chain = new CheckpointChain(run.channel, signer);
  // A live checkpoint signed before the round's time, then the anchor at the start tick carrying the snapshot's hash.
  const pre = chain.sign(windowId, { tick: Math.max(0, run.startTick - Math.ceil((START_GRACE_MS * TICK_HZ[run.channel]) / 1000) - 2), stateHash: seed("live before the beacon") });
  const anchor = chain.sign(windowId, { tick: run.startTick, stateHash: run.initialStateHash });
  const live = (c: typeof pre) => ({ windowId, tick: c.tick, stateHash: c.stateHash, prevDigest: c.prevDigest, sig: c.sig });
  rec.start(run, initial, live(anchor), [live(pre)]);
  rec.addCheckpoint(chain.sign(windowId, await run.begin()));
  while (!run.done()) {
    const c = await run.step();
    if (c) rec.addCheckpoint(chain.sign(windowId, c));
  }
  // Inputs are signed as they happen live; here, sign them all once the run is done.
  for (const i of inputs) rec.addInput(i);
  for (const a of attestations()) rec.addAttestation(a);
  if (run instanceof HiloWindow && reveal) run.reveal(reveal.answer);
  const last = run.checkpoints[run.checkpoints.length - 1]!;
  return rec.finish({ outcome: run.outcome(), finalStateHash: last.stateHash, ...(reveal ? { reveal } : {}) }).bundle;
}

export const entropyFor = (secret: Uint8Array) => {
  const round = lockRound(beacon.chain, LOCK_AT);
  return windowEntropy(hexToBytes(beacon.sign(round)), secret);
};

/**
 * `simVersion` commits an older (or unknown) sim version and plays the window under its Botball rules (the live
 * rules for a version the build does not know). `from` starts from that snapshot instead of a fresh match; the
 * window then starts `warmTicks` (default 480) after it.
 */
export async function botballBundle(opts: { worldSeed?: string; windowId?: number; warmTicks?: number; cards?: [string, string]; questionIndex?: number; clock?: HouseClock; simVersion?: string; from?: BotballSnapshot } = {}): Promise<ReplayBundle> {
  await initPhysics();
  const windowId = opts.windowId ?? 7;
  const rules = botballRulesFor(opts.simVersion ?? SIM_VERSION) ?? RULES_0_1_1;
  const extra: ConfigPart[] = opts.simVersion ? [{ key: "sim.version", value: opts.simVersion }] : [];
  const sim = opts.from ? BotballSim.restore(opts.from, rules) : BotballSim.create(seed(opts.worldSeed ?? "botball warm"), rules);
  const t0 = sim.game.tick;
  const warm = opts.from ? t0 + (opts.warmTicks ?? 480) : (opts.warmTicks ?? 600);
  const bindAt = Math.max(t0, warm - 480); // before the lock tick (<= 120 for the default clock)
  for (let t = t0; t < bindAt; t++) sim.step();
  const bindSnap = sim.snapshot();
  const bindHash = sim.stateHash();
  for (let t = bindAt; t < warm; t++) sim.step();
  const snap = sim.snapshot();
  sim.free();
  const q = BOTBALL_QUESTIONS[opts.questionIndex ?? 0]!;
  const { secret, bind } = makeBind("botball", windowId, opts.clock ?? clockFor("botball", warm), bindAt, { channel: "botball", snapshot: bindSnap }, bindHash, "nonce", extra);
  const cards = opts.cards ?? ["press", "counter"];
  const inputs: WindowInput[] = [
    { offset: 0, actor: 0, payload: `card:${cards[0]}` },
    { offset: 0, actor: 1, payload: `card:${cards[1]}` },
  ];
  const run = new BotballWindow(snap, entropyFor(secret), inputs, q.pred, rules);
  return record(run, { channel: "botball", snapshot: snap }, { channel: "botball", id: q.id, text: q.text, pred: q.pred }, windowId, secret, inputs, undefined, opts.clock, bind, extra);
}

let sharedEngine: UciClient | null = null;
export function engine(): UciClient {
  sharedEngine ??= new UciClient(nodeStockfishTransport());
  return sharedEngine;
}
export function closeEngine(): void {
  sharedEngine?.terminate();
  sharedEngine = null;
}

export async function engineBundle(opts: { windowId?: number; warmTicks?: number; questionIndex?: number; inputPlayers?: boolean } = {}): Promise<ReplayBundle> {
  const windowId = opts.windowId ?? 11;
  const e = engine();
  const players = opts.inputPlayers
    ? ([{ kind: "input", name: "Claude Haiku 5.5" }, { kind: "input", name: "Gemini Flash-Lite" }] as const)
    : undefined;
  const sim = await ChessSim.create(e, { seed: seed("engine warm"), ...(players ? { players: [players[0], players[1]] } : {}) });
  const bindState = sim.snapshot(); // tick 0, before any warm-up
  const bindHash = sim.stateHash();
  // Warm up with engine moves for engine players; for input players, feed the engine's best move as the input.
  const warmProvider = async () => ({ uci: (await e.search({ moves: sim.state.moves, nodes: 1000 })).best, illegal: 0 });
  for (let t = 0; t < (opts.warmTicks ?? 8); t++) await sim.step(e, warmProvider);
  const state = sim.snapshot();
  const q = ENGINE_QUESTIONS[opts.questionIndex ?? 0]!;
  const { secret, bind } = makeBind("engine-room", windowId, clockFor("engine-room", state.tick), 0, { channel: "engine-room", state: bindState }, bindHash);
  const inputs: WindowInput[] = [];
  let run: EngineWindow;
  if (opts.inputPlayers) {
    // Live provider: what the runner does with the AI gateway, recording each move as an input.
    run = new EngineWindow(state, e, entropyFor(secret), inputs, q.pred, async (color, s) => {
      const best = (await e.search({ moves: s.state.moves, nodes: 1500 })).best;
      inputs.push({ offset: s.state.tick - state.tick, actor: color === "w" ? 0 : 1, payload: `move:${best} ill:1` });
      return { uci: best, illegal: 1 };
    });
  } else {
    run = new EngineWindow(state, e, entropyFor(secret), inputs, q.pred);
  }
  return record(run, { channel: "engine-room", state }, { channel: "engine-room", id: q.id, text: q.text, pred: q.pred }, windowId, secret, inputs, undefined, undefined, bind);
}

export const PACK_SEED_ROUND = lockRound(beacon.chain, LOCK_AT) - 30;
export function testPackSeed(): PackSeed {
  return { round: PACK_SEED_ROUND, signature: beacon.sign(PACK_SEED_ROUND), packId: `hilo-${PACK_SEED_ROUND}`, count: 40 };
}

/** P4-03: a pack derived from the committed dataset and a drand beacon (no operator authorship). */
export function testPack(): { pack: Pack; secrets: PackSecrets; seed: PackSeed } {
  const sd = testPackSeed();
  return { ...derivePack(SAMPLE_FACT_SETS, sd, "Test pack"), seed: sd };
}

export async function hiloBundle(index = 3, windowId = 21, o: { gap?: number; openTimeoutMs?: number } = {}): Promise<ReplayBundle> {
  const { pack, secrets, seed: packSeed } = testPack();
  const entry = pack.entries[index]!;
  const state = { v: 1 as const, tick: 500, packRoot: pack.root, cursor: index };
  const run = new HiloWindow(state, entry.question, null);
  const bindTick = state.tick - (o.gap ?? 10);
  const bindState = { ...state, tick: bindTick };
  const { secret, bind } = makeBind("hilo", windowId, clockFor("hilo", state.tick), bindTick, { channel: "hilo", state: bindState }, hiloStateHash(bindState), "nonce", [], o.openTimeoutMs ?? 22_000);
  return record(
    run,
    { channel: "hilo", state },
    { channel: "hilo", id: index, text: entry.question.text, entry, proof: packProof(pack, index), packRoot: pack.root, seed: packSeed },
    windowId,
    secret,
    [],
    secrets.answers[index]!,
    undefined,
    bind,
    [],
    o.openTimeoutMs ?? 22_000,
  );
}

export const gatewaySigner = signerFromSeed(seed("gateway attest key"));
export const attestParts = (): ConfigPart[] => [{ key: ATTEST_KEY_PART, value: bytesToHex(gatewaySigner.publicKey) }, { key: HEADLINE_MODEL_IDS_PART, value: "claude-haiku-5-5" }];
export const ATTEST_KEY_HEX = bytesToHex(gatewaySigner.publicKey);

/**
 * P4-01: an Engine Room window with an LLM headline game (input players) whose every move (bind to end) is attested by the gateway key.
 * `tamper` lets a test change the attestation list before the bundle is assembled.
 */
export const LOCAL_MODEL = { model: "gemma4:e2b", manifest: "ab".repeat(32) };
/** fen -> attested move of the last engineAttestedBundle, so a test can stand in for the verifier's own copy of the committed model. */
export const attestedMoves = new Map<string, string>();
/** The gateway decision-log head a test window commits at bind. */
export const ATTEST_HEAD = { seq: 41, h: "ab".repeat(32) };

/** What a tamper callback needs to play the part of an honest gateway signing a record the operator picked. */
export interface AttestTamperCtx {
  /** The gateway signs `a` (its log hash recomputed from the fields when `rehash`), exactly as the real gateway would. */
  sign: (a: Omit<SignedAttestation, "sig">, rehash?: boolean) => SignedAttestation;
}

export async function engineAttestedBundle(opts: { windowId?: number; warmTicks?: number; pinKey?: boolean; decline?: boolean; local?: boolean; modelId?: string; noModelIds?: boolean; tamper?: (a: SignedAttestation[], ctx: AttestTamperCtx) => SignedAttestation[]; seqs?: number[]; cached?: number } = {}): Promise<ReplayBundle> {
  const windowId = opts.windowId ?? 31;
  const warm = opts.warmTicks ?? 8;
  const e = engine();
  const modelId = opts.modelId ?? (opts.local ? headlineModelId(LOCAL_MODEL.model, LOCAL_MODEL.manifest) : "claude-haiku-5-5");
  const extra = opts.pinKey === false ? [] : opts.local ? [{ key: ATTEST_KEY_PART, value: ATTEST_KEY_HEX }, { key: HEADLINE_MODEL_IDS_PART, value: modelId }, { key: HEADLINE_MODEL_PART, value: headlineModelPartValue(LOCAL_MODEL.model, LOCAL_MODEL.manifest) }] : opts.noModelIds ? attestParts().slice(0, 1) : attestParts();
  attestedMoves.clear();
  const clock = clockFor("engine-room", warm);
  const configRoot = houseConfigRoot(partsFor("engine-room", clock, extra));
  const atts: SignedAttestation[] = [];
  let logSeq = ATTEST_HEAD.seq, logH = ATTEST_HEAD.h;
  const mode = opts.local ? ("local" as const) : ("cloud" as const);
  const signAtt = (a: Omit<SignedAttestation, "sig">, rehash = false): SignedAttestation => {
    const f = rehash ? { ...a, log: { ...a.log, h: attestRecordHash({ prev: a.log.prev, seq: a.log.seq, key: attestDecisionKey(a.mode, a.positionHash, a.historyHash), move: a.move, modelId: a.modelId, illegal: a.illegal, mode: a.mode }) } } : a;
    return { ...f, sig: bytesToHex(gatewaySigner.sign(attestationMsg(configRoot, f))) };
  };
  let nth = 0;
  const attest = (ply: number, fen: string, uci: string, moves: string[]): void => {
    const positionHash = bytesToHex(positionHashOf(fen));
    const historyHash = bytesToHex(historyHashOf(moves));
    attestedMoves.set(fen, uci);
    // the gateway's decision-log line that fixed it (a head of seq 41 was committed at bind): consecutive records, each hashed like the gateway's.
    // `cached` first plies are repeats answered from an earlier decision (a record at or below the head); `seqs` picks the numbers.
    const i = nth++;
    const isCached = i < (opts.cached ?? 0);
    const seq = isCached ? 7 + i : (opts.seqs?.[i] ?? logSeq + 1);
    const prev = isCached ? "cd".repeat(32) : logH;
    const key = attestDecisionKey(mode, positionHash, historyHash);
    const h = attestRecordHash({ prev, seq, key, move: uci, modelId, illegal: 1, mode });
    const log = { seq, prev, h };
    if (!isCached) {
      logSeq = seq;
      logH = h;
    }
    atts.push(signAtt({ windowId, ply, positionHash, historyHash, mode, log, illegal: 1, modelId, move: uci }));
  };
  const sim = await ChessSim.create(e, { seed: seed("engine attested warm"), players: [{ kind: "input", name: "Claude Haiku 5.5" }, { kind: "input", name: "Gemini Flash-Lite" }] });
  const bindState = sim.snapshot();
  const bindHash = sim.stateHash();
  let declined = false;
  const llm = async (_color: "w" | "b", s: ChessSim) => {
    if (opts.decline && !declined && s.state.tick > warm) {
      // The gateway had no legal model move: it attests a decline and the move is the deterministic engine fallback.
      declined = true;
      attest(s.state.tick, s.fen(), ATTEST_DECLINE, s.state.moves);
      return { uci: await engineFallbackMove(e, s.state.moves, s.legalMoves()), illegal: 1 };
    }
    const best = (await e.search({ moves: s.state.moves, nodes: 800 })).best;
    attest(s.state.tick, s.fen(), best, s.state.moves);
    return { uci: best, illegal: 1 };
  };
  for (let t = 0; t < warm; t++) await sim.step(e, llm);
  const state = sim.snapshot();
  const q = ENGINE_QUESTIONS[0]!;
  const { secret, bind } = makeBind("engine-room", windowId, clock, 0, { channel: "engine-room", state: bindState }, bindHash, "nonce", extra);
  if (opts.pinKey !== false) bind.attestHead = { ...ATTEST_HEAD };
  const inputs: WindowInput[] = [];
  const run = new EngineWindow(state, e, entropyFor(secret), inputs, q.pred, async (color, s) => {
    const got = await llm(color, s);
    inputs.push({ offset: s.state.tick - state.tick, actor: color === "w" ? 0 : 1, payload: `move:${got.uci} ill:1` });
    return got;
  });
  return record(run, { channel: "engine-room", state }, { channel: "engine-room", id: q.id, text: q.text, pred: q.pred }, windowId, secret, inputs, undefined, clock, bind, extra, 22_000, () => (opts.tamper ? opts.tamper(atts, { sign: signAtt }) : atts));
}

/** Reference run: Node and every browser must produce the same three hashes. */
export async function referenceBotballRun(): Promise<string[]> {
  await initPhysics();
  const sim = BotballSim.create(seed("reference"));
  const out: string[] = [];
  for (let w = 0; w < 3; w++) {
    sim.reseed(seed(`reference window ${w}`));
    sim.setCard(0, (["press", "overload_left", "long_ball"] as const)[w]!);
    sim.setCard(1, (["counter", "park_the_bus", "overload_right"] as const)[w]!);
    for (let t = 0; t < 1800; t++) sim.step();
    out.push(bytesToHex(sim.stateHash()));
  }
  sim.free();
  return out;
}

