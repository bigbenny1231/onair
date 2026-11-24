import { createHash } from "node:crypto";
import type { Provider, ProviderKind, ProviderRequest, ProviderResult } from "../types.js";

const h = (s: string) => createHash("sha256").update(s).digest();
const UNSAFE = ["kill yourself", "kys", "doxx", "home address is", "send me your seed", "private key"];
const CONTROVERSIAL = ["politic", "election", "religion", "rigged"];

/**
 * Deterministic stand-in for every provider in dry-run mode (GATEWAY_DRY_RUN=true). Same input,
 * same output, no network and no keys. Outputs follow each job's schema so routing, validation,
 * fallbacks, cap accounting and the agents downstream all run end to end. Token usage is estimated
 * from text length and priced at the real model rates, so the cap behaves as it would live.
 */
export class StubProvider implements Provider {
  constructor(
    readonly kind: ProviderKind,
    private readonly delayMs = 0,
  ) {}

  async call(req: ProviderRequest): Promise<ProviderResult> {
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        req.signal.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    const text = stubText(req, this.kind);
    return {
      text,
      usage: {
        inputTokens: Math.ceil((req.system.length + req.userText.length) / 4) + req.images.length * 1600,
        outputTokens: Math.ceil(text.length / 4),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      tokensPerSecond: this.kind === "ollama" ? 12 : undefined,
      stopReason: "end_turn",
    };
  }
}

export function stubOutput(job: string, input: any, provider: ProviderKind): unknown {
  switch (job) {
    case "chat_moderation": {
      const t = String(input.text).toLowerCase();
      const unsafe = UNSAFE.some((w) => t.includes(w));
      const contro = !unsafe && CONTROVERSIAL.some((w) => t.includes(w));
      // A second opinion (Claude) settles borderline cases in the dry run: politics talk is allowed.
      if (provider !== "ollama" && contro) return { verdict: "safe", categories: [] };
      return {
        verdict: unsafe ? "unsafe" : contro ? "controversial" : "safe",
        categories: unsafe ? ["Violent"] : contro ? ["Politically Sensitive Topics"] : [],
      };
    }
    case "host_lines":
      return {
        intro: `Here we go: ${String(input.prompt).slice(0, 120)}`,
        higher: "Higher! The number climbed. Great read if you called it.",
        lower: "Lower! It dropped. Great read if you called it.",
      };
    case "coach_pick": {
      const cards = input.cards as string[];
      const card = cards[h(`${input.matchId}:${input.window}:${input.team}:dry`).readUInt32BE(0) % cards.length]!;
      return { card, reason: `Dry run: ${input.team} plays ${card}.`.slice(0, 90) };
    }
    case "question_check": {
      const q = String(input.question);
      const pass = q.trim().endsWith("?") && q.length <= 200;
      return {
        pass,
        reasons: [pass ? "Clear yes or no outcome inside the window." : "Not a clear yes or no question."],
        riskFlags: pass ? [] : ["ambiguous"],
        rewrite: pass ? null : `${q.replace(/[.!]+$/, "")}?`,
      };
    }
    case "coin_screening": {
      const text = `${input.name} ${input.symbol} ${input.description ?? ""}`.toLowerCase();
      const flags: string[] = [];
      if (/official|real\s+(nike|apple|tesla)/.test(text)) flags.push("impersonation");
      if (/\bmoon(ing)?\b|100x|can't lose/.test(text)) flags.push("misleading_claims");
      if (/\bshares?\b|\bdividend/.test(text)) flags.push("securities_language");
      return {
        pass: flags.length === 0,
        reasons: flags.length ? flags.map((f) => `Flagged: ${f}.`) : ["Name, symbol and description look fine."],
        riskFlags: flags,
      };
    }
    case "headline_chess": {
      const moves = input.legalMoves as string[];
      const move = moves[h(`${input.gameId}:${input.fen}`).readUInt32BE(0) % moves.length]!;
      return { move, comment: `Dry run move ${move}.` };
    }
    case "vault_review": {
      const flags: string[] = [];
      const metrics = input.metrics ?? {};
      if (metrics.disputeOpen) flags.push("dispute_open");
      if (typeof metrics.snapshotAgeS === "number" && metrics.snapshotAgeS > 120) flags.push("stale_data");
      if (typeof metrics.concentrationBps === "number" && metrics.concentrationBps > 5000) flags.push("concentration");
      return {
        approve: flags.length === 0,
        reasons: [flags.length ? `Rejected: ${flags.join(", ")}.` : "Move fits the policy and the snapshot is fresh."],
        riskFlags: flags,
      };
    }
    case "verdict_moment":
    case "verdict_moment_second": {
      const frames = (input.frames as { data: string; hash?: string }[]).map((f) => f.hash ?? f.data.slice(0, 64)).join(",");
      const base = h(`${input.question}|${frames}`)[0]! & 1 ? "yes" : "no";
      const flip = job === "verdict_moment_second" && String(input.context ?? "").includes("dryrun:disagree");
      const outcome = flip ? (base === "yes" ? "no" : "yes") : base;
      return { outcome, confidence: job === "verdict_moment" ? 0.86 : 0.81, reasons: [`Dry run reads ${outcome}.`] };
    }
    case "verdict_feed_check": {
      const mismatch = String(input.feed.label ?? "").includes("dryrun:mismatch");
      const sb = mismatch ? { home: input.feed.home + 1, away: input.feed.away } : { home: input.feed.home, away: input.feed.away };
      return { scoreboard: sb, matchesFeed: !mismatch, confidence: 0.9 };
    }
    default:
      throw new Error(`no stub for job ${job}`);
  }
}

function stubText(req: ProviderRequest, kind: ProviderKind): string {
  const out = stubOutput(req.job, req.input, kind) as any;
  if (req.job === "chat_moderation" && req.schema === null) {
    const label = out.verdict[0].toUpperCase() + out.verdict.slice(1);
    return `Safety: ${label}\nCategories: ${out.categories.length ? out.categories.join(", ") : "None"}`;
  }
  return JSON.stringify(out);
}
