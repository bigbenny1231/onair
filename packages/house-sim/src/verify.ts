/**
 * verify(bundle): re-run one house window from its replay bundle and check every link:
 * the open seal, the secret reveal, the drand round fixed at lock and its BLS signature, the
 * signed inputs, every signed 2 s checkpoint, the checkpoint root, the outcome and the verdict
 * signature. Pure (no Node APIs): the "Verify replay" button runs it in the browser.
 */
import { bytesToHex, concatBytes, equalBytes, hexToBytes, sha256, utf8ToBytes } from "./bytes.ts";
import { ENGINE_VERSION, houseConfigRoot, openTimeoutFromParts, PHYSICS_VERSION, SIM_VERSIONS } from "./config.ts";
import { botballRulesFor, type BotballRules } from "./botball/rules.ts";
import { attestedMoveProvider, attestKeyFromParts, type AttestCheck, fallbackNodesFromParts, GATEWAY_FINGERPRINT_PART, indexAttestations, verifyAttestationSig, type SignedAttestation } from "./attest.ts";
import type { ReplayBundle } from "./bundle.ts";
import { BotballSim, initPhysics } from "./botball/sim.ts";
import { ChessSim, type ChessState } from "./chess/sim.ts";
import { headlineOverlaps, HEADLINE_SCHEDULE_PART, makePairing, parseHeadlineSchedule, wallMsOfTick, type PairingFn } from "./chess/pairing.ts";
import type { UciClient } from "./chess/uci.ts";
import { lockRound, QUICKNET, roundTimeMs, verifyBeacon, type DrandChain } from "./drand.ts";
import {
  digest,
  encodeCheckpoint,
  encodeInput,
  encodeOpen,
  encodeVerdict,
  bindSecret,
  merkleRoot,
  openAnchorCommitment,
  outcomeCode,
  questionHash,
  secretHash,
  verifySig,
  windowEntropy,
  type Outcome,
} from "./feed.ts";
import { verifyPackEntry, verifyReveal } from "./hilo/pack.ts";
import { datasetRootHex, derivePack, hiloPackId, HILO_DATASET_PART } from "./hilo/dataset.ts";
import { HEADLINE_MODEL_PART, headlineModelIdsFromParts, parseHeadlineModelPart, type RederiveFn } from "./headline-model.ts";
import { SAMPLE_FACT_SETS } from "./hilo/facts.ts";
import { BOTBALL_QUESTIONS, ENGINE_QUESTIONS, findQuestion, tableHash } from "./questions.ts";
import { BEACON_MAX_DELAY_MS, CHECKPOINT_MS, checkpointOffsets, clockPartKey, OPEN_MS, PAST_OPEN_MS, parseClockPart, START_GRACE_MS, VERDICT_MS, WATCH_MS, startTickFor, tickAtMs, ticksFor, type ChannelName } from "./timing.ts";
import { BotballWindow, EngineWindow, HiloWindow, hiloStateHash, type WindowRun } from "./window.ts";

export interface VerifyOptions {
  /** UCI judge engine (stockfish-19-lite-single), required for Engine Room bundles. */
  engine?: UciClient;
  /** Pin the house feed key (hex). Strongly recommended: read it from the on-chain house creator. */
  expectedFeedKey?: string;
  /** Accepted drand chains. Default: quicknet only. */
  chains?: DrandChain[];
  /** Pin the house config root posted on chain before air. */
  expectedConfigRoot?: string;
  /** Pin the Higher or Lower pack root posted on chain before air. */
  expectedPackRoot?: string;
  /**
   * The on-chain Call fields. With them the window's lock time, drand round, secret commitment and question are the
   * CHAIN's, not the operator's signed claim, and the start tick (a pure function of lock_at and the committed clock)
   * cannot be moved by re-signing anything. Without them the result says `pinned: false`.
   */
  /** Call.lock_at in ms (lock_at seconds x 1000). */
  expectedLockAtMs?: number;
  /** Call.drand_round. */
  expectedDrandRound?: number;
  /** Call.question_hash (hex, sha256 of the question text). */
  expectedQuestionHash?: string;
  /** The call's address (32 bytes) and Call.secret_hash: the window commitment sha256("ONAIR_WINDOW_V1\0" || call || secret). */
  call?: { pubkey: Uint8Array; secretHash: string };
  /**
   * Pin the gateway fingerprint (routes, prompts, models; GET /v1/fingerprint) the house committed in the config root (part
   * `gateway.fingerprint`), so the AI behind a bundle's coach picks and headline moves is the one posted on chain (P4-04).
   */
  expectedGatewayFingerprint?: string;
  /**
   * The open-anchor commitment read from chain (hex): sha256(open message || bind-time live checkpoint digest), posted by the house right
   * after open_call (P4-02). verify() recomputes it from the bundle, so a re-signed open message or another bound world fails.
   */
  expectedOpenAnchor?: string;
  /**
   * Higher or Lower: the drand round the pack was seeded from, read from chain (the lock round, Call.drand_round, of the window before the
   * pack) (P4-03). REQUIRED for a Higher or Lower window to be `pinned`: without it the operator could seed from any published round.
   */
  expectedPackSeedRound?: number;
  /**
   * P4-01 independence: the gateway attestation key (hex) from a source the operator does not control (a registry the independent signer
   * publishes, a Squads-controlled account, the chain config). The key committed in the operator's config root must equal it.
   * An attestation signed by the committed key is otherwise only "signed by the key the operator named".
   */
  expectedAttestKey?: string;
  /**
   * P4-01 independence: re-derives a move with the committed local model (see headline-model.ts: ollamaRederiver). When the config commits
   * such a model, every attested ply must reproduce exactly.
   */
  rederiveMove?: RederiveFn;
  /** Block time (ms) of the config-root commit and of the call's open: the root must have been on chain first. */
  configCommittedAtMs?: number;
  callOpenedAtMs?: number;
}

/** A derived pack is rebuilt by every verifier: bound its size (the runner's packs hold 60 questions). */
const MAX_PACK_COUNT = 1000;
/** One attestation per LLM ply of a window: a headline window has well under 2000 plies from the bind to the end. */
const MAX_ATTESTATIONS = 2000;
const WINDOW_DOMAIN = utf8ToBytes("ONAIR_WINDOW_V1\0");
/** Largest number of live checkpoints between the pre-beacon one and the anchor (START_GRACE_MS spans at most 3 cadences). */
const MAX_LIVE_PREFIX = 4;
/**
 * R2: the replay from the bound world to the start tick is bounded by the committed window shape, not by the bundle. An honest
 * bind is taken at open time, at most a few open windows before the start (open_call latency, OPEN_MS, the beacon's delay and the
 * start grace); anything longer is a bundle trying to make the verifier replay without limit.
 */
const MAX_BIND_REPLAY_MS = 5 * OPEN_MS + BEACON_MAX_DELAY_MS + START_GRACE_MS;

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface VerifyResult {
  ok: boolean;
  outcome: Outcome | null;
  finalStateHash: string | null;
  checkpointRoot: string | null;
  checks: VerifyCheck[];
  /** True when lock_at, the drand round and the window commitment were all pinned to on-chain Call fields. */
  pinned: boolean;
  /** True when every on-chain pin holds and only the moves' independence is missing (an operator-trusted LLM window): the replay itself is sound. */
  pinnedExceptTrust?: boolean;
  /** Higher or Lower: every pin holds except the pack seed round (nothing on chain to pin the first pack after a fresh start to). */
  pinnedExceptSeed?: boolean;
  /**
   * Who the window's play depends on: "deterministic" (pure replay), "gateway-attested" (LLM moves signed by the committed gateway key AND
   * independently checked: re-derived by the committed local model, or the key equals `expectedAttestKey`) or "operator-trusted" (LLM
   * moves the operator could have chosen, including moves signed by a key only the operator named; never pinned).
   */
  trust: "deterministic" | "gateway-attested" | "operator-trusted";
  /**
   * How the LLM moves were independently checked: "rederived" (the committed local model gave every attested move again), "expected-key"
   * (the committed key equals opts.expectedAttestKey) or null (no LLM moves, or nothing independent: then trust is "operator-trusted").
   */
  attestCheck: AttestCheck;
  /** The open-anchor commitment recomputed from the bundle (hex), or null when the bundle has no bind checkpoint. */
  openAnchor: string | null;
  /** Higher or Lower: the drand round the pack was seeded from. */
  packSeedRound: number | null;
  summary?: Record<string, unknown>;
}

class Fail extends Error {}

/**
 * RT-C-1: re-derive the live world from the bound pre-beacon state. Returns the live state hash at every tick in `wanted`
 * (bind.tick <= tick <= target), or null when the live play had operator-chosen moves (LLM headline game) and cannot be replayed.
 */
class NotReplayable extends Error {}

async function evolveLive(bind: NonNullable<ReplayBundle["bind"]>, target: number, wanted: Set<number>, engine: UciClient | undefined, attested: (() => ReturnType<typeof attestedMoveProvider>) | undefined, pairing?: PairingFn, rules?: Readonly<BotballRules>): Promise<{ bindHash: Uint8Array; at: Map<number, string> } | null> {
  const at = new Map<number, string>();
  const note = (tick: number, h: Uint8Array) => { if (wanted.has(tick)) at.set(tick, bytesToHex(h)); };
  const st = bind.state;
  if (st.channel === "botball") {
    await initPhysics();
    if (!rules) throw new Fail("Botball rules for the committed sim version");
    const sim = BotballSim.restore(st.snapshot, rules);
    try {
      if (sim.game.tick !== bind.tick) throw new Fail("bind tick matches the bound state");
      const bindHash = sim.stateHash();
      note(sim.game.tick, bindHash);
      while (sim.game.tick < target) { sim.step(); note(sim.game.tick, sim.stateHash()); }
      return { bindHash, at };
    } finally { sim.free(); }
  }
  if (st.channel === "engine-room") {
    const sim = ChessSim.restore(st.state);
    if (pairing) sim.setPairing(pairing);
    if (sim.state.tick !== bind.tick) throw new Fail("bind tick matches the bound state");
    const bindHash = sim.stateHash();
    if (!engine) throw new Fail("an engine was supplied for Engine Room");
    note(sim.state.tick, bindHash);
    // An LLM headline game replays only when the gateway's attestations pin every move (P4-01); otherwise it cannot be replayed.
    const provider = attested ? attested() : async () => { throw new NotReplayable(); };
    try {
      while (sim.state.tick < target) { await sim.step(engine, provider); note(sim.state.tick, sim.stateHash()); }
    } catch (e) {
      if (e instanceof NotReplayable) return { bindHash, at: new Map() };
      throw e;
    }
    return { bindHash, at };
  }
  const h0 = structuredClone(st.state);
  if (h0.tick !== bind.tick) throw new Fail("bind tick matches the bound state");
  const bindHash = hiloStateHash(h0);
  for (let t = h0.tick; t <= target; t++) note(t, hiloStateHash({ ...h0, tick: t }));
  return { bindHash, at };
}

export async function verify(bundle: ReplayBundle, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const checks: VerifyCheck[] = [];
  const check = (name: string, ok: boolean, detail?: string, fatal = true) => {
    checks.push(detail === undefined ? { name, ok } : { name, ok, detail });
    if (!ok && fatal) throw new Fail(name);
  };
  let outcome: Outcome | null = null;
  let finalStateHash: string | null = null;
  let checkpointRoot: string | null = null;
  let summary: Record<string, unknown> | undefined;
  let pinnedBind = false;
  let openAnchor: string | null = null;
  let packSeedRound: number | null = null;
  let trust: VerifyResult["trust"] = "deterministic";
  let anchorOk = true;
  let attestCheck: AttestCheck = null;

  try {
    check("bundle version", bundle.v === 1);
    const ch: ChannelName = bundle.channel;
    check("channel matches question and initial state", bundle.question.channel === ch && bundle.initial.channel === ch);
    const pk = bundle.feedKey.toLowerCase();
    if (opts.expectedFeedKey) check("feed key is the pinned house key", pk === opts.expectedFeedKey.toLowerCase());
    if (opts.expectedConfigRoot) check("config root matches the on-chain root", bundle.configRoot.toLowerCase() === opts.expectedConfigRoot.toLowerCase());
    if (opts.configCommittedAtMs !== undefined && opts.callOpenedAtMs !== undefined) check("config root was on chain before the call opened", opts.configCommittedAtMs <= opts.callOpenedAtMs, `${opts.configCommittedAtMs} vs ${opts.callOpenedAtMs}`);
    // The committed house clock: the config root is recomputed from the published parts, so the clock is the one posted on chain.
    check("config parts present", Array.isArray(bundle.configParts));
    check("config root is the hash of the published parts", bytesToHex(houseConfigRoot(bundle.configParts)) === bundle.configRoot.toLowerCase());
    const clockPart = bundle.configParts.filter((p) => p.key === clockPartKey(ch));
    check("config carries exactly one house clock for this channel", clockPart.length === 1);
    const clock = parseClockPart(ch, clockPart[0]!.value);
    check("house clock part is canonical", !!clock);
    // The committed part names are enforced, not advisory: what verify() replays with must be what the config root commits to.
    const part = (k: string) => bundle.configParts.find((p) => p.key === k)?.value;
    // Every version this verifier knows replays, each under its own rules: the live runner moved to 0.1.1 (Botball corner
    // referee) and windows committed under 0.1.0 still verify bit for bit. An unknown version is refused.
    const simVersion = part("sim.version");
    check("config sim version is one this verifier replays", simVersion !== undefined && SIM_VERSIONS.includes(simVersion), `${simVersion} vs ${SIM_VERSIONS.join(", ")}`);
    const botballRules = botballRulesFor(simVersion)!;
    check("config timing is the window shape verify() replays", timingMatches(part("timing")), part("timing"));
    if (ch === "botball") {
      check("config physics build is this verifier's", part("sim.physics") === PHYSICS_VERSION);
      check("config Botball question table is this verifier's", part("questions.botball") === bytesToHex(tableHash(BOTBALL_QUESTIONS)));
    } else if (ch === "engine-room") {
      check("config chess engine build is this verifier's", part("sim.engine") === ENGINE_VERSION);
      check("config Engine Room question table is this verifier's", part("questions.engine-room") === bytesToHex(tableHash(ENGINE_QUESTIONS)));
    } else {
      check("config commits this verifier's Higher or Lower dataset root", part(HILO_DATASET_PART) === datasetRootHex(SAMPLE_FACT_SETS));
    }
    if (opts.expectedGatewayFingerprint !== undefined) check("config carries the pinned AI gateway fingerprint", (part(GATEWAY_FINGERPRINT_PART) ?? "").toLowerCase() === opts.expectedGatewayFingerprint.toLowerCase(), part(GATEWAY_FINGERPRINT_PART));
    const attestKey = attestKeyFromParts(bundle.configParts);
    const localModel = parseHeadlineModelPart(part(HEADLINE_MODEL_PART));
    const allowedIds = headlineModelIdsFromParts(bundle.configParts);
    // P4-11: the headline schedule is committed and applied inside the sim, so a boundary inside a window replays exactly.
    const schedule = parseHeadlineSchedule(part(HEADLINE_SCHEDULE_PART));
    const pairing: PairingFn | undefined = ch === "engine-room" ? makePairing(schedule, clock!) : undefined;

    // 1. Open seal.
    const secret = hexToBytes(bundle.secret);
    check("secret is 32 bytes", secret.length === 32);
    check("secret matches the hash sealed at open", bytesToHex(secretHash(secret)) === bundle.open.secretHash.toLowerCase());
    check("question text matches the sealed question hash", bytesToHex(questionHash(bundle.question.text)) === bundle.open.questionHash.toLowerCase());
    if (opts.expectedQuestionHash) check("question hash is the call's on-chain question hash", bundle.open.questionHash.toLowerCase() === opts.expectedQuestionHash.toLowerCase());
    if (opts.call) {
      check("window secret matches the call's on-chain commitment", bytesToHex(sha256(concatBytes(WINDOW_DOMAIN, opts.call.pubkey, secret))) === opts.call.secretHash.toLowerCase());
    }
    if (opts.expectedLockAtMs !== undefined) check("lock time is the call's on-chain lock_at", bundle.open.lockAtMs === opts.expectedLockAtMs, `${bundle.open.lockAtMs} vs ${opts.expectedLockAtMs}`);
    if (opts.expectedDrandRound !== undefined) check("drand round is the call's on-chain round", bundle.drand.round === opts.expectedDrandRound, `${bundle.drand.round} vs ${opts.expectedDrandRound}`);
    check("question id matches", bundle.question.id === bundle.open.questionId);
    const openMsg = encodeOpen({
      channel: ch,
      windowId: bundle.windowId,
      openAtMs: bundle.open.openAtMs,
      lockAtMs: bundle.open.lockAtMs,
      openTick: bundle.open.openTick,
      secretHash: hexToBytes(bundle.open.secretHash),
      questionId: bundle.open.questionId,
      questionHash: hexToBytes(bundle.open.questionHash),
      configRoot: hexToBytes(bundle.configRoot),
    });
    check("open message signed by the feed key", verifySig(pk, openMsg, bundle.open.sig));

    // Question belongs to the committed table (or the committed pack).
    const q = bundle.question;
    if (q.channel === "botball") {
      const def = findQuestion(BOTBALL_QUESTIONS, q.id);
      check("question is in the committed Botball table", !!def && def.text === q.text && JSON.stringify(def.pred) === JSON.stringify(q.pred));
    } else if (q.channel === "engine-room") {
      const def = findQuestion(ENGINE_QUESTIONS, q.id);
      check("question is in the committed Engine Room table", !!def && def.text === q.text && JSON.stringify(def.pred) === JSON.stringify(q.pred));
    } else {
      if (opts.expectedPackRoot) check("pack root matches the on-chain root", q.packRoot.toLowerCase() === opts.expectedPackRoot.toLowerCase());
      check("question leaf is in the committed pack", q.entry.question.index === q.id && q.entry.question.text === q.text && verifyPackEntry(q.packRoot, q.entry, q.proof));
    }
    // Header checks that need the drand chain run once it is known (below).

    // 2. drand round fixed at lock, and its signature.
    const chains = opts.chains ?? [QUICKNET];
    const chain = chains.find((c) => c.hash === bundle.drandChain.hash && c.publicKey === bundle.drandChain.publicKey && c.genesis === bundle.drandChain.genesis && c.period === bundle.drandChain.period);
    check("drand chain is an accepted chain", !!chain, bundle.drandChain.hash);
    check("drand round is the first round 2 s or more after lock", lockRound(chain!, bundle.open.lockAtMs) === bundle.drand.round, `round ${bundle.drand.round}`);
    check("drand BLS signature verifies", verifyBeacon(chain!, bundle.drand.round, bundle.drand.signature));
    if (q.channel === "hilo") {
      // P4-03: the pack is a pure function of the committed dataset and a drand beacon, not the operator's authorship.
      const sd = q.seed;
      check("pack seed (drand round and signature) present", !!sd);
      check("pack seed is a verified drand beacon", verifyBeacon(chain!, sd!.round, sd!.signature), `round ${sd!.round}`);
      check("pack seed round was published before this call locked", roundTimeMs(chain!, sd!.round) <= bundle.open.lockAtMs, `${roundTimeMs(chain!, sd!.round)} vs ${bundle.open.lockAtMs}`);
      if (opts.expectedPackSeedRound !== undefined) check("pack seed round is the one fixed on chain", sd!.round === opts.expectedPackSeedRound, `${sd!.round} vs ${opts.expectedPackSeedRound}`);
      packSeedRound = sd!.round;
      check("pack id is derived from the seed round (hilo-<round>)", sd!.packId === hiloPackId(sd!.round), sd!.packId);
      check("pack seed describes a pack of a sane size", Number.isInteger(sd!.count) && sd!.count >= 1 && sd!.count <= MAX_PACK_COUNT && q.id >= 0 && q.id < sd!.count, `${sd!.count}`);
      let derived;
      try { derived = derivePack(SAMPLE_FACT_SETS, sd!); } catch (e) { throw new Fail(`pack seed derives a pack (${e instanceof Error ? e.message : String(e)})`); }
      check("pack root is the one derived from the dataset and the beacon", derived.pack.root === q.packRoot.toLowerCase(), `${derived.pack.root.slice(0, 16)} vs ${q.packRoot.slice(0, 16)}`);
      check("question is the derived pack's entry", JSON.stringify(derived.pack.entries[q.id]) === JSON.stringify(q.entry));
    }
    // The start tick is a pure function of the drand round (from the chain's lock_at) and the clock committed in the config
    // root; nothing the operator signs after the fact (the open message's openTick/openAtMs) takes part.
    const roundAt = roundTimeMs(chain!, bundle.drand.round);
    const wantStart = startTickFor(ch, { clock: clock!, roundAtMs: roundAt });
    check("start tick is the one fixed by the committed clock and the drand round", bundle.startTick === wantStart, `${bundle.startTick} vs ${wantStart}`);
    const entropy = windowEntropy(hexToBytes(bundle.drand.signature), secret);


    // 3. Inputs.
    for (const inp of bundle.inputs) {
      const msg = encodeInput({ channel: ch, windowId: bundle.windowId, offset: inp.offset, actor: inp.actor, payload: inp.payload });
      check(`input @${inp.offset} actor ${inp.actor} signed by the feed key`, verifySig(pk, msg, inp.sig));
    }

    // P4-01: gateway attestations of LLM moves. A second attestation for one ply is refused up front.
    let attestMap = new Map<number, SignedAttestation>();
    const usedPlies = new Set<number>();
    const configRootBytes = hexToBytes(bundle.configRoot);
    const hasLlm = (st: ChessState | undefined | null) => !!st && [...st.players, ...(st.next ?? [])].some((p) => p.kind === "input");
    if (bundle.attestations) {
      check("attestation list is bounded", bundle.attestations.length <= MAX_ATTESTATIONS, `${bundle.attestations.length}`);
      try { attestMap = indexAttestations(bundle.attestations); } catch (e) { check("one attestation per ply", false, e instanceof Error ? e.message : String(e)); }
      check("attestations only come with a pinned gateway key in the config", ch === "engine-room" && !!attestKey);
      check("config commits the model ids the gateway may attest with", bundle.attestations.length === 0 || !!allowedIds);
      if (opts.expectedAttestKey !== undefined && bundle.attestations.length > 0) check("config's gateway attestation key is the independently pinned one", attestKey === opts.expectedAttestKey.toLowerCase(), attestKey ?? "none");
      for (const a of bundle.attestations) check(`attestation @${a.ply} signed by the pinned gateway key`, verifyAttestationSig(attestKey!, configRootBytes, a));
    }
    const fallbackNodes = fallbackNodesFromParts(bundle.configParts);
    const rederivedPlies = new Set<number>();
    const mkAttested = (withInputs: boolean) => () => attestedMoveProvider({
      attestations: attestMap, key: attestKey!, configRoot: configRootBytes, windowId: bundle.windowId, engine: opts.engine!, fallbackNodes, used: usedPlies, allowedModelIds: allowedIds && !localModel ? [...allowedIds, "none"] : allowedIds,
      ...(opts.rederiveMove && localModel ? { rederive: { fn: opts.rederiveMove, model: localModel.model, manifest: localModel.manifest, done: rederivedPlies } } : {}),
      ...(withInputs ? { inputs: bundle.inputs, startTick: bundle.startTick } : {}),
    });
    const winMs = (t: number) => wallMsOfTick(clock!, t);
    const sched = (fromTick: number, toTick: number) => ch === "engine-room" && !!schedule && headlineOverlaps(schedule, winMs(fromTick), winMs(toTick));
    const llmWindow = ch === "engine-room" && (hasLlm(bundle.initial.channel === "engine-room" ? bundle.initial.state : undefined) || sched(bundle.startTick, bundle.startTick + ticksFor(ch, WATCH_MS)));
    const llmBind = ch === "engine-room" && !!bundle.bind && (hasLlm(bundle.bind.state.channel === "engine-room" ? bundle.bind.state.state : undefined) || sched(bundle.bind.tick, bundle.startTick));
    // Only a window that really has an input player's move is labelled by who chose it (set below once the replay has run).
    const actualLlm = ch === "engine-room" && (hasLlm(bundle.initial.channel === "engine-room" ? bundle.initial.state : undefined) || hasLlm(bundle.bind?.state.channel === "engine-room" ? bundle.bind.state.state : undefined));
    if (actualLlm) trust = attestKey ? "gateway-attested" : "operator-trusted";

    // 4. Re-run the window.
    let run: WindowRun;
    if (bundle.initial.channel === "botball" && q.channel === "botball") {
      await initPhysics();
      run = new BotballWindow(bundle.initial.snapshot, entropy, bundle.inputs, q.pred, botballRules);
    } else if (bundle.initial.channel === "engine-room" && q.channel === "engine-room") {
      check("an engine was supplied for Engine Room", !!opts.engine);
      run = new EngineWindow(bundle.initial.state, opts.engine!, entropy, bundle.inputs, q.pred, llmWindow && attestKey ? mkAttested(true)() : undefined, pairing);
    } else if (bundle.initial.channel === "hilo" && q.channel === "hilo") {
      check("answer reveal present", !!bundle.reveal);
      check("revealed answer and salt match the commitment", verifyReveal(q.entry, bundle.reveal!.answer, bundle.reveal!.salt));
      check("window plays the pack's next question", bundle.initial.state.cursor === q.id && bundle.initial.state.packRoot === q.packRoot);
      run = new HiloWindow(bundle.initial.state, q.entry.question, bundle.reveal!.answer);
    } else {
      throw new Fail("unsupported channel");
    }
    check("start tick matches the initial state", run.startTick === bundle.startTick);
    check("initial state hash matches the verdict", bytesToHex(run.initialStateHash) === bundle.verdict.initialStateHash.toLowerCase());

    const offsets = checkpointOffsets(ch);
    check("checkpoint count", bundle.checkpoints.length === offsets.length, `${bundle.checkpoints.length} of ${offsets.length}`);
    const signed = bundle.checkpoints;
    const verifyCkpt = (i: number, tick: number, h: Uint8Array) => {
      const s = signed[i]!;
      check(`checkpoint ${i} tick`, s.tick === tick && s.tick === bundle.startTick + offsets[i]!, `${s.tick} vs ${tick}`);
      check(`checkpoint ${i} state hash re-computes`, equalBytes(hexToBytes(s.stateHash), h), `${s.stateHash.slice(0, 16)} vs ${bytesToHex(h).slice(0, 16)}`);
      if (i > 0) check(`checkpoint ${i} links to checkpoint ${i - 1}`, s.prevDigest.toLowerCase() === bytesToHex(digest(ckptMsg(i - 1))));
      check(`checkpoint ${i} signed by the feed key`, verifySig(pk, ckptMsg(i), s.sig));
    };
    const ckptMsg = (i: number) => {
      const s = signed[i]!;
      return encodeCheckpoint({ channel: ch, windowId: bundle.windowId, tick: s.tick, stateHash: hexToBytes(s.stateHash), prevDigest: hexToBytes(s.prevDigest) });
    };

    // The initial snapshot hangs off the live checkpoint chain: a signed live checkpoint AT the start tick carries the
    // snapshot's state hash, checkpoint 0 links to it, and the live checkpoints before it start at or before the round's
    // time (signed before the beacon existed) and link up to it.
    const a = bundle.liveAnchor;
    check("live anchor present", !!a && Array.isArray(bundle.livePrefix));
    const liveMsg = (c: { windowId: number; tick: number; stateHash: string; prevDigest: string }) =>
      encodeCheckpoint({ channel: ch, windowId: c.windowId, tick: c.tick, stateHash: hexToBytes(c.stateHash), prevDigest: hexToBytes(c.prevDigest) });
    const anchorMsg = liveMsg(a);
    check("live anchor signed by the feed key", verifySig(pk, anchorMsg, a.sig));
    check("live anchor is at the start tick", a.tick === bundle.startTick, `${a.tick} vs ${bundle.startTick}`);
    check("live anchor state hash is the initial snapshot's", a.stateHash.toLowerCase() === bytesToHex(run.initialStateHash), `${a.stateHash.slice(0, 16)} vs ${bytesToHex(run.initialStateHash).slice(0, 16)}`);
    check("checkpoint 0 links to the live anchor", signed[0]!.prevDigest.toLowerCase() === bytesToHex(digest(anchorMsg)));
    const prefix = bundle.livePrefix;
    check("live checkpoints before the anchor are present", prefix.length >= 1 && prefix.length <= MAX_LIVE_PREFIX, `${prefix.length}`);
    const preBeaconTick = tickAtMs(ch, clock!, roundAt);
    check("first live checkpoint was signed at or before the drand round's time", prefix[0]!.tick <= preBeaconTick, `${prefix[0]!.tick} vs ${preBeaconTick}`);
    for (let i = prefix.length - 1; i >= 0; i--) {
      const c = prefix[i]!;
      const m = liveMsg(c);
      const next = i === prefix.length - 1 ? a : prefix[i + 1]!;
      const n = prefix.length - i;
      check(`live checkpoint -${n} signed by the feed key`, verifySig(pk, m, c.sig));
      check(`live checkpoint -${n} precedes its successor`, c.tick <= next.tick);
      check(`live checkpoint -${n} links to its successor`, next.prevDigest.toLowerCase() === bytesToHex(digest(m)));
    }

    // RT-C-1: the secret (so the on-chain commitment) is derived from the live world at open time, before any beacon.
    // The start-tick world is then re-derived from it, not taken from the operator's say-so.
    let bound = false;
    const bind = bundle.bind;
    if (opts.call) check("window secret is bound to the pre-beacon live world (bind present)", !!bind, "a call-pinned replay needs bundle.bind");
    if (bind) {
      check("bind state is for this channel", bind.state.channel === ch);
      check("bind nonce is 32 bytes", /^[0-9a-f]{64}$/i.test(bind.nonce));
      // Final integration: the gateway's decision-log head at the bind tick is part of the open anchor (committed on chain with it). A window whose
      // LLM moves are attested must carry it when pinned to a call, and every attestation's log record must come after it, in play order.
      const atts = bundle.attestations ?? [];
      if (bind.attestHead) {
        check("attestation log head is well formed", Number.isSafeInteger(bind.attestHead.seq) && bind.attestHead.seq >= 0 && /^[0-9a-f]{64}$/i.test(bind.attestHead.h));
        // ZR5 (M2): each record is SIGNED with its attestation and its hash is recomputed from the replayed game (see attestedMoveProvider), so a
        // record number cannot be edited. Records above the committed head must come in play order and chain: a record that directly follows the
        // previous one (or the head) names it as `prev`; the head's own record is exactly the committed head; at or below the head is a cached
        // earlier decision of the very same position (the gateway decides each (position, game) once).
        let last = bind.attestHead.seq, lastH = bind.attestHead.h.toLowerCase();
        let ordered = true, withLog = true, cached = 0, chained = true;
        const seen = new Set<number>();
        for (const a of [...atts].sort((x, y) => x.ply - y.ply)) {
          if (!a.log || !Number.isSafeInteger(a.log.seq) || !/^[0-9a-f]{64}$/i.test(a.log.h) || !/^[0-9a-f]{64}$/i.test(a.log.prev)) { withLog = false; continue; }
          if (seen.has(a.log.seq)) ordered = false;
          seen.add(a.log.seq);
          if (a.log.seq === bind.attestHead.seq && a.log.h.toLowerCase() !== bind.attestHead.h.toLowerCase()) chained = false;
          if (a.log.seq <= bind.attestHead.seq) { cached += 1; continue; }
          if (a.log.seq <= last) ordered = false;
          if (a.log.seq === last + 1 && a.log.prev.toLowerCase() !== lastH) chained = false;
          last = a.log.seq;
          lastH = a.log.h.toLowerCase();
        }
        check("every attestation carries a decision-log record", withLog);
        check("the attestation log records chain to the log head committed with the open anchor", chained, `head seq ${bind.attestHead.seq}`);
        check("every attestation was decided after the log head committed with the open anchor, in play order", ordered, `head seq ${bind.attestHead.seq}${cached ? `, ${cached} repeated position(s) answered from the gateway's earlier decisions` : ""}`);
      } else if (opts.call && atts.length > 0) {
        check("attested LLM moves need the gateway log head committed with the open anchor", false, "bundle.bind.attestHead is missing");
      }
      const bc = bind.checkpoint;
      if (opts.call || opts.expectedOpenAnchor) check("bind carries the signed live checkpoint it was taken at", !!bc, "the bound world must hang off a public checkpoint");
      check("bind was taken no later than the call's lock time", Number.isSafeInteger(bind.tick) && bind.tick <= tickAtMs(ch, clock!, bundle.open.lockAtMs) && bind.tick <= bundle.startTick, `${bind.tick}`);
      // P4-06: the bind replay bound derives from the committed open timeout (bind to lock), plus the beacon's delay and the start grace.
      const committedOpen = openTimeoutFromParts(bundle.configParts);
      const maxBindMs = committedOpen !== null ? committedOpen + BEACON_MAX_DELAY_MS + START_GRACE_MS : MAX_BIND_REPLAY_MS;
      check("bind is within the committed replay bound of the start tick", bundle.startTick - bind.tick <= ticksFor(ch, maxBindMs), `${bundle.startTick - bind.tick} ticks vs ${ticksFor(ch, maxBindMs)}`);
      const wanted = new Set<number>([bundle.startTick]);
      const ev = await evolveLive(bind, bundle.startTick, wanted, opts.engine, llmBind && attestKey ? mkAttested(false) : undefined, pairing, botballRules);
      check("bound live state replays", !!ev);
      if (bc) {
        const bcMsg = liveMsg(bc);
        check("bind checkpoint signed by the feed key", verifySig(pk, bcMsg, bc.sig));
        check("bind checkpoint is at the bind tick", bc.tick === bind.tick && bc.tick <= bundle.open.openTick, `${bc.tick} vs ${bind.tick} / open ${bundle.open.openTick}`);
        check("bind checkpoint is the bound state's hash (the world is the public one)", bc.stateHash.toLowerCase() === bytesToHex(ev!.bindHash), `${bc.stateHash.slice(0, 16)} vs ${bytesToHex(ev!.bindHash).slice(0, 16)}`);
        openAnchor = bytesToHex(openAnchorCommitment(openMsg, digest(bcMsg), opts.call?.pubkey, bind.attestHead));
        if (opts.expectedOpenAnchor !== undefined) {
          anchorOk = openAnchor === opts.expectedOpenAnchor.toLowerCase();
          check("open message and bind checkpoint match the commitment posted on chain at open", anchorOk, `${openAnchor.slice(0, 16)} vs ${opts.expectedOpenAnchor.slice(0, 16)}`);
        }
      }
      const derived = bindSecret({ channel: ch, windowId: bundle.windowId, configRoot: hexToBytes(bundle.configRoot), bindTick: bind.tick, bindStateHash: ev!.bindHash, nonce: hexToBytes(bind.nonce) });
      check("window secret is derived from the bound live world", equalBytes(derived, secret));
      if (ev!.at.size > 0) {
        const aTick = bundle.liveAnchor.tick;
        check("start-tick world is the bound world run forward", ev!.at.get(aTick) === bundle.liveAnchor.stateHash.toLowerCase(), `${ev!.at.get(aTick)?.slice(0, 16)} vs ${bundle.liveAnchor.stateHash.slice(0, 16)}`);
        bound = true;
      }
    }
    pinnedBind = bound;

    let ci = 0;
    const c0 = await run.begin();
    verifyCkpt(ci++, c0.tick, c0.stateHash);
    while (!run.done()) {
      const c = await run.step();
      if (c) verifyCkpt(ci++, c.tick, c.stateHash);
    }
    // An LLM game that began mid-window (the schedule's boundary) is also attested: label by what was actually used.
    if (ch === "engine-room" && !attestKey && bundle.inputs.length > 0) trust = "operator-trusted";
    else if (ch === "engine-room" && attestKey && usedPlies.size > 0) trust = "gateway-attested";
    else if (ch === "engine-room" && trust === "gateway-attested" && usedPlies.size === 0) trust = "deterministic";
    if (bundle.attestations) {
      const stray = bundle.attestations.filter((a) => !usedPlies.has(a.ply));
      check("every attestation matched a played LLM ply", stray.length === 0, stray.map((a) => a.ply).join(","));
    }
    // P4-01: a signature by the committed key proves nothing against the operator who chose that key. Gateway-attested needs an independent check.
    if (trust === "gateway-attested") {
      if (localModel && opts.rederiveMove && rederivedPlies.size === usedPlies.size) attestCheck = "rederived";
      else if (opts.expectedAttestKey !== undefined && attestKey === opts.expectedAttestKey.toLowerCase()) attestCheck = "expected-key";
      if (!attestCheck) trust = "operator-trusted";
    }
    const last = run.checkpoints[run.checkpoints.length - 1]!;
    finalStateHash = bytesToHex(last.stateHash);
    check("final state hash matches the verdict", finalStateHash === bundle.verdict.finalStateHash.toLowerCase());
    checkpointRoot = bytesToHex(merkleRoot(signed.map((_, i) => digest(ckptMsg(i)))));
    check("checkpoint root matches the verdict", checkpointRoot === bundle.verdict.checkpointRoot.toLowerCase());

    // 5. Outcome and verdict signature.
    outcome = run.outcome();
    summary = run.summary();
    check("outcome re-computes", outcome === bundle.verdict.outcome, `${outcome} vs ${bundle.verdict.outcome}`);
    const verdictMsg = encodeVerdict({
      channel: ch,
      windowId: bundle.windowId,
      drandRound: bundle.drand.round,
      drandSignature: hexToBytes(bundle.drand.signature),
      secret,
      initialStateHash: hexToBytes(bundle.verdict.initialStateHash),
      finalStateHash: hexToBytes(bundle.verdict.finalStateHash),
      checkpointRoot: hexToBytes(bundle.verdict.checkpointRoot),
      outcome: outcomeCode(bundle.verdict.outcome),
      questionId: bundle.open.questionId,
    });
    check("verdict signed by the feed key", verifySig(pk, verdictMsg, bundle.verdict.sig));
  } catch (e) {
    if (!(e instanceof Fail)) checks.push({ name: "replay ran", ok: false, detail: e instanceof Error ? e.message : String(e) });
    return { ok: false, outcome, finalStateHash, checkpointRoot, checks, pinned: false, trust: trust === "gateway-attested" ? "operator-trusted" : trust, attestCheck: null, openAnchor, packSeedRound, ...(summary ? { summary } : {}) };
  }
  // A call-pinned window needs the chain's own open anchor (P4-02) and, for Higher or Lower, the chain's pack seed round (P4-03).
  const pinnedBase = pinnedBind && anchorOk && opts.expectedOpenAnchor !== undefined && opts.expectedLockAtMs !== undefined && opts.expectedDrandRound !== undefined && !!opts.call && !!opts.expectedConfigRoot;
  const pinned = pinnedBase && (bundle.channel !== "hilo" || opts.expectedPackSeedRound !== undefined);
  // Higher or Lower with every pin but the seed round (the first pack after a fresh start has no earlier call to pin it to): sound, tied to the call, seed operator-chosen.
  const pinnedExceptSeed = pinnedBase && bundle.channel === "hilo" && opts.expectedPackSeedRound === undefined;
  // LLM moves nobody pinned (no attestation key in the committed config) can never be a pinned window.
  const finalTrust = trust === "operator-trusted" ? trust : trust;
  return { ok: true, outcome, finalStateHash, checkpointRoot, checks, pinned: pinned && finalTrust !== "operator-trusted", pinnedExceptSeed: pinnedExceptSeed && finalTrust !== "operator-trusted", pinnedExceptTrust: pinned && finalTrust === "operator-trusted", trust: finalTrust, attestCheck, openAnchor, packSeedRound, ...(summary ? { summary } : {}) };
}

/** The `timing` part must be the window shape verify() replays (OPEN, WATCH, VERDICT, CHECKPOINT); `openTimeoutMs` is read separately. */
function timingMatches(v: string | undefined): boolean {
  if (v === undefined) return false;
  try {
    const t = JSON.parse(v) as Record<string, unknown>;
    return (t.OPEN_MS === OPEN_MS || PAST_OPEN_MS.includes(t.OPEN_MS as number)) && t.WATCH_MS === WATCH_MS && t.VERDICT_MS === VERDICT_MS && t.CHECKPOINT_MS === CHECKPOINT_MS;
  } catch {
    return false;
  }
}
