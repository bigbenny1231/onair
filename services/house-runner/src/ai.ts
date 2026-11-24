/**
 * AI gateway client, the AI coach and the headline-game chess player. Every call has a hard
 * deadline (2 s by default) and a deterministic fallback, so a slow or missing model never stalls a
 * window. Whatever is used ends up as a signed input, so replays never call a model.
 *
 * Gateway job protocol (served by the agent runner, see docs/build/HOUSE_FEED.md):
 *   POST {AI_GATEWAY_URL}/v1/jobs   Authorization: Bearer {AI_GATEWAY_TOKEN}
 *   { "job": "house.coach" | "house.chess", "model": string, "system": string, "input": string, "maxTokens": number }
 *   -> 200 { "text": string }
 */
import { CARD_IDS, coachPrompt, isCardId, scriptedPick, type Coach, type CoachContext, type CoachPick, type UciClient } from "@onair/house-sim";

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class AiGateway {
  readonly url: string;
  private token: string;
  private fetchImpl: FetchLike;
  readonly deadlineMs: number;

  constructor(opts: { url: string; token?: string; deadlineMs?: number; fetchImpl?: FetchLike }) {
    this.url = opts.url.replace(/\/+$/, "");
    this.token = opts.token ?? "";
    this.deadlineMs = opts.deadlineMs ?? 2000;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  /** Resolves with the model's text, or rejects on error or when `deadlineMs` passes. */
  async job(p: { job: string; model: string; system: string; input: string; maxTokens?: number; deadlineMs?: number }): Promise<string> {
    const ctl = new AbortController();
    const ms = p.deadlineMs ?? this.deadlineMs;
    const timer = setTimeout(() => ctl.abort(new Error(`AI gateway deadline ${ms} ms`)), ms);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.token) headers.authorization = `Bearer ${this.token}`;
      const res = await this.fetchImpl(`${this.url}/v1/jobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ job: p.job, model: p.model, system: p.system, input: p.input, maxTokens: p.maxTokens ?? 120 }),
        signal: ctl.signal,
      });
      if (!res.ok) throw new Error(`AI gateway HTTP ${res.status}`);
      const body = (await res.json()) as { text?: unknown };
      if (typeof body.text !== "string") throw new Error("AI gateway reply has no text");
      return body.text;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Parses {"card": "...", "reason": "..."} out of a model reply (tolerates code fences and chatter). */
export function parseCoachReply(text: string): { card: string; reason: string } | null {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]) as { card?: unknown; reason?: unknown };
    if (typeof o.card !== "string" || !isCardId(o.card)) return null;
    const reason = typeof o.reason === "string" ? o.reason.replace(/\s+/g, " ").trim().slice(0, 90) : "";
    return { card: o.card, reason };
  } catch {
    return null;
  }
}

export class AiCoach implements Coach {
  readonly name: string;
  readonly team: 0 | 1;
  private gateway: AiGateway;
  private model: string;
  fallbacks = 0;

  constructor(team: 0 | 1, gateway: AiGateway, model: string) {
    this.team = team;
    this.gateway = gateway;
    this.model = model;
    this.name = `${team === 0 ? "Coach Ember" : "Coach Tide"} (${model})`;
  }

  async pick(ctx: CoachContext): Promise<CoachPick> {
    const input = JSON.stringify({
      window: ctx.windowId,
      you: ctx.team === 0 ? "Red" : "Blue",
      score: { Red: ctx.score[0], Blue: ctx.score[1] },
      cardsInPlay: { Red: ctx.cards[0], Blue: ctx.cards[1] },
      shots: { Red: ctx.stats.shots[0], Blue: ctx.stats.shots[1] },
      matchSeconds: Math.round(ctx.matchSeconds),
      cards: CARD_IDS,
    });
    try {
      const text = await this.gateway.job({ job: "house.coach", model: this.model, system: coachPrompt(this.team), input, maxTokens: 80 });
      const got = parseCoachReply(text);
      if (got) return { card: got.card as CoachPick["card"], reason: got.reason || "Sticking to the plan.", source: "ai" };
    } catch {
      // deadline or gateway error: fall through to the scripted pick
    }
    this.fallbacks += 1;
    return scriptedPick(ctx);
  }
}

export const CHESS_SYSTEM = [
  "You are playing a game of chess on a live broadcast.",
  "You get the position as FEN and the moves so far in UCI notation.",
  "Reply with your move only, in UCI notation (for example e2e4, or e7e8q for a promotion).",
].join("\n");

/**
 * Asks a model for a move until it gives a legal one or the deadline passes. Falls back to the
 * engine at `fallbackNodes`. Gives back the move and the number of illegal attempts (recorded as
 * `move:<uci> ill:<n>`).
 */
export async function llmMove(p: {
  gateway: AiGateway | null;
  model: string;
  fen: string;
  moves: string[];
  legal: string[];
  engine: UciClient;
  fallbackNodes: number;
  deadlineMs?: number;
  now?: () => number;
}): Promise<{ uci: string; illegal: number; source: "ai" | "engine" }> {
  const now = p.now ?? Date.now;
  const end = now() + (p.deadlineMs ?? p.gateway?.deadlineMs ?? 2000);
  let illegal = 0;
  if (p.gateway) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const left = end - now();
      if (left <= 50) break;
      try {
        const text = await p.gateway.job({
          job: "house.chess",
          model: p.model,
          system: CHESS_SYSTEM,
          input: JSON.stringify({ fen: p.fen, moves: p.moves, attempt: attempt + 1 }),
          maxTokens: 12,
          deadlineMs: left,
        });
        const m = /\b([a-h][1-8][a-h][1-8][qrbn]?)\b/i.exec(text);
        const uci = m ? m[1]!.toLowerCase() : "";
        if (uci && p.legal.includes(uci)) return { uci, illegal, source: "ai" };
        illegal += 1;
      } catch {
        break;
      }
    }
  }
  const res = await p.engine.search({ moves: p.moves, nodes: p.fallbackNodes, multipv: 1 });
  const uci = res.best && p.legal.includes(res.best) ? res.best : p.legal[0]!;
  return { uci, illegal, source: "engine" };
}
