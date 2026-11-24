import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estimateCost } from "../src/gateway.js";
import { costOf, Ledger, monthKey } from "../src/ledger.js";
import { stubOutput } from "../src/providers/stub.js";
import { coachInput, fastConfig, makeGateway, realConfig, slow, type Handler } from "./helpers.js";

const cfg = realConfig();
const haiku = cfg.models["haiku-5-5"]!.price;
const sonnet = cfg.models["sonnet-5-5"]!.price;

describe("pricing", () => {
  it("prices Haiku 5.5 at $0.10 in, $0.50 out, $0.01 cache read per million", () => {
    // Per-million rates, measured on prompts under the 100K long-context threshold.
    expect(costOf(haiku, { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(0.01, 10);
    expect(costOf(haiku, { inputTokens: 0, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(0.5, 10);
    expect(costOf(haiku, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 100_000, cacheWriteTokens: 0 })).toBeCloseTo(0.001, 10);
  });

  it("prices Sonnet 5.5 at $2 in and $10 out per million", () => {
    expect(costOf(sonnet, { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(0.007, 10);
  });

  it("applies Haiku's long-context rate above 100K prompt tokens", () => {
    expect(costOf(haiku, { inputTokens: 150_000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBeCloseTo(0.075 + 0.0025, 10);
  });

  it("matches the plan's coach estimate: a cached coach call costs about $0.0001", () => {
    // ~900 cached prompt tokens, ~150 fresh, ~40 out.
    const c = costOf(haiku, { inputTokens: 150, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 0 });
    expect(c).toBeLessThan(0.0001);
    // Two coaches, one pick per ~48 s window, 30 days: about 108K calls a month.
    expect(c * 2 * (30 * 86400) / 48).toBeLessThan(7.5);
  });

  it("estimates a worst case above the real cost", () => {
    const est = estimateCost(haiku, 2000, 0, 120);
    expect(est).toBeGreaterThan(costOf(haiku, { inputTokens: 600, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 }));
  });
});

describe("ledger and the hard monthly cap", () => {
  it("refuses a reservation that would cross the cap, counting open reservations", () => {
    const l = new Ledger(1, null);
    const a = l.reserve(0.6)!;
    expect(a).not.toBeNull();
    expect(l.reserve(0.5)).toBeNull(); // 0.6 open + 0.5 > 1
    l.record({ requestId: "r", job: "coach_pick", model: "haiku-5-5", provider: "anthropic", outcome: "ok", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1, estimated: false, latencyMs: 1 }, a);
    expect(l.spentUsd()).toBeCloseTo(0.1);
    expect(l.reservedUsd()).toBe(0);
    expect(l.reserve(0.85)).not.toBeNull();
  });

  it("never lets concurrent calls overshoot the cap", async () => {
    const perCall = estimateCost(haiku, 1500, 0, 120); // rough size of one coach call
    const cap = perCall * 10.5;
    const handler: Handler = slow(30, (req) => JSON.stringify(stubOutput(req.job, req.input, "anthropic")));
    const { gateway, ledger } = makeGateway({ config: fastConfig(1), anthropic: handler, capUsd: cap });
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => gateway.run("coach_pick", { ...coachInput, window: i })));
    const ok = results.filter((r) => r.status === "ok").length;
    const scripted = results.filter((r) => r.status === "scripted" && r.capped).length;
    expect(ok + scripted).toBe(40);
    expect(ok).toBeGreaterThan(0);
    expect(scripted).toBeGreaterThan(0);
    expect(ledger.spentUsd()).toBeLessThanOrEqual(cap);
    expect(ledger.reservedUsd()).toBe(0);
  });

  it("charges the full reservation for a paid call that timed out", async () => {
    const { gateway, ledger } = makeGateway({ anthropic: slow(5000) });
    const r = await gateway.run("coach_pick", coachInput);
    expect(r.status).toBe("scripted");
    const e = ledger.entriesFor("coach_pick")[0]!;
    expect(e).toMatchObject({ outcome: "timeout", estimated: true });
    expect(e.costUsd).toBeGreaterThan(0);
    expect(ledger.spentUsd()).toBeCloseTo(e.costUsd, 12);
  });

  it("does not charge a request that failed before generation", async () => {
    const { gateway, ledger } = makeGateway({ anthropic: () => Promise.reject(new Error("HTTP 529")) });
    await gateway.run("coach_pick", coachInput);
    expect(ledger.spentUsd()).toBe(0);
    expect(ledger.reservedUsd()).toBe(0);
  });

  it("records local calls at $0 with their speed", async () => {
    const { gateway, ledger } = makeGateway({
      ollama: () => ({ text: "Safety: Safe\nCategories: None", usage: { inputTokens: 30, outputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0 }, tokensPerSecond: 21.5 }),
    });
    await gateway.run("chat_moderation", { text: "gg" });
    expect(ledger.entriesFor("chat_moderation")[0]).toMatchObject({ costUsd: 0, tokensPerSecond: 21.5, provider: "ollama" });
  });

  it("resets at the start of a new UTC month", () => {
    let now = new Date("2026-11-30T23:59:00Z");
    const l = new Ledger(1, null, () => now);
    l.record({ requestId: "r", job: "vault_review", model: "sonnet-5-5", provider: "anthropic", outcome: "ok", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.99, estimated: false, latencyMs: 1 });
    expect(l.reserve(0.05)).toBeNull();
    now = new Date("2026-12-01T00:00:01Z");
    expect(l.spentUsd()).toBe(0);
    expect(l.reserve(0.05)).not.toBeNull();
    expect(monthKey(now)).toBe("2026-12");
  });

  it("survives a restart: this month's real rows from the ledger file count toward the cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    const path = join(dir, "usage.jsonl");
    const now = () => new Date("2026-11-24T10:00:00Z");
    const a = new Ledger(30, path, now);
    a.record({ requestId: "1", job: "vault_review", model: "sonnet-5-5", provider: "anthropic", outcome: "ok", inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 4.5, estimated: false, latencyMs: 10 });
    // A row from last month, a dry-run row and a torn line must not count.
    writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify({ month: "2026-10", costUsd: 100, dryRun: false }) + "\n" + JSON.stringify({ month: "2026-11", costUsd: 7, dryRun: true }) + "\n" + '{"month":"2026-11","cos');
    const b = new Ledger(30, path, now);
    expect(b.spentUsd()).toBeCloseTo(4.5);
    expect(b.summary()).toMatchObject({ capUsd: 30, calls: 1, remainingUsd: 25.5 });
  });

  it("reports usage by job and model", async () => {
    const { gateway, ledger } = makeGateway({ anthropic: (req) => ({ text: JSON.stringify(stubOutput(req.job, req.input, "anthropic")), usage: { inputTokens: 200, outputTokens: 30, cacheReadTokens: 800, cacheWriteTokens: 0 } }) });
    await gateway.run("coach_pick", coachInput);
    await gateway.run("coach_pick", { ...coachInput, window: 8 });
    const s = ledger.summary();
    expect(s.byJob.coach_pick).toMatchObject({ calls: 2 });
    expect(s.byModel["haiku-5-5"]).toMatchObject({ calls: 2, cacheReadTokens: 1600 });
    expect(s.spentUsd).toBeCloseTo(2 * costOf(haiku, { inputTokens: 200, outputTokens: 30, cacheReadTokens: 800, cacheWriteTokens: 0 }), 6);
  });
});
