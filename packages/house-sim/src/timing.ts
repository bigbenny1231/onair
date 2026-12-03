/** Window timing for house channels (decisions 4 and 17). All values in milliseconds. */
/** Betting phase: 20 s, so a caller on a phone still has well over 15 s after the question appears. */
export const OPEN_MS = 20_000;
/** Betting phases older committed configs used (windows opened under them still verify). */
export const PAST_OPEN_MS: readonly number[] = [12_000];
export const WATCH_MS = 30_000;
/** Verdict and settlement time before the next call opens. */
export const VERDICT_MS = 4_000;
/** The drand round fixed at lock is the first round landing at least this long after lock. */
export const BEACON_MIN_DELAY_MS = 2_000;
/** With quicknet's 3 s period, the beacon lands 2 to 5 s after lock. */
export const BEACON_MAX_DELAY_MS = 5_000;
/** If the beacon cannot be fetched and verified this long after its round time, the window voids. */
export const BEACON_TIMEOUT_MS = 10_000;
export const CHECKPOINT_MS = 2_000;
/**
 * The window starts this long after its drand round lands (and never earlier or later): the start tick is a pure
 * function of the signed open message and the round, so the operator cannot choose it once the beacon is known.
 */
export const START_GRACE_MS = 3_000;

export const CHANNELS = ["botball", "engine-room", "hilo"] as const;
export type ChannelName = (typeof CHANNELS)[number];
export const CHANNEL_ID: Record<ChannelName, number> = { botball: 0, "engine-room": 1, hilo: 2 };

/** Ticks per second for each channel's fixed-step loop. */
export const TICK_HZ: Record<ChannelName, number> = { botball: 60, "engine-room": 1, hilo: 1 };

export function ticksFor(channel: ChannelName, ms: number): number {
  return Math.round((ms * TICK_HZ[channel]) / 1000);
}

export const WATCH_TICKS: Record<ChannelName, number> = {
  botball: ticksFor("botball", WATCH_MS),
  "engine-room": ticksFor("engine-room", WATCH_MS),
  hilo: ticksFor("hilo", WATCH_MS),
};

export const CHECKPOINT_TICKS: Record<ChannelName, number> = {
  botball: ticksFor("botball", CHECKPOINT_MS),
  "engine-room": ticksFor("engine-room", CHECKPOINT_MS),
  hilo: ticksFor("hilo", CHECKPOINT_MS),
};

/** Ticks inside a window at which a checkpoint is signed: start, every 2 s, and the end (16 in all). */
export function checkpointOffsets(channel: ChannelName): number[] {
  const out: number[] = [];
  for (let t = 0; t <= WATCH_TICKS[channel]; t += CHECKPOINT_TICKS[channel]) out.push(t);
  return out;
}

/**
 * The house sim clock, committed in the house config root (part `clock.<channel>`, written on chain before any window
 * opens): sim tick `baseTick` happens at wall time `epochMs`, and the channel ticks at TICK_HZ from there. The live loop
 * and verify() use this same mapping, so a tick is a pure function of a time.
 */
export interface HouseClock {
  epochMs: number;
  baseTick: number;
}

export const clockPartKey = (channel: ChannelName): string => `clock.${channel}`;

/** Canonical text of the config part (key order fixed), so every implementation hashes the same bytes. */
export function clockPartValue(channel: ChannelName, c: HouseClock): string {
  return `{"epochMs":${Math.round(c.epochMs)},"baseTick":${Math.round(c.baseTick)},"hz":${TICK_HZ[channel]}}`;
}

/** Parses a clock part value; null when it is not exactly the canonical text for this channel. */
export function parseClockPart(channel: ChannelName, value: string): HouseClock | null {
  try {
    const o = JSON.parse(value) as { epochMs?: unknown; baseTick?: unknown; hz?: unknown };
    if (!Number.isSafeInteger(o.epochMs) || !Number.isSafeInteger(o.baseTick) || o.hz !== TICK_HZ[channel]) return null;
    const c = { epochMs: o.epochMs as number, baseTick: o.baseTick as number };
    return clockPartValue(channel, c) === value ? c : null;
  } catch {
    return null;
  }
}

/** The last sim tick at or before wall time `ms`. Integer math only, so Node and every browser agree. */
export function tickAtMs(channel: ChannelName, clock: HouseClock, ms: number): number {
  return clock.baseTick + Math.floor(((Math.round(ms) - clock.epochMs) * TICK_HZ[channel]) / 1000);
}

/**
 * The only tick a window may start at: the first tick START_GRACE_MS after the drand round's time on the committed
 * house clock. Engine Room starts on an even tick. It depends only on the on-chain Call.lock_at (which fixes the round)
 * and the clock committed in the config root, never on an operator-signed field, so re-signing the open message moves
 * nothing. verify() recomputes it from the bundle and pins its inputs to chain data.
 */
export function startTickFor(channel: ChannelName, p: { clock: HouseClock; roundAtMs: number }): number {
  const ms = Math.round(p.roundAtMs) + START_GRACE_MS - p.clock.epochMs;
  let t = p.clock.baseTick + Math.floor((ms * TICK_HZ[channel] + 999) / 1000);
  if (channel === "engine-room" && t % 2 !== 0) t += 1;
  return t;
}
