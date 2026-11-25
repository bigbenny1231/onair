/**
 * P4-03 (OFF-HOUSE-KEEPERS-7): the operator no longer authors the Higher or Lower pack.
 *
 * The fact sets (the dataset) are public and their Merkle root is committed in the house config root (part `hilo.dataset`). A pack is a pure
 * function of (dataset root, a drand beacon signature published after the dataset was committed; the pack id is hilo-<round>): pairings, order and salts all
 * derive from it, so neither the operator nor anyone close to it can know or choose the questions before that round exists. The beacon is the
 * lock round of the channel's latest window, so it is also fixed on chain (Call.drand_round) and cannot be ground. verify() re-derives the pack.
 */
import { ByteWriter, bytesToHex, hexToBytes, sha256, utf8ToBytes } from "../bytes.ts";
import { merkleRoot } from "../feed.ts";
import { buildPack, type FactSet, type Pack, type PackSecrets } from "./pack.ts";

export const TAG_DATASET_LEAF = "ONAIR/HILO/DATASET/v1";
export const TAG_PACK_SEED = "ONAIR/HILO/PACKSEED/v1";
export const TAG_PACK_SALT = "ONAIR/HILO/PACKSALT/v1";
export const HILO_DATASET_PART = "hilo.dataset";

/** Where a pack's randomness came from: a drand round and its BLS signature (verified by verify()). */
export interface PackSeed {
  round: number;
  signature: string;
  packId: string;
  count: number;
  /** The on-chain call (its address) whose lock round is `round`: lets a verifier pin the seed however many calls sit in between. Absent for the first pack after a fresh start. Not hashed into the pack. */
  call?: string;
}

export function datasetRoot(sets: FactSet[]): Uint8Array {
  const leaves: Uint8Array[] = [];
  for (const s of sets) {
    for (const f of s.facts) {
      leaves.push(new ByteWriter().ascii(TAG_DATASET_LEAF).str16(s.id).str16(s.measure).str16(s.comparative).str16(s.source).str16(f.name).u64(f.value).str16(f.unit).finish());
    }
  }
  return merkleRoot(leaves);
}

export const datasetRootHex = (sets: FactSet[]): string => bytesToHex(datasetRoot(sets));

/** The pack id is a function of the seed round, never free text (a free packId could be ground until the first questions suit the operator). */
export const hiloPackId = (round: number): string => `hilo-${round}`;

/** Pack = f(dataset, beacon signature): the same inputs give the same pack anywhere. packId must be hilo-<round>. */
export function derivePack(sets: FactSet[], seed: PackSeed, title = "Higher or Lower Live"): { pack: Pack; secrets: PackSecrets } {
  if (seed.packId !== hiloPackId(seed.round)) throw new Error(`pack id must be ${hiloPackId(seed.round)}, derived from the seed round`);
  const sig = hexToBytes(seed.signature);
  if (sig.length !== 48) throw new Error("pack seed signature must be a 48-byte drand signature");
  const rootBytes = datasetRoot(sets);
  const packSeed = sha256(new ByteWriter().ascii(TAG_PACK_SEED).bytes(rootBytes, 32).bytes(sig, 48).u32(seed.count).str16(seed.packId).finish());
  return buildPack({
    packId: seed.packId,
    title,
    sets,
    count: seed.count,
    seed: packSeed,
    salt: (i) => sha256(utf8ToBytes(TAG_PACK_SALT), packSeed, new ByteWriter().u32(i).finish()),
  });
}
