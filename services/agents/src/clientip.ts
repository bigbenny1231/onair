import { isIP } from "node:net";

/** True for loopback, link-local, RFC 1918, CGNAT and unique-local addresses: peers that may be our own proxy. */
export function isPrivatePeer(ip: string): boolean {
  const a = ip.replace(/^::ffff:/i, "");
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number) as [number, number];
    return x === 10 || x === 127 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127);
  }
  if (isIP(a) === 6) {
    const l = a.toLowerCase();
    return l === "::1" || /^f[cd]/.test(l) || /^fe[89ab]/.test(l);
  }
  return false;
}

/** The rate-limit key for an address: IPv4 as is, IPv6 reduced to its /64 (one subscriber owns a whole /64). */
export function ipKey(ip: string): string {
  const a = ip.replace(/^::ffff:/i, "");
  if (isIP(a) !== 6) return a;
  const [head, tail = ""] = a.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = a.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => (g || "0").replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

/**
 * The client address for rate limiting. X-Forwarded-For is read only when the TCP peer is a private address (our own
 * proxy) and trust is on, and then only its LAST element (the one our proxy appended; earlier ones are client-supplied).
 * A public peer can never choose its own key by sending the header.
 */
export function clientIp(remote: string | undefined, xff: string | string[] | undefined, trustProxy: boolean): string {
  const peer = remote ?? "unknown";
  if (trustProxy && remote && isPrivatePeer(remote)) {
    const last = String(Array.isArray(xff) ? xff.join(",") : xff ?? "").split(",").pop()?.trim();
    if (last && isIP(last)) return ipKey(last);
  }
  return ipKey(peer);
}

/** Token bucket per key with a bounded key table. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly burst: number, private readonly refillS: number, private readonly maxKeys = 50_000) {}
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
    if (b.tokens >= 1) { b.tokens -= 1; return 0; }
    return Math.ceil((1 - b.tokens) * this.refillS);
  }
  private prune(nowMs: number) {
    for (const [k, b] of this.buckets) if (b.tokens + (nowMs - b.at) / (this.refillS * 1000) >= this.burst) this.buckets.delete(k);
    while (this.buckets.size >= this.maxKeys) this.buckets.delete(this.buckets.keys().next().value as string);
  }
}
