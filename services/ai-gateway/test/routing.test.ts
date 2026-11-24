import { describe, expect, it } from "vitest";
import { activeRoute, ConfigError, isJudgingWeek, parseConfig } from "../src/config.js";
import type { JobName, RoutesConfig } from "../src/types.js";
import { answer, coachInput, frame, makeGateway, realConfig } from "./helpers.js";
import { stubOutput } from "../src/providers/stub.js";

const ORDINARY_DAY = new Date("2026-11-24T12:00:00Z");
const JUDGING_DAY = new Date("2026-12-03T12:00:00Z");

describe("routing table (config/routes.json)", () => {
  const cfg = realConfig();
  const primary = (job: JobName, now = ORDINARY_DAY) => {
    const step = activeRoute(cfg, job, now).steps[0]!;
    return { alias: step.model, id: cfg.models[step.model]!.id, provider: cfg.models[step.model]!.provider, step };
  };

  it("sends chat moderation and host lines to the local models", () => {
    expect(primary("chat_moderation")).toMatchObject({ provider: "ollama", alias: "qwen3guard-0.6b" });
    expect(primary("chat_moderation").id).toContain("Qwen3Guard-Gen-0.6B");
    expect(primary("host_lines")).toMatchObject({ provider: "ollama", id: "gemma4:e2b" });
  });

  it("gives every local step a 20 s timeout and a Haiku fallback", () => {
    for (const job of ["chat_moderation", "host_lines"] as const) {
      const steps = activeRoute(cfg, job, ORDINARY_DAY).steps;
      expect(steps[0]!.timeoutMs).toBe(20_000);
      expect(cfg.models[steps[1]!.model]!.id).toBe("claude-haiku-5-5");
    }
    expect(cfg.raw.jobs.chat_moderation.escalateWhen).toEqual({ field: "verdict", equals: "controversial" });
  });

  it("sends coach picks, question checks, coin screening and headline chess to Haiku 5.5", () => {
    for (const job of ["coach_pick", "question_check", "coin_screening", "headline_chess"] as const) {
      expect(primary(job)).toMatchObject({ provider: "anthropic", id: "claude-haiku-5-5" });
      expect(primary(job).step.thinking).toBe("off");
    }
    expect(cfg.raw.jobs.coach_pick.deadlineMs).toBe(2000);
  });

  it("moves headline chess to Sonnet 5.5 at low effort in judging week", () => {
    expect(isJudgingWeek(cfg, ORDINARY_DAY)).toBe(false);
    expect(isJudgingWeek(cfg, JUDGING_DAY)).toBe(true);
    expect(primary("headline_chess", JUDGING_DAY)).toMatchObject({ id: "claude-sonnet-5-5" });
    expect(primary("headline_chess", JUDGING_DAY).step.effort).toBe("low");
    // Nothing else changes in judging week.
    expect(primary("coach_pick", JUDGING_DAY).id).toBe("claude-haiku-5-5");
  });

  it("forces judging week on or off from GATEWAY_JUDGING_WEEK", () => {
    const on = parseConfig(cfg.raw, { GATEWAY_JUDGING_WEEK: "on" });
    expect(activeRoute(on, "headline_chess", ORDINARY_DAY).steps[0]!.model).toBe("sonnet-5-5");
    const off = parseConfig(cfg.raw, { GATEWAY_JUDGING_WEEK: "off" });
    expect(activeRoute(off, "headline_chess", JUDGING_DAY).steps[0]!.model).toBe("haiku-5-5");
  });

  it("keeps vault reviews and verdicts on Claude Sonnet 5.5 at low effort", () => {
    for (const job of ["vault_review", "verdict_moment"] as const) {
      expect(primary(job)).toMatchObject({ provider: "anthropic", id: "claude-sonnet-5-5" });
      expect(primary(job).step.effort).toBe("low");
    }
    expect(primary("verdict_moment_second").provider).toBe("gemini");
  });

  it("leaves the Gemini model unset by default and reads it from GEMINI_VISION_MODEL", () => {
    expect(parseConfig(cfg.raw, {}).models["gemini-vision"]!.id).toBeNull();
    expect(parseConfig(cfg.raw, { GEMINI_VISION_MODEL: "gemini-x" }).models["gemini-vision"]!.id).toBe("gemini-x");
  });

  it("refuses a config that routes a money or verdict job to a local model", () => {
    for (const job of ["vault_review", "verdict_moment", "verdict_feed_check"] as const) {
      const raw = structuredClone(cfg.raw) as RoutesConfig;
      raw.jobs[job].steps = [{ model: "gemma4-e2b" }];
      delete (raw.jobs[job] as any).neverLocal;
      expect(() => parseConfig(raw, {})).toThrow(ConfigError);
    }
  });

  it("refuses unknown aliases, unknown jobs and missing jobs", () => {
    const bad1 = structuredClone(cfg.raw) as RoutesConfig;
    bad1.jobs.coach_pick.steps = [{ model: "gpt-nope" }];
    expect(() => parseConfig(bad1, {})).toThrow(/unknown model alias/);
    const bad2 = structuredClone(cfg.raw) as any;
    bad2.jobs.surprise = bad2.jobs.coach_pick;
    expect(() => parseConfig(bad2, {})).toThrow(/unknown job/);
    const bad3 = structuredClone(cfg.raw) as any;
    delete bad3.jobs.host_lines;
    expect(() => parseConfig(bad3, {})).toThrow(/no route/);
  });

  it("reads the cap from config, overridable by GATEWAY_MONTHLY_CAP_USD", () => {
    expect(cfg.monthlyCapUsd).toBe(30);
    expect(parseConfig(cfg.raw, { GATEWAY_MONTHLY_CAP_USD: "12.5" }).monthlyCapUsd).toBe(12.5);
  });

  it("dispatches each job to the provider its route names", async () => {
    const { gateway, providers } = makeGateway({
      anthropic: (req) => answer(stubOutput(req.job, req.input, "anthropic"))(req),
      ollama: (req) => answer(stubOutput(req.job, req.input, "ollama"))(req),
      gemini: (req) => answer(stubOutput(req.job, req.input, "gemini"))(req),
      now: () => ORDINARY_DAY,
    });
    const host = await gateway.run("host_lines", { packId: "p", questionId: "q", prompt: "Is the next city bigger than Denver?" });
    expect(host).toMatchObject({ status: "ok", provider: "ollama", model: "gemma4-e2b" });
    const coach = await gateway.run("coach_pick", coachInput);
    expect(coach).toMatchObject({ status: "ok", provider: "anthropic", model: "haiku-5-5" });
    const second = await gateway.run("verdict_moment_second", { subject: "s", question: "Goal?", frames: [frame(1), frame(2)] });
    expect(second).toMatchObject({ status: "ok", provider: "gemini" });
    expect(providers.gemini!.calls[0]!.images).toHaveLength(2);
    expect(providers.ollama!.calls).toHaveLength(1);
    expect(providers.anthropic!.calls).toHaveLength(1);
  });

  it("rejects bad input and unknown jobs before any model is called", async () => {
    const { gateway, providers } = makeGateway({ anthropic: answer({}) });
    await expect(gateway.run("coach_pick", { matchId: "m" })).rejects.toThrow(/invalid input/);
    await expect(gateway.run("make_money", {})).rejects.toThrow(/unknown job/);
    expect(providers.anthropic!.calls).toHaveLength(0);
  });
});
