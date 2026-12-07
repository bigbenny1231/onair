/** Versions and the house config root ("before air" fingerprint of everything that affects play). */
import { ByteWriter, sha256 } from "./bytes.ts";
import { TAG_CONFIG } from "./feed.ts";
import { BOTBALL_RULES_BY_SIM_VERSION } from "./botball/rules.ts";

/**
 * The sim version the live runner plays and commits in the config root. 0.1.1 adds the Botball corner referee
 * (botball/rules.ts); Engine Room and Higher or Lower are the same in every version.
 */
export const SIM_VERSION = "house-sim/0.1.1";
/** Every sim version verify() replays: a window replays under the rules its committed `sim.version` names. */
export const SIM_VERSIONS: readonly string[] = Object.keys(BOTBALL_RULES_BY_SIM_VERSION);
export const PHYSICS_VERSION = "@dimforge/rapier2d-deterministic-compat@0.21.0";
export const ENGINE_VERSION = "stockfish@19.0.1/stockfish-19-lite-single";

export interface ConfigPart {
  key: string;
  value: string;
}

/**
 * root = sha256(TAG_CONFIG || u16 n || for each part sorted by key: str16 key || [32] sha256(value)).
 * Parts: sim/physics/engine versions, question table hashes, coach prompts, model names, chess
 * config, pack roots. Order-independent by construction.
 */
export function houseConfigRoot(parts: ConfigPart[]): Uint8Array {
  const sorted = [...parts].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const w = new ByteWriter().ascii(TAG_CONFIG).u16(sorted.length);
  for (const p of sorted) w.str16(p.key).bytes(sha256(new TextEncoder().encode(p.value)), 32);
  return sha256(w.finish());
}

/** The `timing` config part. `openTimeoutMs` (the longest an open may take from bind to lock) bounds verify()'s bind replay (P4-06). */
export function timingPartValue(t: { OPEN_MS: number; WATCH_MS: number; VERDICT_MS: number; CHECKPOINT_MS: number; openTimeoutMs: number }): string {
  return JSON.stringify({ OPEN_MS: t.OPEN_MS, WATCH_MS: t.WATCH_MS, VERDICT_MS: t.VERDICT_MS, CHECKPOINT_MS: t.CHECKPOINT_MS, openTimeoutMs: t.openTimeoutMs });
}

/** The committed open timeout, or null when the config predates it (verify then uses its legacy bound). */
export function openTimeoutFromParts(parts: ConfigPart[]): number | null {
  const p = parts.find((x) => x.key === "timing");
  if (!p) return null;
  try {
    const n = (JSON.parse(p.value) as { openTimeoutMs?: unknown }).openTimeoutMs;
    return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= MAX_OPEN_TIMEOUT_MS ? n : null;
  } catch {
    return null;
  }
}

/** A config that commits a longer open timeout than this is refused (it would make verify() replay without limit). */
export const MAX_OPEN_TIMEOUT_MS = 300_000;
