import { IDLS } from "./chain/idls.ts";
/**
 * Counts this process's HTTP requests to the Solana RPC and how many were refused for rate (429) or failed (5xx, network), so
 * /status shows when a shared public RPC is the bottleneck. Installed once by main.ts (CHAIN_ADAPTER=solana); counts only, never logs
 * a URL or a body.
 */
export interface RpcStats { since: number; requests: number; rateLimited: number; failed: number; lastRateLimitedAt: number | null }

const stats: RpcStats = { since: Date.now(), requests: 0, rateLimited: 0, failed: 0, lastRateLimitedAt: null };
let installed = false;

export function rpcStats(): RpcStats {
  return { ...stats };
}

export function installRpcStats(rpcUrl: string, f: { fetch: typeof fetch } = globalThis): void {
  if (installed) return;
  let host: string;
  try { host = new URL(rpcUrl).host; } catch { return; }
  installed = true;
  const inner = f.fetch.bind(f);
  f.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    let mine = false;
    try { mine = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).host === host; } catch { /* not a URL */ }
    if (!mine) return inner(input, init);
    stats.requests++;
    try {
      const r = await inner(input, init);
      if (r.status === 429) { stats.rateLimited++; stats.lastRateLimitedAt = Date.now(); } else if (r.status >= 500) stats.failed++;
      return r;
    } catch (e) {
      stats.failed++;
      throw e;
    }
  }) as typeof fetch;
}

/**
 * A @solana/kit error is "Solana error #-32002; Decode this error by running `npx @solana/errors decode -- -32002 '<base64>'`", the
 * base64 holding the simulation's context (its program logs among it). Shows the error code and the last program log lines instead.
 */
export function explainRpcError(m: string): string {
  const hit = /Solana error #(-?\d+); Decode this error by running `npx @solana\/errors decode -- -?\d+ '([A-Za-z0-9+/=]+)'`/.exec(m);
  if (!hit) return m;
  try {
    const ctx = new URLSearchParams(Buffer.from(hit[2]!, "base64").toString("utf8"));
    const logs = JSON.parse(ctx.get("logs") ?? "[]") as unknown;
    const tail = Array.isArray(logs) ? logs.filter((l): l is string => typeof l === "string").slice(-4) : [];
    const err = ctx.get("__code") ?? hit[1];
    return `RPC error ${err}${tail.length ? `: ${tail.join(" | ")}` : " (no program logs)"}`;
  } catch {
    return m;
  }
}


/**
 * The program error name behind a failed chain call: Anchor's "Error Code: <Name>" in the program logs, else the custom error number of
 * the failing onair_calls instruction looked up in its IDL. Null when the message names no error (a network error, a timeout).
 */
export function chainErrorName(m: string): string | null {
  let text = m;
  const hit = /Solana error #-?\d+; Decode this error by running `npx @solana\/errors decode -- -?\d+ '([A-Za-z0-9+/=]+)'`/.exec(m);
  if (hit) {
    try {
      const ctx = new URLSearchParams(Buffer.from(hit[1]!, "base64").toString("utf8"));
      text += `\n${ctx.get("logs") ?? ""}`;
    } catch {
      // the message without its logs
    }
  }
  const anchor = /Error Code: (\w+)/.exec(text);
  if (anchor) return anchor[1]!;
  // "Program <id> failed: custom program error: 0x17a2": look the number up in the IDL of the program that failed (onair_calls only, the program the house opens calls in).
  const custom = /Program (\w+) failed: custom program error: 0x([0-9a-fA-F]+)/.exec(text);
  const calls = IDLS.onair_calls;
  if (custom && custom[1] === calls.address) {
    const code = parseInt(custom[2]!, 16);
    return (calls.errors as { code: number; name: string }[] | undefined)?.find((e) => e.code === code)?.name ?? null;
  }
  return null;
}
