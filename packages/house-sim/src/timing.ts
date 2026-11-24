/** Window timing for house channels (decisions 4 and 17). All values in milliseconds. */
export const OPEN_MS = 12_000;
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
export const START_GRACE_MS = 2_500;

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
 * The only tick a window may start at: the first tick START_GRACE_MS after the drand round's time, counted from the
 * sim tick signed in the open message (`openTick` at `openAtMs`). Engine Room starts on an even tick. Integer math only,
 * so Node and every browser agree. verify() recomputes this from the bundle.
 */
export function startTickFor(channel: ChannelName, p: { openTick: number; openAtMs: number; roundAtMs: number }): number {
  const ms = Math.max(0, Math.round(p.roundAtMs) + START_GRACE_MS - Math.round(p.openAtMs));
  let t = p.openTick + Math.floor((ms * TICK_HZ[channel] + 999) / 1000);
  if (channel === "engine-room" && t % 2 !== 0) t += 1;
  return t;
}
