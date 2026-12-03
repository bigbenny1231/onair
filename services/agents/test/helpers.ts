import type { AiGateway, GatewayResult, GatewayStatus } from "../src/gateway-client.js";
import type { VaultSnapshot } from "../src/vaults/types.js";

export type FakeAnswer = { status?: GatewayStatus; output?: unknown; model?: string; delayMs?: number; never?: boolean; error?: string };

/** Gateway double: answers per job from a table or a function, and records every call. */
export class FakeGateway implements AiGateway {
  calls: { job: string; input: any }[] = [];
  constructor(private readonly answers: Record<string, FakeAnswer | ((input: any) => FakeAnswer)>) {}
  async run<T>(job: string, input: unknown): Promise<GatewayResult<T>> {
    this.calls.push({ job, input });
    const a0 = this.answers[job];
    const a = typeof a0 === "function" ? a0(input) : a0;
    if (!a) return { status: "unavailable", output: null, model: null, capped: false, costUsd: 0, requestId: null };
    if (a.never) await new Promise(() => {});
    if (a.delayMs) await new Promise((r) => setTimeout(r, a.delayMs));
    const status = a.status ?? "ok";
    return { status, output: (a.output ?? null) as T, model: a.model ?? (status === "ok" ? "fake-model" : null), capped: status !== "ok", costUsd: 0, requestId: "req", ...(a.error ? { error: a.error } : {}) };
  }
  jobs() {
    return this.calls.map((c) => c.job);
  }
}

export const NOW = new Date("2026-11-24T12:00:00Z");

export function snap(over: Partial<VaultSnapshot> = {}): VaultSnapshot {
  return {
    kind: "oracle",
    mode: "play",
    slot: 1000,
    takenAt: "2026-11-24T11:59:50Z",
    free: 80_000_000_000n,
    reserved: 10_000_000_000n,
    outstanding: 10_000_000_000n,
    paused: false,
    drawdownBps: 0,
    disputesOpen: 0,
    ...over,
  };
}

export const frame = (s: string) => ({ mime: "image/jpeg" as const, data: Buffer.from(s).toString("base64") });
