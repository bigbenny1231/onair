import { createHash } from "node:crypto";
import { rationaleHash } from "../canonical.js";
import { signIntent, type ChainAdapter } from "../chain/adapter.js";
import type { AiGateway, GatewayResult } from "../gateway-client.js";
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

export type Disagreement = "model_unavailable" | "outcome_mismatch" | "unclear" | "low_confidence";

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
  /** When the cross-check model is unavailable (cap or outage): keep the signed feed, or ask the panel. */
  uncheckedFeedPolicy: "accept" | "panel";
}

/**
 * Verdict service. Grade M: two vision models in parallel must agree, otherwise the panel decides.
 * Grade F: one model cross-checks a scoreboard frame; a disagreement drops the call to grade M.
 */
export class VerdictService {
  readonly results: (MomentResult | FeedCheckResult)[] = [];

  constructor(
    private readonly key: AgentKey,
    private readonly gateway: AiGateway,
    private readonly chain: ChainAdapter,
    private readonly opts: VerdictOptions = { minConfidence: 0.7, uncheckedFeedPolicy: "accept" },
    private readonly logger: Logger = silentLogger,
  ) {}

  async gradeM(req: MomentRequest): Promise<MomentResult> {
    if (req.frames.length < 2 || req.frames.length > 4) throw new Error("grade M needs 2 to 4 frames");
    const hashes = req.frames.map(frameHash);
    const evidenceRoot = Buffer.from(merkleRoot(hashes.map((h) => Buffer.from(h, "hex")))).toString("hex");
    const input = {
      subject: req.subject,
      question: req.question,
      frames: req.frames.map((f, i) => ({ mime: f.mime, data: f.data, hash: hashes[i] })),
      ...(req.context ? { context: req.context } : {}),
    };
    const [a, b] = await Promise.all([
      this.gateway.run<VisionVerdict>("verdict_moment", input),
      this.gateway.run<VisionVerdict>("verdict_moment_second", input),
    ]);
    const ag = agree(a, b, this.opts.minConfidence);
    const rationale = {
      v: 1,
      kind: "verdict",
      grade: "M",
      subject: req.subject,
      question: req.question,
      frameHashes: hashes,
      evidenceRoot,
      minConfidence: this.opts.minConfidence,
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
    const result: MomentResult = {
      subject: req.subject,
      grade: "M",
      route: ag.agreed ? "ai_verdict" : "panel",
      outcome: ag.outcome,
      reason: ag.reason,
      evidenceRoot,
      rationaleHash: hash,
    };
    if (ag.agreed) {
      const confidenceBps = Math.round(Math.min(a.output!.confidence, b.output!.confidence) * 10_000);
      const args = { subject: req.subject, grade: "M" as const, outcome: ag.outcome!, evidenceRoot, rationaleHash: hash, confidenceBps };
      result.tx = (await this.chain.postAiVerdict(args, signIntent(this.key, "postAiVerdict", args))).signature;
    } else {
      const args = { subject: req.subject, grade: "M" as const, reason: ag.reason!, evidenceRoot, rationaleHash: hash };
      result.tx = (await this.chain.requestPanel(args, signIntent(this.key, "requestPanel", args))).signature;
    }
    this.push(result);
    return result;
  }

  async crossCheckFeed(req: FeedCheckRequest): Promise<FeedCheckResult> {
    const res = await this.gateway.run<{ scoreboard: { home: number; away: number } | null; matchesFeed: boolean; confidence: number }>(
      "verdict_feed_check",
      { subject: req.subject, feed: req.feed, frame: { mime: req.frame.mime, data: req.frame.data, hash: frameHash(req.frame) } },
    );
    const o = res.status === "ok" ? res.output : null;
    // An unreadable scoreboard is no evidence either way.
    const readable = Boolean(o && o.scoreboard && o.confidence >= this.opts.minConfidence);
    const crossCheck: FeedCheckResult["crossCheck"] = !readable ? "skipped" : o!.matchesFeed ? "confirmed" : "mismatch";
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
