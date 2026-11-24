/**
 * verify(bundle): re-run one house window from its replay bundle and check every link:
 * the open seal, the secret reveal, the drand round fixed at lock and its BLS signature, the
 * signed inputs, every signed 2 s checkpoint, the checkpoint root, the outcome and the verdict
 * signature. Pure (no Node APIs): the "Verify replay" button runs it in the browser.
 */
import { bytesToHex, equalBytes, hexToBytes } from "./bytes.ts";
import type { ReplayBundle } from "./bundle.ts";
import { initPhysics } from "./botball/sim.ts";
import type { UciClient } from "./chess/uci.ts";
import { lockRound, QUICKNET, roundTimeMs, verifyBeacon, type DrandChain } from "./drand.ts";
import {
  digest,
  encodeCheckpoint,
  encodeInput,
  encodeOpen,
  encodeVerdict,
  merkleRoot,
  outcomeCode,
  questionHash,
  secretHash,
  verifySig,
  windowEntropy,
  type Outcome,
} from "./feed.ts";
import { verifyPackEntry, verifyReveal } from "./hilo/pack.ts";
import { BOTBALL_QUESTIONS, ENGINE_QUESTIONS, findQuestion } from "./questions.ts";
import { CHECKPOINT_TICKS, checkpointOffsets, startTickFor, type ChannelName } from "./timing.ts";
import { BotballWindow, EngineWindow, HiloWindow, type WindowRun } from "./window.ts";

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
}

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
  summary?: Record<string, unknown>;
}

class Fail extends Error {}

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

  try {
    check("bundle version", bundle.v === 1);
    const ch: ChannelName = bundle.channel;
    check("channel matches question and initial state", bundle.question.channel === ch && bundle.initial.channel === ch);
    const pk = bundle.feedKey.toLowerCase();
    if (opts.expectedFeedKey) check("feed key is the pinned house key", pk === opts.expectedFeedKey.toLowerCase());
    if (opts.expectedConfigRoot) check("config root matches the on-chain root", bundle.configRoot.toLowerCase() === opts.expectedConfigRoot.toLowerCase());

    // 1. Open seal.
    const secret = hexToBytes(bundle.secret);
    check("secret is 32 bytes", secret.length === 32);
    check("secret matches the hash sealed at open", bytesToHex(secretHash(secret)) === bundle.open.secretHash.toLowerCase());
    check("question text matches the sealed question hash", bytesToHex(questionHash(bundle.question.text)) === bundle.open.questionHash.toLowerCase());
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

    // 2. drand round fixed at lock, and its signature.
    const chains = opts.chains ?? [QUICKNET];
    const chain = chains.find((c) => c.hash === bundle.drandChain.hash && c.publicKey === bundle.drandChain.publicKey && c.genesis === bundle.drandChain.genesis && c.period === bundle.drandChain.period);
    check("drand chain is an accepted chain", !!chain, bundle.drandChain.hash);
    check("drand round is the first round 2 s or more after lock", lockRound(chain!, bundle.open.lockAtMs) === bundle.drand.round, `round ${bundle.drand.round}`);
    check("drand BLS signature verifies", verifyBeacon(chain!, bundle.drand.round, bundle.drand.signature));
    // The start tick is fixed by the signed open message and the round, not by when the beacon happened to arrive.
    const wantStart = startTickFor(ch, { openTick: bundle.open.openTick, openAtMs: bundle.open.openAtMs, roundAtMs: roundTimeMs(chain!, bundle.drand.round) });
    check("start tick is the one fixed by the signed open and the drand round", bundle.startTick === wantStart, `${bundle.startTick} vs ${wantStart}`);
    const entropy = windowEntropy(hexToBytes(bundle.drand.signature), secret);

    // 3. Inputs.
    for (const inp of bundle.inputs) {
      const msg = encodeInput({ channel: ch, windowId: bundle.windowId, offset: inp.offset, actor: inp.actor, payload: inp.payload });
      check(`input @${inp.offset} actor ${inp.actor} signed by the feed key`, verifySig(pk, msg, inp.sig));
    }

    // 4. Re-run the window.
    let run: WindowRun;
    if (bundle.initial.channel === "botball" && q.channel === "botball") {
      await initPhysics();
      run = new BotballWindow(bundle.initial.snapshot, entropy, bundle.inputs, q.pred);
    } else if (bundle.initial.channel === "engine-room" && q.channel === "engine-room") {
      check("an engine was supplied for Engine Room", !!opts.engine);
      run = new EngineWindow(bundle.initial.state, opts.engine!, entropy, bundle.inputs, q.pred);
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

    // The initial snapshot hangs off the live checkpoint chain: checkpoint 0 links to a signed live checkpoint just before the start.
    const a = bundle.liveAnchor;
    check("live anchor present", !!a);
    const anchorMsg = encodeCheckpoint({ channel: ch, windowId: a.windowId, tick: a.tick, stateHash: hexToBytes(a.stateHash), prevDigest: hexToBytes(a.prevDigest) });
    check("live anchor signed by the feed key", verifySig(pk, anchorMsg, a.sig));
    check("checkpoint 0 links to the live anchor", signed[0]!.prevDigest.toLowerCase() === bytesToHex(digest(anchorMsg)));
    check("live anchor sits just before the start tick", a.tick < bundle.startTick && bundle.startTick - a.tick <= CHECKPOINT_TICKS[ch] && a.tick >= bundle.open.openTick, `${a.tick} vs ${bundle.startTick}`);

    let ci = 0;
    const c0 = await run.begin();
    verifyCkpt(ci++, c0.tick, c0.stateHash);
    while (!run.done()) {
      const c = await run.step();
      if (c) verifyCkpt(ci++, c.tick, c.stateHash);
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
    return { ok: false, outcome, finalStateHash, checkpointRoot, checks, ...(summary ? { summary } : {}) };
  }
  return { ok: true, outcome, finalStateHash, checkpointRoot, checks, ...(summary ? { summary } : {}) };
}
