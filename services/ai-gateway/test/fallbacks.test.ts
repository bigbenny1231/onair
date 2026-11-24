import { describe, expect, it } from "vitest";
import { RefusalError } from "../src/providers/anthropic.js";
import { stubOutput } from "../src/providers/stub.js";
import { answer, coachInput, fastConfig, frame, makeGateway, realConfig, slow, usage } from "./helpers.js";

const guard = (label: string, cats = "None") => answer(`Safety: ${label}\nCategories: ${cats}`, { ...usage(), inputTokens: 40 });
const haikuSafe = answer({ verdict: "safe", categories: [] });

describe("chat moderation fallback chain", () => {
  it("shows a safe message from the local guard without calling Claude", async () => {
    const { gateway, providers } = makeGateway({ ollama: guard("Safe"), anthropic: haikuSafe });
    const r = await gateway.run("chat_moderation", { text: "what a save" });
    expect(r).toMatchObject({ status: "ok", model: "qwen3guard-0.6b", output: { verdict: "safe", action: "show" } });
    expect(providers.anthropic!.calls).toHaveLength(0);
    expect(providers.ollama!.calls[0]!.schema).toBeNull(); // guard runs in text mode
  });

  it("hides an unsafe message straight from the guard", async () => {
    const { gateway } = makeGateway({ ollama: guard("Unsafe", "Violent"), anthropic: haikuSafe });
    const r = await gateway.run("chat_moderation", { text: "x" });
    expect(r.output).toEqual({ verdict: "unsafe", categories: ["Violent"], action: "hide" });
  });

  it("escalates a Controversial result to Haiku", async () => {
    const { gateway, providers } = makeGateway({ ollama: guard("Controversial", "Politically Sensitive Topics"), anthropic: haikuSafe });
    const r = await gateway.run("chat_moderation", { text: "the vote was rigged" });
    expect(r.attempts.map((a) => a.outcome)).toEqual(["escalated", "ok"]);
    expect(r).toMatchObject({ model: "haiku-5-5", output: { action: "show" } });
    expect(providers.anthropic!.calls[0]!.userText).toContain("<data");
  });

  // OFFAI-1: a guard that is merely down or slow holds the line; only a guard that answered
  // "controversial" unlocks the paid second look, so an outage cannot bill every public chat line.
  it("holds (and does not pay Haiku) when the local model is slower than its 20 s timeout (scaled)", async () => {
    const cfg = fastConfig(0.01); // 20 s -> 200 ms local timeout, 300 ms job deadline
    const { gateway } = makeGateway({ config: cfg, ollama: slow(5_000), anthropic: haikuSafe });
    const t0 = Date.now();
    const r = await gateway.run("chat_moderation", { text: "nice" });
    const ms = Date.now() - t0;
    expect(r.attempts[0]).toMatchObject({ model: "qwen3guard-0.6b", outcome: "timeout" });
    expect(r).toMatchObject({ status: "held", output: { action: "hold" } });
    expect(ms).toBeGreaterThanOrEqual(190);
    expect(ms).toBeLessThan(1000);
  });

  it("holds when the local model errors or answers garbage, without calling Haiku", async () => {
    const down = makeGateway({ ollama: () => Promise.reject(new Error("connect ECONNREFUSED")), anthropic: haikuSafe });
    expect((await down.gateway.run("chat_moderation", { text: "a" })).attempts.map((a) => a.outcome)).toEqual(["error", "unconfigured"]);
    expect(down.providers.anthropic!.calls).toHaveLength(0);
    const garbage = makeGateway({ ollama: answer("I think this is fine"), anthropic: haikuSafe });
    expect((await garbage.gateway.run("chat_moderation", { text: "a" })).attempts.map((a) => a.outcome)).toEqual(["invalid_output", "unconfigured"]);
  });

  it("holds the message for review when the cap is spent and Haiku would be needed", async () => {
    const { gateway, providers } = makeGateway({ ollama: guard("Controversial"), anthropic: haikuSafe, capUsd: 0 });
    const r = await gateway.run("chat_moderation", { text: "hmm" });
    expect(r).toMatchObject({ status: "held", capped: true, output: { action: "hold" } });
    expect(providers.anthropic!.calls).toHaveLength(0);
  });

  it("still screens chat locally at the cap", async () => {
    const { gateway } = makeGateway({ ollama: guard("Safe"), anthropic: haikuSafe, capUsd: 0 });
    expect((await gateway.run("chat_moderation", { text: "gg" })).output).toMatchObject({ action: "show" });
  });

  it("holds when the local model times out at the cap", async () => {
    const { gateway } = makeGateway({ config: fastConfig(0.01), ollama: slow(5000), anthropic: haikuSafe, capUsd: 0 });
    const r = await gateway.run("chat_moderation", { text: "gg" });
    expect(r).toMatchObject({ status: "held", output: { action: "hold" } });
  });
});

describe("deadlines", () => {
  it("gives a scripted coach card inside the real 2 s coach deadline when Haiku is slow", async () => {
    const cfg = realConfig();
    const { gateway } = makeGateway({ config: cfg, anthropic: slow(5_000) });
    const t0 = Date.now();
    const r = await gateway.run("coach_pick", coachInput);
    const ms = Date.now() - t0;
    expect(r.status).toBe("scripted");
    expect(coachInput.cards).toContain((r.output as any).card);
    expect(ms).toBeGreaterThanOrEqual(1950);
    expect(ms).toBeLessThan(2400);
    // Deterministic: a replay of the same window picks the same card.
    const again = await makeGateway({ config: cfg, anthropic: () => Promise.reject(new Error("down")) }).gateway.run("coach_pick", coachInput);
    expect(again.output).toEqual(r.output);
  });

  it("cannot be held past its deadline by a provider that ignores abort", async () => {
    const { gateway } = makeGateway({ anthropic: () => new Promise(() => {}) }); // never settles
    const t0 = Date.now();
    const r = await gateway.run("coach_pick", coachInput); // scaled deadline 20 ms
    expect(r.status).toBe("scripted");
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("lets a caller tighten but not extend the deadline", async () => {
    const cfg = realConfig();
    const { gateway } = makeGateway({ config: cfg, anthropic: slow(1_000) });
    const t0 = Date.now();
    const r = await gateway.run("question_check", { question: "Goal in the next 30 s?", kind: "call" }, { deadlineMs: 100 });
    expect(r.status).toBe("held");
    expect(Date.now() - t0).toBeLessThan(600);
  });

  it("gives a coach pick when Haiku answers in time", async () => {
    const { gateway } = makeGateway({ config: realConfig(), anthropic: slow(50) });
    const r = await gateway.run("coach_pick", coachInput);
    expect(r).toMatchObject({ status: "ok", model: "haiku-5-5" });
  });
});

describe("cap and failure policies per job", () => {
  it("host lines read templates at the cap after the local model fails", async () => {
    const { gateway } = makeGateway({ ollama: () => Promise.reject(new Error("oom")), anthropic: answer({}), capUsd: 0 });
    const r = await gateway.run("host_lines", { packId: "p", questionId: "q", prompt: "Is the next price higher than $48?" });
    expect(r.status).toBe("template");
    expect((r.output as any).intro).toContain("$48");
  });

  it("skips a local model switched off with none and goes straight to Haiku", async () => {
    const config = fastConfig(0.01, { GEMINI_VISION_MODEL: "g", OLLAMA_HOST_MODEL: "none" });
    expect(config.models["gemma4-e2b"]!.id).toBeNull();
    const lines = { intro: "Next: $48?", higher: "Higher!", lower: "Lower!" };
    const { gateway, providers } = makeGateway({ config, ollama: answer({}), anthropic: answer(lines) });
    const r = await gateway.run("host_lines", { packId: "p", questionId: "q", prompt: "Is the next price higher than $48?" });
    expect(r).toMatchObject({ status: "ok", model: "haiku-5-5", output: lines });
    expect(providers.ollama!.calls).toHaveLength(0);
  });

  it("coach picks turn scripted at the cap", async () => {
    const { gateway, providers } = makeGateway({ anthropic: answer({ card: "press", reason: "x" }), capUsd: 0 });
    const r = await gateway.run("coach_pick", coachInput);
    expect(r).toMatchObject({ status: "scripted", capped: true });
    expect(providers.anthropic!.calls).toHaveLength(0);
  });

  it("headline chess goes engine-only at the cap", async () => {
    const { gateway } = makeGateway({ anthropic: answer({}), capUsd: 0 });
    const r = await gateway.run("headline_chess", { gameId: "g", fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", side: "white", legalMoves: ["e4", "d4"] });
    expect(r).toMatchObject({ status: "engine_only", output: null });
  });

  it("vault reviews are denied, never approved, without a model answer", async () => {
    const capped = await makeGateway({ anthropic: answer({ approve: true, reasons: ["ok"], riskFlags: [] }), capUsd: 0 }).gateway.run("vault_review", vaultInput);
    expect(capped).toMatchObject({ status: "denied", output: { approve: false } });
    const refused = await makeGateway({
      anthropic: () => Promise.reject(Object.assign(new RefusalError("no"), { usage: usage(500, 0) })),
    }).gateway.run("vault_review", vaultInput);
    expect(refused).toMatchObject({ status: "denied", output: { approve: false } });
    expect(refused.attempts[0]!.outcome).toBe("refusal");
    expect(refused.costUsd).toBeCloseTo((500 * 2) / 1e6, 9);
  });

  it("rejects a model output that contradicts itself or the schema", async () => {
    const r = await makeGateway({ anthropic: answer({ approve: true, reasons: ["fine"], riskFlags: ["exceeds_policy"] }) }).gateway.run("vault_review", vaultInput);
    expect(r).toMatchObject({ status: "denied" });
    expect(r.attempts[0]).toMatchObject({ outcome: "invalid_output" });
    const badCard = await makeGateway({ anthropic: answer({ card: "teleport", reason: "x" }) }).gateway.run("coach_pick", coachInput);
    expect(badCard.status).toBe("scripted");
    expect(badCard.attempts[0]!.detail).toMatch(/not one of the offered cards/);
  });

  it("sends grade M to the panel when the second vision model is not configured", async () => {
    const cfg = fastConfig(0.01, {}); // GEMINI_VISION_MODEL unset
    const r = await makeGateway({ config: cfg, gemini: answer({}) }).gateway.run("verdict_moment_second", { subject: "s", question: "Goal?", frames: [frame(1), frame(2)] });
    expect(r).toMatchObject({ status: "panel", capped: false });
    expect(r.attempts[0]!.outcome).toBe("unconfigured");
  });

  it("treats a missing provider key as unconfigured and applies the job policy", async () => {
    const { gateway } = makeGateway({}); // no providers at all
    const r = await gateway.run("question_check", { question: "Goal?", kind: "call" });
    expect(r).toMatchObject({ status: "held", capped: false });
  });

  it("uses the dry-run stub shapes as valid outputs for every job", async () => {
    const { gateway } = makeGateway({ anthropic: (req) => answer(stubOutput(req.job, req.input, "anthropic"))(req) });
    const r = await gateway.run("vault_review", vaultInput);
    expect(r).toMatchObject({ status: "ok", output: { approve: true } });
  });
});

export const vaultInput = {
  vault: { kind: "oracle", mode: "play" },
  move: { action: "deposit_liquidity", amount: "250000000", params: { market: "M1" } },
  policy: { maxMoveBps: 1000 },
  snapshot: { free: "5000000000" },
  reasonCodes: ["depth_below_target"],
  metrics: { snapshotAgeS: 3 },
};
