import { createHash } from "node:crypto";
import type { CapPolicy, JobName, RunStatus } from "./types.js";

/** Parse Qwen3Guard-Gen output ("Safety: Unsafe\nCategories: Violent") into the job's output shape. */
export function parseGuardOutput(text: string): { verdict: "safe" | "unsafe" | "controversial"; categories: string[] } {
  const m = /Safety:\s*(Safe|Unsafe|Controversial)/i.exec(text);
  if (!m) throw new Error("guard output has no Safety label");
  const verdict = m[1]!.toLowerCase() as "safe" | "unsafe" | "controversial";
  const cat = /Categories:\s*([^\n]*)/i.exec(text);
  const categories = (cat?.[1] ?? "")
    .split(/,\s*/)
    .map((c) => c.trim())
    .filter((c) => c && c.toLowerCase() !== "none")
    .slice(0, 9);
  return { verdict, categories };
}

/** Moderation action for the chat client: show at once, hide, or hold for human review. */
export function moderationAction(verdict: string): "show" | "hide" | "hold" {
  if (verdict === "safe") return "show";
  if (verdict === "unsafe") return "hide";
  return "hold";
}

function pick<T>(seed: string, list: readonly T[]): T {
  const h = createHash("sha256").update(seed).digest();
  return list[h.readUInt32BE(0) % list.length]!;
}

/**
 * What a job answers when the cap is reached or every model failed. Deterministic, so a replay of
 * the same window produces the same scripted coach card.
 */
export function policyFallback(job: JobName, policy: CapPolicy, input: any): { status: RunStatus; output: unknown } {
  switch (policy) {
    case "hold":
      if (job === "chat_moderation") return { status: "held", output: { verdict: "controversial", categories: [], action: "hold" } };
      return { status: "held", output: null };
    case "template": {
      const q = String(input?.prompt ?? "the next one");
      const hi = input?.higherLabel ? ` ${input.higherLabel}` : "";
      const lo = input?.lowerLabel ? ` ${input.lowerLabel}` : "";
      return {
        status: "template",
        output: {
          intro: `Next up: ${q}`.slice(0, 160),
          higher: `It's higher!${hi} Nice read if you called it.`.slice(0, 160),
          lower: `It's lower!${lo} Nice read if you called it.`.slice(0, 160),
        },
      };
    }
    case "scripted": {
      const card = pick(`${input.matchId}:${input.window}:${input.team}`, input.cards as string[]);
      return { status: "scripted", output: { card, reason: "Scripted coach: playbook pick for this window." } };
    }
    case "engine_only":
      return { status: "engine_only", output: null };
    case "deny":
      return {
        status: "denied",
        output: { approve: false, reasons: ["No review available: AI cap reached or reviewer unavailable."], riskFlags: ["other"] },
      };
    case "panel":
      return { status: "panel", output: null };
  }
}
