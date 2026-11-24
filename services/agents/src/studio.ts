import { createPublicKey, verify } from "node:crypto";
import bs58 from "bs58";
import { EventError } from "./runner.js";

/**
 * Wallet-signed Studio requests (same scheme as the proof worker's /studio routes).
 *
 * The Studio page asks the creator's wallet to sign the UTF-8 bytes of a JSON message
 *   { "domain": "onair-studio-v1", "action": "...", "authority": "<base58 wallet>", "ts": <unix s>, "payload": {...} }
 * and sends { message, signature } with the signature as 128 hex characters. The server checks the
 * Ed25519 signature over the exact message bytes, the action, a five-minute clock window and that the
 * signature was not used before. The authority is the only identity: no account, no token.
 */
export const STUDIO_DOMAIN = "onair-studio-v1";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export interface StudioRequest<P> {
  authority: string;
  payload: P;
  ts: number;
}

export class ReplayGuard {
  /** Insertion order is time order (entries arrive with a rising clock), so pruning only walks the expired front. */
  private readonly seen = new Map<string, number>();
  constructor(
    private readonly windowS = 300,
    /** Hard bound on memory. Evicted entries are older than any signature that still passes the clock window, unless flooded. */
    private readonly maxEntries = 100_000,
  ) {}
  /** False when this signature was already used inside the window. */
  use(sig: string, nowS: number): boolean {
    for (const [k, t] of this.seen) {
      if (t >= nowS - 2 * this.windowS) break;
      this.seen.delete(k);
    }
    if (this.seen.has(sig)) return false;
    this.seen.set(sig, nowS);
    while (this.seen.size > this.maxEntries) this.seen.delete(this.seen.keys().next().value as string);
    return true;
  }
  get size() {
    return this.seen.size;
  }
}

/** Token bucket per key with a bounded key table. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly burst: number,
    /** Seconds to earn one token back. */
    private readonly refillS: number,
    private readonly maxKeys = 50_000,
  ) {}
  /** Seconds to wait when the key is out of tokens, or 0 when the call is allowed (and counted). */
  take(key: string, nowMs: number): number {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxKeys) this.prune(nowMs);
      b = { tokens: this.burst, at: nowMs };
    } else {
      b.tokens = Math.min(this.burst, b.tokens + (nowMs - b.at) / (this.refillS * 1000));
      b.at = nowMs;
    }
    this.buckets.delete(key);
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) * this.refillS);
  }
  private prune(nowMs: number) {
    for (const [k, b] of this.buckets) {
      if (b.tokens + (nowMs - b.at) / (this.refillS * 1000) >= this.burst) this.buckets.delete(k);
    }
    // Still full of active keys: drop the least recently used.
    while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value as string);
  }
}

/** Counts per UTC day per key (attestations per creator per day). */
export class DailyCap {
  private day = "";
  private readonly counts = new Map<string, number>();
  constructor(private readonly limit: number) {}
  /** False when the key has used its allowance for today. */
  take(key: string, nowMs: number): boolean {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.counts.clear();
    }
    const n = this.counts.get(key) ?? 0;
    if (n >= this.limit) return false;
    this.counts.set(key, n + 1);
    return true;
  }
}

export function verifyStudioRequest<P>(body: unknown, action: string, nowS: number, guard: ReplayGuard, windowS = 300): StudioRequest<P> {
  const b = body as { message?: unknown; signature?: unknown } | null;
  if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new EventError("message and signature are required");
  if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new EventError("signature must be 64 bytes of hex");
  let m: { domain?: unknown; action?: unknown; authority?: unknown; ts?: unknown; payload?: unknown };
  try { m = JSON.parse(b.message); } catch { throw new EventError("message is not JSON"); }
  if (m.domain !== STUDIO_DOMAIN) throw new EventError("wrong domain");
  if (m.action !== action) throw new EventError(`message is for ${String(m.action)}, not ${action}`);
  if (typeof m.authority !== "string") throw new EventError("authority is required");
  if (typeof m.ts !== "number" || Math.abs(nowS - m.ts) > windowS) throw new EventError("message is too old or from the future");
  let pub: Uint8Array;
  try { pub = bs58.decode(m.authority); } catch { throw new EventError("authority is not base58"); }
  if (pub.length !== 32) throw new EventError("authority is not a public key");
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pub)]), format: "der", type: "spki" });
  if (!verify(null, Buffer.from(b.message, "utf8"), key, Buffer.from(b.signature, "hex"))) throw new EventError("bad signature");
  if (!guard.use(b.signature.toLowerCase(), nowS)) throw new EventError("signature already used");
  return { authority: m.authority, payload: (m.payload ?? {}) as P, ts: m.ts };
}

/** What onair_core says about a creator wallet; used to fill a Studio coin submission. */
export interface CreatorFacts {
  bonded: boolean;
  excluded: boolean;
}
export type CreatorFactsReader = (authority: string) => Promise<CreatorFacts>;

/** CORS for the Studio page: an allow-list from AGENTS_STUDIO_ORIGINS, or any origin when it is "*". */
export function corsHeaders(origin: string | undefined, allowed: string[]): Record<string, string> {
  if (!origin || !allowed.length) return {};
  if (!allowed.includes("*") && !allowed.includes(origin)) return {};
  return { "access-control-allow-origin": allowed.includes("*") ? "*" : origin, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "origin" };
}
