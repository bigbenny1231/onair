/**
 * AI gateway client, the AI coach and the headline-game chess player. Every call has a hard
 * deadline (2 s by default) and a deterministic fallback, so a slow or missing model never stalls a
 * window. Whatever is used ends up as a signed input, so replays never call a model.
 *
 * Gateway protocol (services/ai-gateway, internal network only):
 *   POST {AI_GATEWAY_URL}/v1/run   Authorization: Bearer {AI_GATEWAY_TOKEN}
 *   { "job": "coach_pick" | "headline_chess", "input": {...job input...}, "requestId"?: string, "deadlineMs"?: number }
 *   -> 200 { "status": "ok" | "held" | "scripted" | ..., "output": {...}, "model": string | null, ... }
 * Only status "ok" (a model answered and its output passed the gateway's schema check) is used; any other status
 * falls back to the house's own scripted coach / engine, which are part of the committed config.
 */
import type { AttestWitness, WitnessProof } from "./attest-witness.ts";
import { CARD_IDS, coachPrompt, isCardId, scriptedPick, type Coach, type CoachContext, type CoachPick, type SignedAttestation, type UciClient } from "@onair/house-sim";

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class AiGateway {
  readonly url: string;
  private token: string;
  private fetchImpl: FetchLike;
  readonly deadlineMs: number;

  /** P4-01: where attestations come from (default: this gateway). A separate signer service keeps the attestation key out of the container that holds the API keys. */
  readonly attestUrl: string;
  private attestToken: string;

  constructor(opts: { url: string; token?: string; deadlineMs?: number; fetchImpl?: FetchLike; attestUrl?: string; attestToken?: string }) {
    this.url = opts.url.replace(/\/+$/, "");
    this.token = opts.token ?? "";
    this.attestUrl = (opts.attestUrl || opts.url).replace(/\/+$/, "");
    this.attestToken = opts.attestUrl ? opts.attestToken ?? "" : opts.attestToken ?? this.token;
    this.deadlineMs = opts.deadlineMs ?? 2000;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  /** The attestation public key the gateway reported (hex), set by loadFingerprint(); null when it signs nothing. */
  attestKey: string | null = null;
  /** The gateway fingerprint hash (routes, prompts, models, screens), set by loadFingerprint(). */
  fingerprintHash: string | null = null;
  /** The model ids a cloud attestation may name (committed in the config root), and the re-derivable local model (null = not offered). */
  headlineCloudIds: string[] = [];
  localHeadline: { model: string; manifest: string; modelId: string; part: string } | null = null;
  /** Why the last loadFingerprint() failed (a log that contradicts the runner's witness is named here). */
  fingerprintError: string | null = null;
  /** The runner's own record of the gateway's decision log (set by the runner); null = not checked. */
  witness: AttestWitness | null = null;
  /**
   * Whether a model may be asked now (set by the runner from its viewer gate): a room nobody watches asks no model, so the AI costs nothing
   * while it is idle. A job refused here rejects at once and the caller falls back to its scripted coach or the engine, exactly as when
   * the gateway is down. null = always allowed.
   */
  active: ((job: "coach_pick" | "headline_chess" | "headline_move") => boolean) | null = null;

  private refuseIdle(job: "coach_pick" | "headline_chess" | "headline_move"): void {
    if (this.active && !this.active(job)) throw new Error("no viewers: the model is not asked");
  }

  /**
   * P4-04 / P4-01: reads GET /v1/fingerprint. The hash and the attestation key go into the house config root, so the AI behind the coach
   * picks and the headline moves is the one committed on chain before air. Resolves false when the gateway cannot be read (then nothing is
   * pinned and headline moves are operator-trusted).
   */
  async loadFingerprint(deadlineMs = 3000): Promise<boolean> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error("fingerprint deadline")), deadlineMs);
    try {
      const headers: Record<string, string> = {};
      if (this.token) headers.authorization = `Bearer ${this.token}`;
      const res = await this.fetchImpl(`${this.url}/v1/fingerprint`, { method: "GET", headers, signal: ctl.signal });
      if (!res.ok) return false;
      const main = (await res.json()) as { hash?: unknown };
      let attestBody: unknown = main;
      if (this.attestUrl !== this.url) {
        // A separate attestation signer: its own fingerprint carries the key, the headline model and the decision-log head.
        const ah: Record<string, string> = {};
        if (this.attestToken) ah.authorization = `Bearer ${this.attestToken}`;
        const r2 = await this.fetchImpl(`${this.attestUrl}/v1/fingerprint`, { method: "GET", headers: ah, signal: ctl.signal });
        if (!r2.ok) return false;
        attestBody = await r2.json();
      }
      const body = { ...(attestBody as object), hash: main.hash } as { hash?: unknown; attestKey?: unknown; headline?: { cloudModelIds?: unknown; local?: { model?: unknown; manifest?: unknown; modelId?: unknown; part?: unknown } | null }; attestLogHead?: { seq: number; h: string } | null };
      if (typeof body.hash !== "string" || !/^[0-9a-f]{64}$/i.test(body.hash)) return false;
      const ids = body.headline?.cloudModelIds;
      this.headlineCloudIds = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
      const l = body.headline?.local;
      this.localHeadline = l && typeof l.model === "string" && typeof l.manifest === "string" && typeof l.modelId === "string" && typeof l.part === "string" ? { model: l.model, manifest: l.manifest, modelId: l.modelId, part: l.part } : null;
      // A gateway whose decision log is behind what this runner saw has been truncated or rewritten: its attestation key is not pinned then.
      if (this.witness && typeof body.attestKey === "string") this.witness.checkStartHead(body.attestLogHead ?? null);
      this.fingerprintHash = body.hash.toLowerCase();
      this.attestKey = typeof body.attestKey === "string" && /^[0-9a-f]{64}$/i.test(body.attestKey) ? body.attestKey.toLowerCase() : null;
      return true;
    } catch (e) {
      this.fingerprintError = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** P4-01: asks the gateway for its single-shot, signed model move at a position (POST /v1/attest/headline_move). Rejects on any failure. */
  async attestMove(p: { configRoot: string; windowId: number; ply: number; fen: string; history: string[]; mode?: "cloud" | "local"; deadlineMs?: number }): Promise<{ attestation: SignedAttestation; key: string }> {
    this.refuseIdle("headline_move");
    const ctl = new AbortController();
    const ms = p.deadlineMs ?? this.deadlineMs;
    const timer = setTimeout(() => ctl.abort(new Error(`AI gateway deadline ${ms} ms`)), ms);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.attestToken) headers.authorization = `Bearer ${this.attestToken}`;
      // The gateway derives the legal moves from the FEN and applies its own committed deadline: only the position and the game go in.
      const { deadlineMs: _d, ...rest } = p;
      const res = await this.fetchImpl(`${this.attestUrl}/v1/attest/headline_move`, { method: "POST", headers, body: JSON.stringify(rest), signal: ctl.signal });
      if (!res.ok) throw new Error(`AI gateway HTTP ${res.status}`);
      const body = (await res.json()) as { attestation?: SignedAttestation; key?: unknown; proof?: WitnessProof };
      if (!body.attestation || typeof body.key !== "string") throw new Error("AI gateway reply has no attestation");
      this.witness?.check(body.proof);
      // ZR5 (M2): the log line that fixed the decision is part of the SIGNED attestation (the signature covers seq, prev, h, the game's hash and the
      // mode), and must be the very record the witness just checked.
      const rec = body.proof?.record;
      const att = body.attestation;
      if (!att.log || !rec || att.log.seq !== rec.seq || att.log.prev !== rec.prev || att.log.h !== rec.h) throw new Error("AI gateway attestation does not carry the decision-log record of its proof");
      return { attestation: att, key: body.key.toLowerCase() };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs one gateway job. Resolves with the job's output when a model answered (status "ok"); rejects otherwise or past `deadlineMs`. */
  async run(p: { job: "coach_pick" | "headline_chess"; input: Record<string, unknown>; requestId?: string; deadlineMs?: number }): Promise<Record<string, unknown>> {
    this.refuseIdle(p.job);
    const ctl = new AbortController();
    const ms = p.deadlineMs ?? this.deadlineMs;
    const timer = setTimeout(() => ctl.abort(new Error(`AI gateway deadline ${ms} ms`)), ms);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.token) headers.authorization = `Bearer ${this.token}`;
      const res = await this.fetchImpl(`${this.url}/v1/run`, {
        method: "POST",
        headers,
        body: JSON.stringify({ job: p.job, input: p.input, ...(p.requestId ? { requestId: p.requestId } : {}), deadlineMs: ms }),
        signal: ctl.signal,
      });
      if (!res.ok) throw new Error(`AI gateway HTTP ${res.status}`);
      const body = (await res.json()) as { status?: unknown; output?: unknown };
      if (body.status !== "ok") throw new Error(`AI gateway answered with status ${String(body.status)}`);
      if (!body.output || typeof body.output !== "object") throw new Error("AI gateway reply has no output");
      return body.output as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Parses {"card": "...", "reason": "..."} out of a model reply text (tolerates code fences and chatter). */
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
  fallbacks = 0;

  constructor(team: 0 | 1, gateway: AiGateway, model: string) {
    // The gateway picks the model for coach_pick; `model` only names the coach.
    this.team = team;
    this.gateway = gateway;
    this.name = `${team === 0 ? "Coach Ember" : "Coach Tide"} (${model})`;
  }

  async pick(ctx: CoachContext): Promise<CoachPick> {
    // coach_pick input of services/ai-gateway (schemas.ts): the gateway picks the model and owns the prompt.
    const persona = coachPrompt(this.team).split("\n").slice(0, 2).join(" ").slice(0, 300);
    const input = {
      matchId: "house-botball",
      window: ctx.windowId,
      team: ctx.team === 0 ? "red" : "blue",
      persona,
      cards: [...CARD_IDS],
      state: {
        score: { red: ctx.score[0], blue: ctx.score[1] },
        cardsInPlay: { red: ctx.cards[0], blue: ctx.cards[1] },
        shots: { red: ctx.stats.shots[0], blue: ctx.stats.shots[1] },
        matchSeconds: Math.round(ctx.matchSeconds),
      },
    };
    try {
      const out = await this.gateway.run({ job: "coach_pick", input, requestId: `house-coach-${ctx.windowId}-${this.team}` });
      const got = typeof out.card === "string" && isCardId(out.card) ? { card: out.card, reason: typeof out.reason === "string" ? out.reason.replace(/\s+/g, " ").trim().slice(0, 90) : "" } : null;
      if (got) return { card: got.card as CoachPick["card"], reason: got.reason || "Sticking to the plan.", source: "ai" };
    } catch {
      // deadline or gateway error: fall through to the scripted pick
    }
    this.fallbacks += 1;
    return scriptedPick(ctx);
  }
}

/**
 * Asks a model for a move until it gives a legal one or the deadline passes. Falls back to the
 * engine at `fallbackNodes`. Gives back the move and the number of illegal attempts (recorded as
 * `move:<uci> ill:<n>`).
 */
export async function llmMove(p: {
  gateway: AiGateway | null;
  /** Kept for callers and logs; the gateway picks the model for the job. */
  model: string;
  side?: "white" | "black";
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
        const out = await p.gateway.run({
          job: "headline_chess",
          // The gateway derives the legal moves from the FEN and needs the whole game (it must replay to the FEN).
          input: { gameId: "house-engine-room", fen: p.fen, side: p.side ?? (p.moves.length % 2 === 0 ? "white" : "black"), history: p.moves },
          requestId: `house-chess-${p.moves.length}-${attempt + 1}`,
          deadlineMs: left,
        });
        const m = /\b([a-h][1-8][a-h][1-8][qrbn]?)\b/i.exec(typeof out.move === "string" ? out.move : "");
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
