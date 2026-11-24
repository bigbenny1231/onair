import { BotballSim, initPhysics } from "../src/botball/sim.ts";
import { bytesToHex, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { BundleInitial, BundleQuestion, ReplayBundle } from "../src/bundle.ts";
import { ChessSim } from "../src/chess/sim.ts";
import { UciClient } from "../src/chess/uci.ts";
import { ENGINE_VERSION, PHYSICS_VERSION, SIM_VERSION } from "../src/config.ts";
import { LocalTestBeacon } from "../src/drand-local.ts";
import { lockRound, roundTimeMs } from "../src/drand.ts";
import { signerFromSeed, windowEntropy } from "../src/feed.ts";
import { hexToBytes } from "../src/bytes.ts";
import { buildPack, packProof, type Pack, type PackSecrets } from "../src/hilo/pack.ts";
import { SAMPLE_FACT_SETS } from "../src/hilo/facts.ts";
import { START_GRACE_MS, TICK_HZ, type ChannelName } from "../src/timing.ts";
import { BOTBALL_QUESTIONS, ENGINE_QUESTIONS } from "../src/questions.ts";
import { CheckpointChain, WindowRecorder } from "../src/recorder.ts";
import { BotballWindow, EngineWindow, HiloWindow, type WindowInput, type WindowRun } from "../src/window.ts";
import { nodeStockfishTransport } from "../node/index.ts";

export const seed = (s: string) => sha256(utf8ToBytes(s));
export const signer = signerFromSeed(seed("house-sim test feed key"));
export const beacon = new LocalTestBeacon("house-sim-tests");
export const configRoot = seed("test config root");
export const LOCK_AT = 1_764_000_000_000;

/** A signed open (openTick 0) whose rule fixes the start tick at `startTick`; tests that vary the start tick pass a fixed one. */
export function canonicalOpen(channel: ChannelName, startTick: number): { openTick: number; openAtMs: number } {
  const roundAt = roundTimeMs(beacon.chain, lockRound(beacon.chain, LOCK_AT));
  return { openTick: 0, openAtMs: roundAt + START_GRACE_MS - Math.round((startTick * 1000) / TICK_HZ[channel]) };
}

async function record(run: WindowRun, initial: BundleInitial, question: BundleQuestion, windowId: number, secret: Uint8Array, inputs: WindowInput[], reveal?: { answer: string; salt: string }, open?: { openTick: number; openAtMs: number }): Promise<ReplayBundle> {
  const rec = new WindowRecorder({ channel: run.channel, windowId, signer, configRoot, drandChain: beacon.chain, sim: { version: SIM_VERSION, physics: PHYSICS_VERSION, engine: ENGINE_VERSION } });
  const o = open ?? canonicalOpen(run.channel, run.startTick);
  rec.sealOpen({ openAtMs: o.openAtMs, lockAtMs: LOCK_AT, openTick: o.openTick, question, secret });
  const round = lockRound(beacon.chain, LOCK_AT);
  rec.setBeacon(round, beacon.sign(round));
  const chain = new CheckpointChain(run.channel, signer);
  const anchor = chain.sign(windowId, { tick: run.startTick - 1, stateHash: seed("live anchor state") });
  rec.start(run, initial, { windowId, tick: anchor.tick, stateHash: anchor.stateHash, prevDigest: anchor.prevDigest, sig: anchor.sig });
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

export async function botballBundle(opts: { windowId?: number; warmTicks?: number; cards?: [string, string]; questionIndex?: number; open?: { openTick: number; openAtMs: number } } = {}): Promise<ReplayBundle> {
  await initPhysics();
  const windowId = opts.windowId ?? 7;
  const sim = BotballSim.create(seed("botball warm"));
  for (let t = 0; t < (opts.warmTicks ?? 600); t++) sim.step();
  const snap = sim.snapshot();
  sim.free();
  const q = BOTBALL_QUESTIONS[opts.questionIndex ?? 0]!;
  const secret = seed(`secret ${windowId}`);
  const cards = opts.cards ?? ["press", "counter"];
  const inputs: WindowInput[] = [
    { offset: 0, actor: 0, payload: `card:${cards[0]}` },
    { offset: 0, actor: 1, payload: `card:${cards[1]}` },
  ];
  const run = new BotballWindow(snap, entropyFor(secret), inputs, q.pred);
  return record(run, { channel: "botball", snapshot: snap }, { channel: "botball", id: q.id, text: q.text, pred: q.pred }, windowId, secret, inputs, undefined, opts.open);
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
  // Warm up with engine moves for engine players; for input players, feed the engine's best move as the input.
  const warmProvider = async () => ({ uci: (await e.search({ moves: sim.state.moves, nodes: 1000 })).best, illegal: 0 });
  for (let t = 0; t < (opts.warmTicks ?? 8); t++) await sim.step(e, warmProvider);
  const state = sim.snapshot();
  const q = ENGINE_QUESTIONS[opts.questionIndex ?? 0]!;
  const secret = seed(`secret e ${windowId}`);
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
  return record(run, { channel: "engine-room", state }, { channel: "engine-room", id: q.id, text: q.text, pred: q.pred }, windowId, secret, inputs);
}

export function testPack(): { pack: Pack; secrets: PackSecrets } {
  return buildPack({ packId: "test-pack-1", title: "Test pack", sets: SAMPLE_FACT_SETS, count: 40, seed: seed("pack"), salt: (i) => seed(`salt ${i}`) });
}

export async function hiloBundle(index = 3, windowId = 21): Promise<ReplayBundle> {
  const { pack, secrets } = testPack();
  const entry = pack.entries[index]!;
  const state = { v: 1 as const, tick: 500, packRoot: pack.root, cursor: index };
  const run = new HiloWindow(state, entry.question, null);
  const secret = seed(`secret h ${windowId}`);
  return record(
    run,
    { channel: "hilo", state },
    { channel: "hilo", id: index, text: entry.question.text, entry, proof: packProof(pack, index), packRoot: pack.root },
    windowId,
    secret,
    [],
    secrets.answers[index]!,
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

