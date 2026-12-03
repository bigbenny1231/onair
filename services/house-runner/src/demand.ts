/**
 * Demand gate: the house streams run windows only while someone is watching.
 *
 * Every house window costs the keeper account about 0.011 SOL of rent that is never refunded, so three channels running around the clock
 * for nobody burn ~2 SOL an hour. The gate counts a channel as watched for `idleMs` after the last viewer signal:
 *   - a browser connected straight to /feed through the proxy (it carries X-Forwarded-For), seen by the feed server;
 *   - the relay's heartbeat, POST /viewers (the relay holds the only upstream connection, so it alone knows how many browsers are watching);
 *   - GET /watch?channel=... (rate limited), for a page that is not behind the relay.
 * The runner starts "watched" (a deploy is not a reason to blank the streams for a visitor who arrives a minute later) and the clock of
 * the first idle period starts at boot. idleMs 0 disables the gate: every channel always counts as watched.
 */
import { CHANNELS, type ChannelName } from "@onair/house-sim";

export class ViewerGate {
  readonly idleMs: number;
  private lastSeen = new Map<ChannelName, number>();
  private bootedAt: number;

  constructor(idleMs: number, bootedAt: number) {
    this.idleMs = idleMs;
    this.bootedAt = bootedAt;
  }

  /** A viewer signal for these channels (all of them when none are named) at `now`. */
  touch(channels: readonly ChannelName[] | undefined, now: number): void {
    for (const c of channels && channels.length ? channels : CHANNELS) this.lastSeen.set(c, now);
  }

  /** Whether this channel should open windows at `now`. */
  wants(channel: ChannelName, now: number): boolean {
    if (this.idleMs <= 0) return true;
    const t = Math.max(this.lastSeen.get(channel) ?? 0, this.bootedAt);
    return now - t < this.idleMs;
  }

  /** For /status: how long ago a viewer was last seen per channel (null: not since boot). */
  status(now: number): { idlePauseMs: number; lastViewerAgoMs: Record<string, number | null> } {
    return { idlePauseMs: this.idleMs, lastViewerAgoMs: Object.fromEntries(CHANNELS.map((c) => [c, this.lastSeen.has(c) ? Math.max(0, now - this.lastSeen.get(c)!) : null])) };
  }
}

/** Parses the body of POST /viewers: { channels?: string[] | { [channel]: count }, viewers?: number }. Returns the watched channels, or null for a body that says nobody watches. */
export function parseViewersBody(body: unknown): ChannelName[] | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { channels?: unknown; viewers?: unknown };
  const valid = (c: unknown): c is ChannelName => typeof c === "string" && (CHANNELS as readonly string[]).includes(c);
  if (Array.isArray(b.channels)) {
    const list = b.channels.filter(valid);
    return list.length ? list : null;
  }
  if (b.channels && typeof b.channels === "object") {
    const list = Object.entries(b.channels as Record<string, unknown>).filter(([c, n]) => valid(c) && typeof n === "number" && n > 0).map(([c]) => c as ChannelName);
    return list.length ? list : null;
  }
  if (typeof b.viewers === "number") return b.viewers > 0 ? [...CHANNELS] : null;
  return null;
}
