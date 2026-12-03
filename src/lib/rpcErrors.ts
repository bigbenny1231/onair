/** Plain words for network errors, and a short retry for reads. */

export const BUSY_MESSAGE = "The network is busy right now. Try again in a few seconds.";

const text = (e: unknown): string => {
  if (typeof e === "string") return e;
  const parts: string[] = [];
  let x: unknown = e;
  for (let i = 0; x && i < 4; i++) {
    if (x instanceof Error) parts.push(x.message);
    else if (typeof x === "object") { const m = (x as { message?: unknown }).message; if (typeof m === "string") parts.push(m); }
    const ctx = (x as { context?: { statusCode?: unknown } }).context;
    if (ctx && ctx.statusCode !== undefined) parts.push(`statusCode=${String(ctx.statusCode)}`);
    x = (x as { cause?: unknown }).cause;
  }
  return parts.join(" | ");
};

/** An RPC "too many requests": HTTP 429 or the Solana kit error #8100002 (SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR). */
export function isRateLimited(e: unknown): boolean {
  const t = text(e);
  return /#8100002\b|statusCode=429\b|HTTP error \(429\)|\b429\b.*too many requests|too many requests/i.test(t);
}

/** A message that is fit to show: the busy sentence for a rate limit, otherwise the text unchanged. */
export function plainMessage(s: string | undefined): string | undefined {
  if (s === undefined) return s;
  return isRateLimited(s) ? BUSY_MESSAGE : s;
}

export function plainError(e: unknown): string {
  return isRateLimited(e) ? BUSY_MESSAGE : e instanceof Error ? e.message : String(e);
}

/** Retries an idempotent READ on a rate limit (up to `tries` attempts, 300 ms then 900 ms apart). Never wrap a send in this. */
export async function withBackoff<T>(read: () => Promise<T>, tries = 3, baseMs = 300, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try { return await read(); } catch (e) {
      last = e;
      if (!isRateLimited(e) || i === tries - 1) throw e;
      await sleep(baseMs * 3 ** i);
    }
  }
  throw last;
}
