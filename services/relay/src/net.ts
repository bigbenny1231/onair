/**
 * Shared client-address and request-target handling (RT-D-1, RT-D-13, RT-C-14).
 * Same rules as the indexer (services/indexer/src/net.ts): X-Forwarded-For is believed only from a private-network peer
 * (the Caddy container), the element Caddy wrote is the LAST one, and IPv6 clients are bucketed by /64.
 */
import type { IncomingMessage } from "node:http";

/** Peers on the internal network (loopback, RFC 1918, ULA): the only ones whose X-Forwarded-For is believed. */
export function isPrivatePeer(a: string | undefined): boolean {
  if (!a) return false;
  const v = a.replace(/^::ffff:/i, "").toLowerCase();
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v) || v === "::1" || /^f[cd][0-9a-f]{2}:/.test(v);
}

/** A limit key for an address: IPv4 as is, IPv6 reduced to its /64 (a client owns 2^64 addresses of its own prefix). */
export function ipKey(raw: string): string {
  let a = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1]!;
  if (!a.includes(":")) return a || "?";
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a);
  if (v4) a = `${a.slice(0, v4.index)}${((+v4[1]! << 8) | +v4[2]!).toString(16)}:${((+v4[3]! << 8) | +v4[4]!).toString(16)}`;
  const parts = a.split("::");
  if (parts.length > 2) return a;
  const h = parts[0] ? parts[0].split(":") : [];
  const r = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const groups = parts.length === 1 ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - r.length)).fill("0"), ...r];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return a;
  return `v6/${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}`;
}

/**
 * The client address of a request, as a limit key: the socket's, or, when the socket peer is on the internal network
 * (Caddy), the LAST X-Forwarded-For element (the one the trusted proxy wrote; anything before it is client-supplied).
 */
export function clientIp(req: IncomingMessage, trustProxy = true): string {
  const peer = req.socket.remoteAddress ?? "?";
  if (trustProxy && isPrivatePeer(peer)) {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (xff.length) return ipKey(xff[xff.length - 1]!);
  }
  return ipKey(peer);
}

/**
 * Parses a request target without ever throwing. A target such as `///`, `//[` or `//host:99999` is read as protocol
 * relative by `new URL(target, base)` and throws; here it is always a path on a fixed host. undefined = not parseable.
 */
export function parseTarget(target: string | undefined): URL | undefined {
  const t = target && target.startsWith("/") ? target : `/${target ?? ""}`;
  try {
    return new URL(`http://relay${t}`);
  } catch {
    return undefined;
  }
}
