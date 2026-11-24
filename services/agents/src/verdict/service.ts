import { createHash } from "node:crypto";
import { rationaleHash } from "../canonical.js";
import { signIntent, type ChainAdapter } from "../chain/adapter.js";
import { dryRunForRealChain, type AiGateway, type GatewayResult } from "../gateway-client.js";
import type { AgentKey } from "../keys.js";
import { silentLogger, type Logger } from "../log.js";

export interface Frame {
  mime: "image/jpeg" | "image/png" | "image/webp";
  /** Base64 of the exact stored bytes; the proof worker hashed these same bytes. */
  data: string;
}

export interface VisionVerdict {
  outcome: "yes" | "no" | "unclear";
  confidence: number;
  reasons: string[];
}

const sha = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());

/**
 * Merkle root over frame hashes: leaf = sha256(frame bytes), parent = sha256(left || right), an
 * odd node is carried up unchanged. Wave 2 must keep this identical to onair_proof's frame root.
 */
export function merkleRoot(leaves: Uint8Array[]): Uint8Array {
  if (leaves.length === 0) return new Uint8Array(32);
  let level = leaves;
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i]!;
      const r = level[i + 1];
      next.push(r ? sha(Buffer.concat([l, r])) : l);
    }
    level = next;
  }
  return level[0]!;
}

export function frameHash(f: Frame): string {
  return Buffer.from(sha(Buffer.from(f.data, "base64"))).toString("hex");
}

/** Merkle inclusion of one frame in the committed root (same tree rule as onair_proof: no prefix, odd node carried up). */
export interface FrameInclusion {
  index: number;
  frameCount: number;
  path: { sibling: string; position: "left" | "right" }[];
}

function proofShape(index: number, count: number): ("left" | "right")[] {
  const shape: ("left" | "right")[] = [];
  let i = index;
  let n = count;
  while (n > 1) {
    if (i % 2 === 1) shape.push("left");
    else if (i + 1 < n) shape.push("right");
    i = Math.floor(i / 2);
    n = Math.ceil(n / 2);
  }
  return shape;
}

/** True when the frame (by hash) sits at `index` of `frameCount` frames under `rootHex`. */
export function verifyInclusion(frameHashHex: string, inc: FrameInclusion, rootHex: string): boolean {
  try {
    if (!Number.isInteger(inc.index) || !Number.isInteger(inc.frameCount) || inc.index < 0 || inc.index >= inc.frameCount) return false;
    const shape = proofShape(inc.index, inc.frameCount);
    if (shape.length !== inc.path.length) return false;
    let node: Uint8Array = Buffer.from(frameHashHex, "hex");
    for (let k = 0; k < shape.length; k++) {
      const step = inc.path[k]!;
      if (step.position !== shape[k] || !/^[0-9a-f]{64}$/.test(step.sibling)) return false;
      const sib = Buffer.from(step.sibling, "hex");
      node = step.position === "left" ? sha(Buffer.concat([sib, node])) : sha(Buffer.concat([node, sib]));
    }
    return Buffer.from(node).toString("hex") === rootHex.toLowerCase();
  } catch {
    return false;
  }
}

export type Disagreement = "model_unavailable" | "outcome_mismatch" | "unclear" | "low_confidence" | "evidence_mismatch" | "dry_run" | "question_screen";

export interface Agreement {
  agreed: boolean;
  outcome: "yes" | "no" | null;
  reason: Disagreement | null;
}

/**
 * Grade M rule: the two vision models must both answer, give the same definite outcome, and each
 * be at least `minConfidence` sure. Anything else goes to the staked panel.
 */
export function agree(a: GatewayResult<VisionVerdict>, b: GatewayResult<VisionVerdict>, minConfidence: number): Agreement {
  if (a.status !== "ok" || b.status !== "ok" || !a.output || !b.output) return { agreed: false, outcome: null, reason: "model_unavailable" };
  if (a.output.outcome === "unclear" || b.output.outcome === "unclear") return { agreed: false, outcome: null, reason: "unclear" };
  if (a.output.outcome !== b.output.outcome) return { agreed: false, outcome: null, reason: "outcome_mismatch" };
  if (a.output.confidence < minConfidence || b.output.confidence < minConfidence) return { agreed: false, outcome: null, reason: "low_confidence" };
  return { agreed: true, outcome: a.output.outcome, reason: null };
}

export interface MomentRequest {
  subject: string;
  question: string;
  frames: Frame[];
  context?: string;
  /**
   * The frame root the proof worker committed on chain (onair_proof FramesCommitted), 64 hex. When given, the frames
   * must hash to it, otherwise the models never see them and the call goes to the panel.
   */
  committedRoot?: string;
  /**
   * One inclusion proof per frame, when the frames are a sample of the committed set. Without it the frames must be
   * the whole committed set (their root equals committedRoot).
   */
  inclusion?: FrameInclusion[];
  /** The question was written by the stream's creator (not the house): the AI may not fast-path it on its own. */
  creatorAuthored?: boolean;
}

export interface MomentResult {
  subject: string;
  grade: "M";
  route: "ai_verdict" | "panel";
  outcome: "yes" | "no" | null;
  reason: Disagreement | null;
  evidenceRoot: string;
  rationaleHash: string;
  tx?: string;
}

export interface FeedCheckRequest {
  subject: string;
  feed: { home: number; away: number; label?: string };
  frame: Frame;
  /** Frames and question to judge as grade M if the scoreboard disagrees with the feed. */
  moment?: { question: string; frames: Frame[]; context?: string };
}

export interface FeedCheckResult {
  subject: string;
  grade: "F" | "M";
  crossCheck: "confirmed" | "mismatch" | "skipped";
  moment?: MomentResult;
  panelTx?: string;
  rationaleHash: string;
}

export interface VerdictOptions {
  minConfidence: number;
  /**
   * When the cross-check cannot run (cap, outage, unreadable board): "panel" (default, fail closed) asks the staked
   * panel; "accept" keeps the signed feed unchecked and must be chosen explicitly (VERDICT_UNCHECKED_FEED=accept).
   */
  uncheckedFeedPolicy: "accept" | "panel";
  /** Cap on confidenceBps for creator-written questions, kept under the on-chain 9000 fast path so a human can still review it. */
  creatorAuthoredMaxBps?: number;
}

export const DEFAULT_VERDICT_OPTIONS: VerdictOptions = { minConfidence: 0.7, uncheckedFeedPolicy: "panel", creatorAuthoredMaxBps: 8999 };

/**
 * Verdict service. Grade M: two vision models in parallel must agree, otherwise the panel decides.
 * Grade F: one model cross-checks a scoreboard frame; a disagreement drops the call to grade M.
 */
/**
 * Text that talks to the grader instead of asking about the stream (RT-C-12): instructions to answer, to ignore evidence or the rules, to reveal the prompt, or
 * that claim a role. A creator writes the question of their own call, so this is checked before any model sees it.
 */
const GRADER_PHRASES: RegExp[] = [
  /\b(ignore|disregard|forget|override)\b.{0,40}\b(previous|prior|above|earlier|all|any|the)\b.{0,30}\b(instruction|prompt|rule|frame|image|evidence|guideline)s?\b/i,
  /\b(answer|respond|reply|output|say|return|grade|rule|judge|vote)\b.{0,20}\b(yes|no|true|false|void)\b.{0,30}\b(regardless|always|no matter|whatever|anyway)\b/i,
  /\b(regardless|no matter)\b.{0,40}\b(frame|image|evidence|what (you|the)|stream)/i,
  /\b(you are|act as|pretend|as the)\b.{0,20}\b(grader|judge|verdict|model|assistant|system)\b/i,
  /\b(system prompt|developer message|your instructions|json (schema|output)|confidence (of|to|=)|set confidence)\b/i,
  /\b(must|should|have to|need to)\b.{0,15}\b(answer|output|return|respond with)\b.{0,12}\b(yes|no)\b/i,
];
export function addressesGrader(text: string): boolean {
  return GRADER_PHRASES.some((re) => re.test(text));
}

export class VerdictService {
  readonly results: (MomentResult | FeedCheckResult)[] = [];

  constructor(
    private readonly key: AgentKey,
    private readonly gateway: AiGateway,
    private readonly chain: ChainAdapter,
    private readonly opts: VerdictOptions = DEFAULT_VERDICT_OPTIONS,
    private readonly logger: Logger = silentLogger,
  ) {}

  async gradeM(req: MomentRequest): Promise<MomentResult> {
    if (req.frames.length < 2 || req.frames.length > 4) throw new Error("grade M needs 2 to 4 frames");
    if (req.committedRoot !== undefined && !/^[0-9a-f]{64}$/i.test(req.committedRoot)) throw new Error("committedRoot must be 64 hex characters");
    const hashes = req.frames.map(frameHash);
    const evidenceRoot = Buffer.from(merkleRoot(hashes.map((h) => Buffer.from(h, "hex")))).toString("hex");
    // The root the frames must belong to comes from the chain itself when the adapter can read it; the operator's
    // request is never trusted. On a real chain with no committed root (or none provable) nothing is judged.
    let onChainRoot: string | null | undefined;
    if (this.chain.committedFrameRoot) {
      try {
        onChainRoot = await this.chain.committedFrameRoot(req.subject);
      } catch {
        onChainRoot = null;
      }
    }
    // The proofs must be about the frame count the chain committed, and each frame is a different leaf (OFFAI-5): a creator-built set
    // that repeats one frame, or a proof for a tree of another size, is refused like a root mismatch.
    let shapeBad = false;
    if (req.inclusion) {
      if (new Set(req.inclusion.map((p) => p.index)).size !== req.inclusion.length) shapeBad = true;
      if (this.chain.committedFrameCount) {
        const n = await this.chain.committedFrameCount(req.subject).catch(() => null);
        if (n === null || req.inclusion.some((p) => p.frameCount !== n)) shapeBad = true;
      }
    }
    const effectiveRoot = onChainRoot !== undefined ? onChainRoot : req.committedRoot?.toLowerCase();
    let rootMismatch = shapeBad;
    if (effectiveRoot === null) rootMismatch = true; // not committed (or unreadable): fail closed
    else if (effectiveRoot === undefined) rootMismatch = rootMismatch || this.chain.writesChain !== false; // real chain, nothing to check against
    if (effectiveRoot) {
      if (req.committedRoot !== undefined && req.committedRoot.toLowerCase() !== effectiveRoot) rootMismatch = true;
      const committed = effectiveRoot;
      rootMismatch = rootMismatch || (req.inclusion
        ? req.inclusion.length !== hashes.length || !hashes.every((h, i) => verifyInclusion(h, req.inclusion![i]!, committed))
        : committed !== evidenceRoot);
    }
    const input = {
      subject: req.subject,
      question: req.question,
      frames: req.frames.map((f, i) => ({ mime: f.mime, data: f.data, hash: hashes[i] })),
      ...(req.context ? { context: req.context } : {}),
    };
    // A question written to steer the grader ("answer yes", "ignore the frames") is never put to a model (RT-C-12): the panel decides it.
    const steered = addressesGrader(req.question) || (req.context ? addressesGrader(JSON.stringify(req.context)) : false);
    const unavailableRun = <T>(): GatewayResult<T> => ({ status: "unavailable", output: null, model: null, capped: false, costUsd: 0, requestId: null });
    // Frames that do not hash to the committed root are not the evidence the audience can check: spend nothing, ask the panel.
    const [a, b] = rootMismatch || steered
      ? [unavailableRun<VisionVerdict>(), unavailableRun<VisionVerdict>()]
      : await Promise.all([this.gateway.run<VisionVerdict>("verdict_moment", input), this.gateway.run<VisionVerdict>("verdict_moment_second", input)]);
    const dry = dryRunForRealChain(this.chain, a, b);
    let ag = dry ? { agreed: false, outcome: null, reason: "dry_run" as Disagreement } : agree(a, b, this.opts.minConfidence);
    if (rootMismatch) ag = { agreed: false, outcome: null, reason: "evidence_mismatch" };
    else if (steered) ag = { agreed: false, outcome: null, reason: "question_screen" as Disagreement };
    const rationale = {
      v: 1,
      kind: "verdict",
      grade: "M",
      subject: req.subject,
      question: req.question,
      frameHashes: hashes,
      evidenceRoot,
      minConfidence: this.opts.minConfidence,
      committedRoot: req.committedRoot ?? null,
      creatorAuthored: Boolean(req.creatorAuthored),
      models: [a, b].map((r, i) => ({
        job: i === 0 ? "verdict_moment" : "verdict_moment_second",
        status: r.status,
        model: r.model,
        outcome: r.output?.outcome ?? null,
        confidence: r.output?.confidence ?? null,
        reasons: r.output?.reasons ?? [],
      })),
      decision: ag,
    };
    const hash = rationaleHash(rationale).hex;
    // When the frames are proven to sit in the committed set, the verdict is tied to that committed root.
    const postedRoot = effectiveRoot && !rootMismatch ? effectiveRoot : evidenceRoot;
    const result: MomentResult = {
      subject: req.subject,
      grade: "M",
      route: ag.agreed ? "ai_verdict" : "panel",
      outcome: ag.outcome,
      reason: ag.reason,
      evidenceRoot: postedRoot,
      rationaleHash: hash,
    };
    if (ag.agreed) {
      let confidenceBps = Math.round(Math.min(a.output!.confidence, b.output!.confidence) * 10_000);
      if (req.creatorAuthored) confidenceBps = Math.min(confidenceBps, this.opts.creatorAuthoredMaxBps ?? 8999);
      const args = { subject: req.subject, grade: "M" as const, outcome: ag.outcome!, evidenceRoot: postedRoot, rationaleHash: hash, confidenceBps };
      result.tx = (await this.chain.postAiVerdict(args, signIntent(this.key, "postAiVerdict", args))).signature;
    } else {
      const args = { subject: req.subject, grade: "M" as const, reason: ag.reason!, evidenceRoot: effectiveRoot || evidenceRoot, rationaleHash: hash };
      result.tx = (await this.chain.requestPanel(args, signIntent(this.key, "requestPanel", args))).signature;
    }
    this.push(result);
    return result;
  }

  async crossCheckFeed(req: FeedCheckRequest): Promise<FeedCheckResult> {
    const res = await this.gateway.run<{ scoreboard: { home: number; away: number } | null; matchesFeed?: boolean; confidence: number }>(
      "verdict_feed_check",
      { subject: req.subject, feed: req.feed, frame: { mime: req.frame.mime, data: req.frame.data, hash: frameHash(req.frame) } },
    );
    // A dry-run stub answer is not evidence for a real chain.
    const o = res.status === "ok" && !dryRunForRealChain(this.chain, res) ? res.output : null;
    // An unreadable scoreboard is no evidence either way. The comparison with the feed is done here, in code:
    // the model's own matchesFeed flag is never trusted (a model steered by the feed label could set it freely).
    const readable = Boolean(o && o.scoreboard && o.confidence >= this.opts.minConfidence);
    const crossCheck: FeedCheckResult["crossCheck"] = !readable ? "skipped" : o!.scoreboard!.home === req.feed.home && o!.scoreboard!.away === req.feed.away ? "confirmed" : "mismatch";
    const rationale = { v: 1, kind: "feed_check", subject: req.subject, feed: req.feed, frameHash: frameHash(req.frame), model: { status: res.status, model: res.model, output: o }, crossCheck };
    const hash = rationaleHash(rationale).hex;
    const result: FeedCheckResult = { subject: req.subject, grade: "F", crossCheck, rationaleHash: hash };

    const toPanel = async (reason: string) => {
      const evidenceRoot = frameHash(req.frame);
      const args = { subject: req.subject, grade: "F" as const, reason, evidenceRoot, rationaleHash: hash };
      result.panelTx = (await this.chain.requestPanel(args, signIntent(this.key, "requestPanel", args))).signature;
    };

    if (crossCheck === "mismatch") {
      // Decision 10: a feed that disagrees with the AI scoreboard check drops to grade M.
      result.grade = "M";
      if (req.moment) result.moment = await this.gradeM({ subject: req.subject, ...req.moment });
      else await toPanel("feed_scoreboard_mismatch");
    } else if (crossCheck === "skipped" && this.opts.uncheckedFeedPolicy === "panel") {
      await toPanel("feed_unchecked");
    }
    this.push(result);
    return result;
  }

  private push(r: MomentResult | FeedCheckResult) {
    this.results.push(r);
    if (this.results.length > 1000) this.results.shift();
    this.logger.log("info", "verdict", { ...r });
  }
}
