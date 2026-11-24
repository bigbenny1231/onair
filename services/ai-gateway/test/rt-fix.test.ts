import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger.js";
import { answer, fastConfig, makeGateway, usage, type Handler } from "./helpers.js";

const guard = (label: string): Handler => answer(`Safety: ${label}\nCategories: None`, { ...usage(), inputTokens: 40 });
const free = (i: number) => ({ requestId: `r${i}`, job: "chat_moderation" as const, model: "qwen3guard-0.6b", provider: "ollama" as const, outcome: "ok" as const, inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, estimated: false, latencyMs: 900 });

describe("RT-D-4 the ledger keeps totals, not one row per call", () => {
  it("300k free chat rows: reserve() stays flat, memory stays bounded, the file holds a few aggregate rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-ledger-"));
    const path = join(dir, "usage.jsonl");
    const l = new Ledger(30, path);
    l.setBudgets({ groupOf: { chat_moderation: "chat" }, ceilingShare: { chat: 0.03 } });
    const h0 = process.memoryUsage().heapUsed;
    const t = () => { const s = performance.now(); for (let i = 0; i < 50; i++) { const r = l.reserve(0.0001, "chat_moderation"); if (r) l.release(r); } return (performance.now() - s) / 50; };
    const base = t();
    for (let i = 0; i < 300_000; i++) l.record(free(i));
    const after = t();
    const mb = (process.memoryUsage().heapUsed - h0) / 1048576;
    expect(l.summary().calls).toBe(300_000);
    expect(l.summary().byJob.chat_moderation).toMatchObject({ calls: 300_000, costUsd: 0 });
    expect(l.entriesFor().length).toBeLessThanOrEqual(2000);
    expect(after).toBeLessThan(Math.max(base * 20, 0.2));
    expect(mb).toBeLessThan(30);
    l.flushFree(true);
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeLessThan(5);
    // a restart reads the aggregates back to the same count and spend
    const l2 = new Ledger(30, path);
    expect(l2.summary().calls).toBe(300_000);
  }, 60_000);

  it("paid calls still count toward the cap and survive a restart; an old month's rows rotate out of the live file", () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-ledger-"));
    const path = join(dir, "usage.jsonl");
    let now = new Date("2026-10-31T12:00:00Z");
    const l = new Ledger(10, path, () => now);
    l.record({ ...free(1), model: "haiku-5-5", provider: "anthropic", costUsd: 1.5 });
    expect(l.spentUsd()).toBeCloseTo(1.5);
    now = new Date("2026-11-02T12:00:00Z");
    expect(l.spentUsd()).toBe(0);
    l.record({ ...free(2), model: "haiku-5-5", provider: "anthropic", costUsd: 0.25 });
    const l2 = new Ledger(10, path, () => now);
    expect(l2.spentUsd()).toBeCloseTo(0.25);
    expect(readdirSync(dir).some((f) => f.startsWith("usage.jsonl.2026-10"))).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain("2026-10");
  });
});

describe("RT-D-9 chat cannot drain the budget coin screening and question checks use", () => {
  it("after chat exhausts its own group, coin_screening and question_check still run", async () => {
    const haiku: Handler = (req) => {
      if (req.job === "coin_screening") return { text: JSON.stringify({ pass: true, reasons: [], riskFlags: [] }), usage: usage(500, 100) };
      if (req.job === "question_check") return { text: JSON.stringify({ pass: true, reasons: [], riskFlags: [], rewrite: null }), usage: usage(500, 100) };
      return { text: JSON.stringify({ verdict: "safe", categories: [] }), usage: usage(1500, 150) };
    };
    const { gateway, ledger } = makeGateway({ config: fastConfig(1), ollama: guard("Controversial"), anthropic: haiku, capUsd: 1 });
    for (let i = 0; i < 3000; i++) await gateway.run("chat_moderation", { text: `line ${i}`, userId: `u${i}` });
    const g = ledger.summary().byGroup;
    expect(g.chat!.usedUsd).toBeGreaterThan(0.02);
    expect(g.screening!.usedUsd).toBe(0);
    const c = await gateway.run("coin_screening", { mint: "Mint111", name: "Botball Fan", symbol: "BOTS", creator: "Creator111" });
    expect(c.status).toBe("ok");
    const q = await gateway.run("question_check", { question: "Goal in the next 30 s?", kind: "call" });
    expect(q.status).toBe("ok");
  });
});
