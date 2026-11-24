import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyIntent } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import type { GatewayResult } from "../src/gateway-client.js";
import { AgentKey } from "../src/keys.js";
import { agree, frameHash, merkleRoot, VerdictService, type VisionVerdict } from "../src/verdict/service.js";
import { FakeGateway, frame } from "./helpers.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
const r = (outcome: VisionVerdict["outcome"], confidence = 0.9, status: GatewayResult<VisionVerdict>["status"] = "ok"): GatewayResult<VisionVerdict> => ({
  status,
  output: status === "ok" ? { outcome, confidence, reasons: [] } : null,
  model: status === "ok" ? "m" : null,
  capped: false,
  costUsd: 0,
  requestId: null,
});
const frames = [frame("f1"), frame("f2"), frame("f3")];

describe("agreement rule for grade M", () => {
  it.each([
    [r("yes"), r("yes"), { agreed: true, outcome: "yes", reason: null }],
    [r("no"), r("no"), { agreed: true, outcome: "no", reason: null }],
    [r("yes"), r("no"), { agreed: false, outcome: null, reason: "outcome_mismatch" }],
    [r("yes"), r("unclear"), { agreed: false, outcome: null, reason: "unclear" }],
    [r("yes", 0.95), r("yes", 0.6), { agreed: false, outcome: null, reason: "low_confidence" }],
    [r("yes"), r("yes", 0, "unavailable"), { agreed: false, outcome: null, reason: "model_unavailable" }],
    [r("yes", 0, "panel"), r("yes"), { agreed: false, outcome: null, reason: "model_unavailable" }],
  ])("%#", (a, b, want) => expect(agree(a, b, 0.7)).toEqual(want));
});

describe("frame Merkle root", () => {
  it("matches sha256 pairs with the odd node carried up", () => {
    const [a, b, c] = ["a", "b", "c"].map((s) => sha(Buffer.from(s)));
    expect(Buffer.from(merkleRoot([a!])).toString("hex")).toBe(a!.toString("hex"));
    expect(Buffer.from(merkleRoot([a!, b!])).toString("hex")).toBe(sha(Buffer.concat([a!, b!])).toString("hex"));
    expect(Buffer.from(merkleRoot([a!, b!, c!])).toString("hex")).toBe(sha(Buffer.concat([sha(Buffer.concat([a!, b!])), c!])).toString("hex"));
    expect(frameHash(frame("f1"))).toBe(sha(Buffer.from("f1")).toString("hex"));
  });
});

describe("verdict service", () => {
  const mk = (answers: ConstructorParameters<typeof FakeGateway>[0], opts?: any) => {
    const chain = new LoggingChainAdapter();
    const gw = new FakeGateway(answers);
    return { chain, gw, svc: new VerdictService(AgentKey.generate(), gw, chain, opts) };
  };
  const yes = { output: { outcome: "yes", confidence: 0.9, reasons: ["Ball crosses the line."] } };
  const no = { output: { outcome: "no", confidence: 0.9, reasons: ["Ball stops short."] } };

  it("posts the AI verdict when both models agree, with the frame root and a signed intent", async () => {
    const { chain, gw, svc } = mk({ verdict_moment: yes, verdict_moment_second: yes });
    const res = await svc.gradeM({ subject: "call:c1", question: "Did Red score?", frames });
    expect(gw.jobs().sort()).toEqual(["verdict_moment", "verdict_moment_second"]);
    expect(gw.calls[0]!.input.frames[0].hash).toBe(frameHash(frames[0]!));
    expect(res).toMatchObject({ route: "ai_verdict", outcome: "yes", reason: null });
    expect(res.evidenceRoot).toBe(Buffer.from(merkleRoot(frames.map((f) => Buffer.from(frameHash(f), "hex")))).toString("hex"));
    const rec = chain.of("postAiVerdict")[0]!;
    expect(rec.args).toEqual({ subject: "call:c1", grade: "M", outcome: "yes", evidenceRoot: res.evidenceRoot, rationaleHash: res.rationaleHash, confidenceBps: 9000 });
    expect(verifyIntent(rec.intent, "postAiVerdict", rec.args)).toBe(true);
    expect(chain.of("requestPanel")).toHaveLength(0);
  });

  it("asks the panel when the models disagree or the second model is missing", async () => {
    const d = mk({ verdict_moment: yes, verdict_moment_second: no });
    expect(await d.svc.gradeM({ subject: "s", question: "q?", frames })).toMatchObject({ route: "panel", reason: "outcome_mismatch" });
    expect(d.chain.of("requestPanel")[0]!.args).toMatchObject({ grade: "M", reason: "outcome_mismatch" });
    expect(d.chain.of("postAiVerdict")).toHaveLength(0);
    const m = mk({ verdict_moment: yes }); // no Gemini model configured
    expect(await m.svc.gradeM({ subject: "s", question: "q?", frames })).toMatchObject({ route: "panel", reason: "model_unavailable" });
  });

  it("rejects too few or too many frames", async () => {
    const { svc } = mk({});
    await expect(svc.gradeM({ subject: "s", question: "q?", frames: [frame("x")] })).rejects.toThrow(/2 to 4/);
  });

  const feed = { subject: "match:9", feed: { home: 2, away: 1 }, frame: frame("board") };
  const board = (matchesFeed: boolean, confidence = 0.9, scoreboard: any = { home: 2, away: matchesFeed ? 1 : 2 }) => ({ output: { scoreboard, matchesFeed, confidence } });

  it("grade F: a matching scoreboard confirms the feed and writes nothing", async () => {
    const { chain, svc } = mk({ verdict_feed_check: board(true) });
    expect(await svc.crossCheckFeed(feed)).toMatchObject({ grade: "F", crossCheck: "confirmed" });
    expect(chain.records).toHaveLength(0);
  });

  it("grade F: a mismatch drops to grade M, judged on the moment frames if given, else the panel", async () => {
    const withMoment = mk({ verdict_feed_check: board(false), verdict_moment: yes, verdict_moment_second: yes });
    const a = await withMoment.svc.crossCheckFeed({ ...feed, moment: { question: "Did Away score?", frames } });
    expect(a).toMatchObject({ grade: "M", crossCheck: "mismatch", moment: { route: "ai_verdict", outcome: "yes" } });
    const without = mk({ verdict_feed_check: board(false) });
    const b = await without.svc.crossCheckFeed(feed);
    expect(b).toMatchObject({ grade: "M", crossCheck: "mismatch" });
    expect(without.chain.of("requestPanel")[0]!.args).toMatchObject({ grade: "F", reason: "feed_scoreboard_mismatch", evidenceRoot: frameHash(feed.frame) });
  });

  it("grade F: an unreadable board or a capped model skips the check; the policy decides", async () => {
    // "accept" is an explicit opt-in now; the default fails closed to the panel (OFFAI-2).
    const unreadable = mk({ verdict_feed_check: board(true, 0.3) }, { minConfidence: 0.7, uncheckedFeedPolicy: "accept" });
    expect((await unreadable.svc.crossCheckFeed(feed)).crossCheck).toBe("skipped");
    expect(unreadable.chain.records).toHaveLength(0);
    const dflt = mk({ verdict_feed_check: board(true, 0.3) });
    await dflt.svc.crossCheckFeed(feed);
    expect(dflt.chain.of("requestPanel")).toHaveLength(1);
    const strict = mk({ verdict_feed_check: { status: "panel" } }, { minConfidence: 0.7, uncheckedFeedPolicy: "panel" });
    const s = await strict.svc.crossCheckFeed(feed);
    expect(s.crossCheck).toBe("skipped");
    expect(strict.chain.of("requestPanel")[0]!.args).toMatchObject({ reason: "feed_unchecked" });
  });
});
