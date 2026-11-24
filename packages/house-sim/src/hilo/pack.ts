/**
 * Higher or Lower Live: committed packs (Grade C). Every question's answer is salted and hashed
 * before air; the leaves (question text + answer commitment) form a Merkle tree whose root goes on
 * chain. At verdict the house reveals answer and salt; anyone re-hashes them.
 */
import { ByteWriter, bytesToHex, hexToBytes, sha256, utf8ToBytes } from "../bytes.ts";
import { merkleProof, merkleRoot, verifyMerkleProof, type MerkleStep } from "../feed.ts";
import { Prng } from "../prng.ts";

export const TAG_HILO_ANSWER = "ONAIR/HILO/ANSWER/v1";
export const TAG_HILO_LEAF = "ONAIR/HILO/LEAF/v1";

export interface Fact {
  name: string;
  /** Integer value in `unit`. */
  value: number;
  unit: string;
}

export interface FactSet {
  id: string;
  /** e.g. "population, 2020 US census". */
  measure: string;
  /** Short noun for questions: "bigger", "taller". */
  comparative: string;
  source: string;
  facts: Fact[];
}

/** Public part of a pack question (shown at open). */
export type HiloQuestion =
  | { index: number; kind: "higher"; text: string; setId: string; item: string; reference: Fact }
  | { index: number; kind: "chain"; text: string; setId: string; items: string[]; start: Fact; need: number };

export interface PackEntry {
  question: HiloQuestion;
  /** hex sha256(TAG_HILO_ANSWER || str16 answer || salt) */
  commitment: string;
}

export interface Pack {
  v: 1;
  packId: string;
  title: string;
  entries: PackEntry[];
  /** hex Merkle root over the leaves. */
  root: string;
}

/** House-only secrets for a pack: never sent to viewers before each question's verdict. */
export interface PackSecrets {
  packId: string;
  answers: { answer: string; salt: string }[];
}

/** Canonical answer string: decimal integers joined by commas. */
export function answerString(values: number[]): string {
  for (const v of values) if (!Number.isSafeInteger(v) || v < 0) throw new Error("answers are non-negative integers");
  return values.join(",");
}

export function answerCommitment(answer: string, salt: Uint8Array): Uint8Array {
  if (salt.length !== 32) throw new Error("salt must be 32 bytes");
  return sha256(new ByteWriter().ascii(TAG_HILO_ANSWER).str16(answer).bytes(salt).finish());
}

export function leafBytes(q: HiloQuestion, commitment: Uint8Array): Uint8Array {
  return new ByteWriter().ascii(TAG_HILO_LEAF).u32(q.index).bytes(sha256(utf8ToBytes(canonicalQuestion(q))), 32).bytes(commitment, 32).finish();
}

/** Stable text form of every public field of a question. */
export function canonicalQuestion(q: HiloQuestion): string {
  if (q.kind === "higher") return ["higher", q.index, q.setId, q.text, q.item, q.reference.name, q.reference.value, q.reference.unit].join("\u001f");
  return ["chain", q.index, q.setId, q.text, q.items.join("\u001e"), q.start.name, q.start.value, q.start.unit, q.need].join("\u001f");
}

/** Outcome of a question given its revealed answer. */
export function hiloOutcome(q: HiloQuestion, answer: string): "YES" | "NO" {
  const vals = answer.split(",").map((s) => {
    if (!/^\d+$/.test(s)) throw new Error("bad answer encoding");
    return Number(s);
  });
  if (q.kind === "higher") {
    if (vals.length !== 1) throw new Error("higher question needs one value");
    return vals[0]! > q.reference.value ? "YES" : "NO";
  }
  if (vals.length !== q.items.length) throw new Error("chain answer length mismatch");
  let prev = q.start.value;
  let chain = 0;
  for (const v of vals) {
    if (v > prev) {
      chain += 1;
      prev = v;
    } else break;
  }
  return chain >= q.need ? "YES" : "NO";
}

export function chainLength(q: Extract<HiloQuestion, { kind: "chain" }>, values: number[]): number {
  let prev = q.start.value;
  let n = 0;
  for (const v of values) {
    if (v > prev) {
      n += 1;
      prev = v;
    } else break;
  }
  return n;
}

const fmt = (n: number) => n.toLocaleString("en-US");

/**
 * Build a pack from fact sets. `rng` decides pairings (seeded, so a pack is reproducible from its
 * seed); `saltSource` supplies 32-byte salts (crypto random on the house box).
 */
export function buildPack(opts: { packId: string; title: string; sets: FactSet[]; count: number; seed: Uint8Array; salt: (i: number) => Uint8Array; chainEvery?: number }): { pack: Pack; secrets: PackSecrets } {
  const rng = Prng.fromSeed(sha256(opts.seed));
  const entries: PackEntry[] = [];
  const answers: PackSecrets["answers"] = [];
  const chainEvery = opts.chainEvery ?? 5;
  for (let i = 0; i < opts.count; i++) {
    const set = opts.sets[i % opts.sets.length]!;
    const pool = set.facts;
    let q: HiloQuestion;
    let values: number[];
    if (chainEvery > 0 && i % chainEvery === chainEvery - 1 && pool.length >= 6) {
      const picks = pickDistinct(rng, pool.length, 6).map((k) => pool[k]!);
      // Start from the smallest pick so a chain of two lands about half the time.
      let lo = 0;
      for (let k = 1; k < picks.length; k++) if (picks[k]!.value < picks[lo]!.value) lo = k;
      const start = picks[lo]!;
      const items = picks.filter((_, k) => k !== lo);
      const need = 2;
      q = { index: i, kind: "chain", setId: set.id, items: items.map((f) => f.name), start, need, text: `From ${start.name} (${fmt(start.value)} ${start.unit}), does the ${set.comparative} chain reach ${need}? Next up: ${items.map((f) => f.name).join(", ")}` };
      values = items.map((f) => f.value);
    } else {
      const [a, b] = pickDistinct(rng, pool.length, 2).map((k) => pool[k]!) as [Fact, Fact];
      q = { index: i, kind: "higher", setId: set.id, item: a.name, reference: b, text: `Is ${a.name} ${set.comparative} than ${b.name} (${fmt(b.value)} ${b.unit})?` };
      values = [a.value];
    }
    const answer = answerString(values);
    const salt = opts.salt(i);
    entries.push({ question: q, commitment: bytesToHex(answerCommitment(answer, salt)) });
    answers.push({ answer, salt: bytesToHex(salt) });
  }
  const root = merkleRoot(entries.map((e) => leafBytes(e.question, hexToBytes(e.commitment))));
  return { pack: { v: 1, packId: opts.packId, title: opts.title, entries, root: bytesToHex(root) }, secrets: { packId: opts.packId, answers } };
}

function pickDistinct(rng: Prng, n: number, k: number): number[] {
  const out: number[] = [];
  while (out.length < k) {
    const v = rng.int(n);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

export function packProof(pack: Pack, index: number): MerkleStep[] {
  return merkleProof(
    pack.entries.map((e) => leafBytes(e.question, hexToBytes(e.commitment))),
    index,
  );
}

export function verifyPackEntry(root: string, entry: PackEntry, proof: MerkleStep[]): boolean {
  return verifyMerkleProof(leafBytes(entry.question, hexToBytes(entry.commitment)), proof, hexToBytes(root));
}

export function verifyReveal(entry: PackEntry, answer: string, saltHex: string): boolean {
  const c = answerCommitment(answer, hexToBytes(saltHex));
  return bytesToHex(c) === entry.commitment.toLowerCase();
}

/** Fraction of YES answers across a pack (house-side check that base rates sit in 30-60%). */
export function packYesRate(pack: Pack, secrets: PackSecrets): number {
  let yes = 0;
  pack.entries.forEach((e, i) => {
    if (hiloOutcome(e.question, secrets.answers[i]!.answer) === "YES") yes += 1;
  });
  return pack.entries.length ? yes / pack.entries.length : 0;
}
