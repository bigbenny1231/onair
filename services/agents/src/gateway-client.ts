/**
 * Client for the Onair AI gateway (services/ai-gateway). It never throws for availability: a
 * network failure comes back as status "unavailable" so every caller fails closed (no approval,
 * no attestation, no AI verdict) instead of crashing.
 */
export type GatewayStatus = "ok" | "held" | "template" | "scripted" | "engine_only" | "denied" | "panel" | "unavailable";

export interface GatewayResult<T> {
  status: GatewayStatus;
  output: T | null;
  model: string | null;
  capped: boolean;
  costUsd: number;
  requestId: string | null;
  error?: string;
}

export interface AiGateway {
  run<T>(job: string, input: unknown, opts?: { deadlineMs?: number; requestId?: string }): Promise<GatewayResult<T>>;
}

export class HttpGatewayClient implements AiGateway {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string | null,
    /** Extra time over the job deadline before the HTTP call itself is abandoned. */
    private readonly slackMs = 2000,
    private readonly defaultTimeoutMs = 60_000,
  ) {}

  async run<T>(job: string, input: unknown, opts: { deadlineMs?: number; requestId?: string } = {}): Promise<GatewayResult<T>> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), (opts.deadlineMs ?? this.defaultTimeoutMs) + this.slackMs);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/v1/run`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ job, input, deadlineMs: opts.deadlineMs, requestId: opts.requestId }),
        signal: ctl.signal,
      });
      const body = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) return unavailable(`gateway HTTP ${res.status}: ${String(body?.error ?? "")}`.slice(0, 200));
      return {
        status: body.status,
        output: body.output ?? null,
        model: body.model ?? null,
        capped: Boolean(body.capped),
        costUsd: Number(body.costUsd ?? 0),
        requestId: body.requestId ?? null,
      };
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }
}

export function unavailable<T>(error: string): GatewayResult<T> {
  return { status: "unavailable", output: null, model: null, capped: false, costUsd: 0, requestId: null, error };
}
