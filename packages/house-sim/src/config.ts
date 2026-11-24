/** Versions and the house config root ("before air" fingerprint of everything that affects play). */
import { ByteWriter, sha256 } from "./bytes.ts";
import { TAG_CONFIG } from "./feed.ts";

export const SIM_VERSION = "house-sim/0.1.0";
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
