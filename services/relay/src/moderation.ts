/**
 * Chat moderation. "gateway" sends each line to services/ai-gateway as the `chat_moderation` job, whose route
 * runs the local guard model first (Qwen3Guard on Ollama) and escalates only "controversial" lines; the job
 * answers show, hide or hold. "logging" shows every line and logs it, for local runs with no gateway.
 */
export type Action = "show" | "hide" | "hold";
export interface Verdict { action: Action; source: "gateway" | "logging" | "fallback"; categories?: string[] }
export interface Moderator { check(text: string, room: string, wallet: string): Promise<Verdict> }

export class LoggingModerator implements Moderator {
  private readonly log: (m: string, extra?: Record<string, unknown>) => void;
  constructor(log: (m: string, extra?: Record<string, unknown>) => void) {
    this.log = log;
  }
  async check(text: string, room: string, wallet: string): Promise<Verdict> {
    this.log("chat line (moderation: logging)", { room, wallet, len: text.length });
    return { action: "show", source: "logging" };
  }
}

export interface GatewayOptions { url: string; token: string; deadlineMs: number; onError: "hold" | "show"; log: (m: string, extra?: Record<string, unknown>) => void; fetch?: typeof fetch }

export class GatewayModerator implements Moderator {
  private readonly o: GatewayOptions;
  constructor(o: GatewayOptions) {
    this.o = o;
  }

  async check(text: string, room: string, wallet: string): Promise<Verdict> {
    const f = this.o.fetch ?? fetch;
    try {
      const r = await f(`${this.o.url.replace(/\/$/, "")}/v1/run`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.o.token}` },
        body: JSON.stringify({ job: "chat_moderation", input: { text, streamId: room.slice(0, 64), userId: wallet.slice(0, 64) }, deadlineMs: this.o.deadlineMs }),
        signal: AbortSignal.timeout(this.o.deadlineMs + 1000),
      });
      if (!r.ok) throw new Error(`gateway ${r.status}`);
      const res = (await r.json()) as { output?: { action?: string; categories?: string[] } | null };
      const a = res.output?.action;
      if (a === "show" || a === "hide" || a === "hold") return { action: a, source: "gateway", categories: res.output?.categories ?? [] };
      throw new Error("gateway gave no action");
    } catch (e) {
      this.o.log("moderation unavailable", { error: (e as Error).message, fallback: this.o.onError });
      return { action: this.o.onError, source: "fallback" };
    }
  }
}
