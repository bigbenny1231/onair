import type { ChainAdapter, CommitFramesArgs, CommitResult } from "./chain/adapter.js";
import type { Logger } from "./log.js";

export interface RetryPolicy {
  /** Attempts in total, first try included. */
  maxAttempts: number;
  baseMs: number;
  maxMs: number;
  /** 0..1, share of each delay that is random. */
  jitter: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 8, baseMs: 500, maxMs: 30_000, jitter: 0.2 };

export function backoffMs(attempt: number, p: RetryPolicy, rand: () => number = Math.random): number {
  const raw = Math.min(p.maxMs, p.baseMs * 2 ** (attempt - 1));
  return Math.round(raw * (1 - p.jitter + p.jitter * rand()));
}

export interface PostOutcome {
  ok: boolean;
  attempts: number;
  result?: CommitResult;
  error?: string;
  permanent?: boolean;
}

/**
 * Posts one root, retrying transient failures with exponential backoff. A PermanentChainError
 * (different root already on chain, bad args, missing feed key) stops at once. Reposting the same
 * root is safe: the adapter answers "already".
 */
export async function postWithRetry(
  chain: ChainAdapter,
  args: CommitFramesArgs,
  opts: { policy?: RetryPolicy; logger?: Logger; sleep?: (ms: number) => Promise<void>; onAttempt?: (n: number, err?: string) => void } = {},
): Promise<PostOutcome> {
  const policy = opts.policy ?? DEFAULT_RETRY;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let last = "";
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    try {
      const result = await chain.commitFrames(args);
      opts.onAttempt?.(attempt);
      return { ok: true, attempts: attempt, result };
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      opts.onAttempt?.(attempt, last);
      if ((err as { permanent?: boolean }).permanent) {
        opts.logger?.log("error", "commit_frames refused", { subject: args.subject, error: last });
        return { ok: false, attempts: attempt, error: last, permanent: true };
      }
      if (attempt === policy.maxAttempts) break;
      const wait = backoffMs(attempt, policy);
      opts.logger?.log("warn", "commit_frames failed, retrying", { subject: args.subject, attempt, waitMs: wait, error: last });
      await sleep(wait);
    }
  }
  return { ok: false, attempts: policy.maxAttempts, error: last };
}
