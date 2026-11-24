/**
 * P4-11: the headline schedule is part of the sim, not an operator action.
 *
 * Who plays the next Engine Room game is a pure function of the wall time (on the committed house clock) at which the game starts and the
 * committed schedule (config part `chess.headline-schedule`). The runner and verify() apply the same function inside ChessSim.newGame(), so
 * the pairing happens at the first game boundary after the headline hour starts (never mid-game, never by an operator's timing), the house
 * engines return at the first boundary after it ends, and a window that contains a boundary replays exactly.
 */
import { HOUSE_ENGINES, type PlayerCfg } from "./sim.ts";
import { TICK_HZ, type HouseClock } from "../timing.ts";

export const HEADLINE_SCHEDULE_PART = "chess.headline-schedule";

export interface HeadlineSchedule {
  /** Daily start, "HH:MM" UTC. */
  utc: string;
  durationMs: number;
  /** [model a, model b]; colours alternate every game. */
  models: [string, string];
}

export type PairingFn = (p: { tick: number; gameNo: number; prev: [PlayerCfg, PlayerCfg] }) => [PlayerCfg, PlayerCfg] | null;

/** Canonical config part text; "none" when there is no headline game. */
export function headlineScheduleValue(s: HeadlineSchedule | null): string {
  return s ? JSON.stringify({ utc: s.utc, durationMs: s.durationMs, models: [s.models[0], s.models[1]] }) : "none";
}

export function parseHeadlineSchedule(v: string | undefined): HeadlineSchedule | null {
  if (!v || v === "none") return null;
  try {
    const o = JSON.parse(v) as { utc?: unknown; durationMs?: unknown; models?: unknown };
    if (typeof o.utc !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(o.utc)) return null;
    if (!Number.isSafeInteger(o.durationMs) || (o.durationMs as number) <= 0 || (o.durationMs as number) > 86_400_000) return null;
    if (!Array.isArray(o.models) || o.models.length !== 2 || o.models.some((m) => typeof m !== "string" || !m)) return null;
    const s: HeadlineSchedule = { utc: o.utc, durationMs: o.durationMs as number, models: [o.models[0] as string, o.models[1] as string] };
    return headlineScheduleValue(s) === v ? s : null;
  } catch {
    return null;
  }
}

/** Whether the headline hour covers wall time `ms` (the window of the day it started on, or the day before when it spans midnight). */
export function headlineActiveAt(s: HeadlineSchedule, ms: number): boolean {
  const [h, m] = s.utc.split(":").map(Number) as [number, number];
  const d = new Date(ms);
  for (const back of [0, 1]) {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back, h, m);
    if (ms >= start && ms < start + s.durationMs) return true;
  }
  return false;
}

/** True when the headline hour overlaps [fromMs, toMs]. */
export function headlineOverlaps(s: HeadlineSchedule, fromMs: number, toMs: number): boolean {
  if (headlineActiveAt(s, fromMs) || headlineActiveAt(s, toMs)) return true;
  const [h, m] = s.utc.split(":").map(Number) as [number, number];
  const d = new Date(fromMs);
  for (const fwd of [0, 1]) {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + fwd, h, m);
    if (start >= fromMs && start <= toMs) return true;
  }
  return false;
}

export const wallMsOfTick = (clock: HouseClock, tick: number): number => clock.epochMs + ((tick - clock.baseTick) * 1000) / TICK_HZ["engine-room"];

export function makePairing(s: HeadlineSchedule | null, clock: HouseClock): PairingFn {
  return ({ tick, gameNo, prev }) => {
    const hasLlm = prev.some((p) => p.kind === "input");
    if (s && headlineActiveAt(s, wallMsOfTick(clock, tick))) {
      const [a, b] = s.models;
      const pair: [PlayerCfg, PlayerCfg] = [{ kind: "input", name: a }, { kind: "input", name: b }];
      return gameNo % 2 === 0 ? [pair[1], pair[0]] : pair;
    }
    // After the headline hour: the house engines come back at the first boundary, never another LLM game.
    return hasLlm ? [HOUSE_ENGINES[0], HOUSE_ENGINES[1]] : null;
  };
}
