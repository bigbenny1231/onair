import { BotballSim, initPhysics } from "../src/botball/sim.ts";
import { bytesToHex, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { BundleInitial, BundleQuestion, ReplayBundle } from "../src/bundle.ts";
import { ChessSim } from "../src/chess/sim.ts";
import { UciClient } from "../src/chess/uci.ts";
import { ENGINE_VERSION, PHYSICS_VERSION, SIM_VERSION } from "../src/config.ts";
import { LocalTestBeacon } from "../src/drand-local.ts";
import { lockRound, roundTimeMs } from "../src/drand.ts";
import { bindSecret, signerFromSeed, windowEntropy } from "../src/feed.ts";
import { hexToBytes } from "../src/bytes.ts";
import { buildPack, packProof, type Pack, type PackSecrets } from "../src/hilo/pack.ts";
import { SAMPLE_FACT_SETS } from "../src/hilo/facts.ts";
import { clockPartKey, clockPartValue, START_GRACE_MS, TICK_HZ, type ChannelName, type HouseClock } from "../src/timing.ts";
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

export function partsFor(channel: ChannelName, clock: HouseClock): ConfigPart[] {
  return [
    { key: "sim.version", value: SIM_VERSION },
    { key: clockPartKey(channel), value: clockPartValue(channel, clock) },
  ];
}
export const rootFor = (channel: ChannelName, clock: HouseClock) => houseConfigRoot(partsFor(channel, clock));

/** RT-C-1: the window secret is derived from the live world at `tick` (before lock), as the runner does it. */
export function makeBind(channel: ChannelName, windowId: number, clock: HouseClock, tick: number, state: BundleInitial, stateHash: Uint8Array, nonceSeed = "nonce"): { secret: Uint8Array; bind: NonNullable<ReplayBundle["bind"]> } {
  const nonce = seed(`${nonceSeed} ${windowId}`);
  const secret = bindSecret({ channel, windowId, configRoot: houseConfigRoot(partsFor(channel, clock)), bindTick: tick, bindStateHash: stateHash, nonce });
  return { secret, bind: { nonce: bytesToHex(nonce), tick, state } };
}

async function record(run: WindowRun, initial: BundleInitial, question: BundleQuestion, windowId: number, secret: Uint8Array, inputs: WindowInput[], reveal?: { answer: string; salt: string }, clockOverride?: HouseClock, bind?: ReplayBundle["bind"]): Promise<ReplayBundle> {
  const clock = clockOverride ?? clockFor(run.channel, run.startTick);
  const parts = partsFor(run.channel, clock);
  const configRoot = houseConfigRoot(parts);
  const rec = new WindowRecorder({ channel: run.channel, windowId, signer, configRoot, configParts: parts, drandChain: beacon.chain, sim: { version: SIM_VERSION, physics: PHYSICS_VERSION, engine: ENGINE_VERSION } });
  rec.sealOpen({ openAtMs: LOCK_AT - 12_000, lockAtMs: LOCK_AT, openTick: 0, question, secret });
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
  if (run instanceof HiloWindow && reveal) run.reveal(reveal.answer);
  const last = run.checkpoints[run.checkpoints.length - 1]!;
  return rec.finish({ outcome: run.outcome(), finalStateHash: last.stateHash, ...(reveal ? { reveal } : {}) }).bundle;
}

export const entropyFor = (secret: Uint8Array) => {
  const round = lockRound(beacon.chain, LOCK_AT);
  return windowEntropy(hexToBytes(beacon.sign(round)), secret);
};

export async function botballBundle(opts: { worldSeed?: string; windowId?: number; warmTicks?: number; cards?: [string, string]; questionIndex?: number; clock?: HouseClock } = {}): Promise<ReplayBundle> {
  await initPhysics();
  const windowId = opts.windowId ?? 7;
  const sim = BotballSim.create(seed(opts.worldSeed ?? "botball warm"));
  const warm = opts.warmTicks ?? 600;
  const bindAt = Math.max(0, warm - 480); // before the lock tick (<= 120 for the default clock)
  for (let t = 0; t < bindAt; t++) sim.step();
  const bindSnap = sim.snapshot();
  const bindHash = sim.stateHash();
  for (let t = bindAt; t < warm; t++) sim.step();
  const snap = sim.snapshot();
  sim.free();
  const q = BOTBALL_QUESTIONS[opts.questionIndex ?? 0]!;
  const { secret, bind } = makeBind("botball", windowId, opts.clock ?? clockFor("botball", warm), bindAt, { channel: "botball", snapshot: bindSnap }, bindHash);
  const cards = opts.cards ?? ["press", "counter"];
  const inputs: WindowInput[] = [
    { offset: 0, actor: 0, payload: `card:${cards[0]}` },
    { offset: 0, actor: 1, payload: `card:${cards[1]}` },
  ];
  const run = new BotballWindow(snap, entropyFor(secret), inputs, q.pred);
  return record(run, { channel: "botball", snapshot: snap }, { channel: "botball", id: q.id, text: q.text, pred: q.pred }, windowId, secret, inputs, undefined, opts.clock, bind);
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

export function testPack(): { pack: Pack; secrets: PackSecrets } {
  return buildPack({ packId: "test-pack-1", title: "Test pack", sets: SAMPLE_FACT_SETS, count: 40, seed: seed("pack"), salt: (i) => seed(`salt ${i}`) });
}

export async function hiloBundle(index = 3, windowId = 21): Promise<ReplayBundle> {
  const { pack, secrets } = testPack();
  const entry = pack.entries[index]!;
  const state = { v: 1 as const, tick: 500, packRoot: pack.root, cursor: index };
  const run = new HiloWindow(state, entry.question, null);
  const bindState = { ...state, tick: 490 };
  const { secret, bind } = makeBind("hilo", windowId, clockFor("hilo", state.tick), 490, { channel: "hilo", state: bindState }, hiloStateHash(bindState));
  return record(
    run,
    { channel: "hilo", state },
    { channel: "hilo", id: index, text: entry.question.text, entry, proof: packProof(pack, index), packRoot: pack.root },
    windowId,
    secret,
    [],
    secrets.answers[index]!,
    undefined,
    bind,
  );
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

