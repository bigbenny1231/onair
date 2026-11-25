/**
 * Daily on-chain digest of the house dispute archive.
 *
 * The relay keeps each house window's signed events for a short retention (a disputer's evidence). So the operator cannot quietly edit an archived
 * window afterwards, every window is SEALED a short time after its verdict (events after that are not recorded) and its leaf is added to a
 * per-UTC-day ledger that outlives the window itself. Once a day has ended, its digest is the Merkle root over that day's leaves; the house runner
 * posts `onair-archive-v1 <day> <count> <root> <prevRoot>` on chain (SPL Memo, signed by the house keeper) and the relay serves the day's leaves and an
 * inclusion proof per window. A disputer who saved a window checks it with `verifyArchiveWindow` (packages/house-sim/src/archive.ts, same algorithm):
 * leaf = sha256 of the window's canonical JSON, proof against the day's root, root against the memo on chain.
 *
 * Merkle rule (as the Bridge's evidence roots): leaf = sha256(0x00 || item), node = sha256(0x01 || left || right), an odd node moves up. The item is the
 * window's own sha256. Leaves of a day are ordered by (channel, windowId). The root of an empty day is not posted.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const ARCHIVE_DIGEST_VERSION = 1;
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const sha = (...b: Uint8Array[]) => { const h = createHash("sha256"); for (const x of b) h.update(x); return new Uint8Array(h.digest()); };
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

/** JSON with sorted keys and no spaces (the same bytes whoever serialises the window). */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

export interface SealedWindow { channel: string; windowId: number; live: unknown[]; events: unknown[]; settled: boolean; truncated: boolean; firstAt?: number; lastAt?: number }

/** The leaf (hex) of a window: sha256 of its canonical public form (channel, windowId, live, events, settled, truncated). */
export function windowLeaf(w: SealedWindow): string {
  const { channel, windowId, live, events, settled, truncated } = w;
  return hex(sha(new TextEncoder().encode(canonical({ v: ARCHIVE_DIGEST_VERSION, channel, windowId, live, events, settled, truncated }))));
}

const LEAF = Uint8Array.of(0), NODE = Uint8Array.of(1);
export function merkleRoot(items: string[]): string {
  if (!items.length) throw new Error("empty day");
  let level: Uint8Array[] = items.map((i) => sha(LEAF, unhex(i)));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha(NODE, level[i]!, level[i + 1]!) : level[i]!);
    level = next;
  }
  return hex(level[0]!);
}
/** Sibling hashes from a leaf to the root: [{hash, left}] where `left` says the sibling sits on the left. */
export function merkleProof(items: string[], index: number): { hash: string; left: boolean }[] {
  let level: Uint8Array[] = items.map((i) => sha(LEAF, unhex(i)));
  const path: { hash: string; left: boolean }[] = [];
  let at = index;
  while (level.length > 1) {
    const sib = at ^ 1;
    if (sib < level.length) path.push({ hash: hex(level[sib]!), left: sib < at });
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha(NODE, level[i]!, level[i + 1]!) : level[i]!);
    level = next;
    at = Math.floor(at / 2);
  }
  return path;
}
export function foldProof(leaf: string, path: { hash: string; left: boolean }[]): string {
  let cur: Uint8Array = sha(LEAF, unhex(leaf));
  for (const p of path) cur = p.left ? sha(NODE, unhex(p.hash), cur) : sha(NODE, cur, unhex(p.hash));
  return hex(cur);
}

export interface LedgerRow { day: string; channel: string; windowId: number; leaf: string; sealedAt: number }
export interface DayDigest { v: 1; day: string; count: number; root: string; complete: boolean; leaves: { channel: string; windowId: number; leaf: string }[] }

export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The per-day ledger of sealed windows: append-only JSON lines on disk (when a path is given), kept `keepDays` days. */
export class DigestLedger {
  private rows = new Map<string, LedgerRow>(); // `${channel}:${windowId}`
  private readonly path: string | undefined;
  private readonly now: () => number;
  private readonly keepDays: number;
  constructor(path: string | undefined, now: () => number, keepDays = 60) {
    this.path = path;
    this.now = now;
    this.keepDays = keepDays;
    if (path && existsSync(path)) {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line) continue;
        try {
          const r = JSON.parse(line) as LedgerRow;
          if (r && /^\d{4}-\d{2}-\d{2}$/.test(r.day) && typeof r.channel === "string" && Number.isSafeInteger(r.windowId) && /^[0-9a-f]{64}$/.test(r.leaf)) this.rows.set(`${r.channel}:${r.windowId}`, r);
        } catch { /* a torn last line */ }
      }
      this.prune(true);
    }
  }
  private prune(rewrite = false) {
    const cutoff = utcDay(this.now() - this.keepDays * 86_400_000);
    let dropped = 0;
    for (const [k, r] of this.rows) if (r.day < cutoff) { this.rows.delete(k); dropped++; }
    if (rewrite && dropped && this.path) {
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, [...this.rows.values()].map((r) => JSON.stringify(r)).join("\n") + (this.rows.size ? "\n" : ""));
      renameSync(tmp, this.path);
    }
  }
  /** Adds a sealed window once (a window is sealed exactly once; a repeat is ignored). */
  add(channel: string, windowId: number, leaf: string, sealedAt: number): boolean {
    const k = `${channel}:${windowId}`;
    if (this.rows.has(k)) return false;
    const row: LedgerRow = { day: utcDay(sealedAt), channel, windowId, leaf, sealedAt };
    this.rows.set(k, row);
    if (this.path) {
      try { mkdirSync(dirname(this.path), { recursive: true }); appendFileSync(this.path, JSON.stringify(row) + "\n"); } catch { /* memory still has it */ }
    }
    return true;
  }
  rowOf(channel: string, windowId: number): LedgerRow | undefined { return this.rows.get(`${channel}:${windowId}`); }
  days(): string[] { return [...new Set([...this.rows.values()].map((r) => r.day))].sort(); }
  digest(day: string): DayDigest | undefined {
    const leaves = [...this.rows.values()].filter((r) => r.day === day).sort((a, b) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : a.windowId - b.windowId)).map((r) => ({ channel: r.channel, windowId: r.windowId, leaf: r.leaf }));
    if (!leaves.length) return undefined;
    return { v: 1, day, count: leaves.length, root: merkleRoot(leaves.map((l) => l.leaf)), complete: day < utcDay(this.now()), leaves };
  }
  proof(channel: string, windowId: number): { day: string; leaf: string; index: number; path: { hash: string; left: boolean }[]; root: string; complete: boolean } | undefined {
    const r = this.rows.get(`${channel}:${windowId}`);
    const d = r && this.digest(r.day);
    if (!r || !d) return undefined;
    const index = d.leaves.findIndex((l) => l.channel === channel && l.windowId === windowId);
    return { day: r.day, leaf: r.leaf, index, path: merkleProof(d.leaves.map((l) => l.leaf), index), root: d.root, complete: d.complete };
  }
}

/** The memo text the house runner posts for a finished day. `prevRoot` chains the days (the previous posted day's root, or 64 zeros). */
export const memoText = (d: { day: string; count: number; root: string }, prevRoot = "0".repeat(64)) => `onair-archive-v1 ${d.day} ${d.count} ${d.root} ${prevRoot}`;
export function parseMemo(text: string): { day: string; count: number; root: string; prevRoot: string } | null {
  const m = /^onair-archive-v1 (\d{4}-\d{2}-\d{2}) (\d{1,9}) ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(text);
  return m ? { day: m[1]!, count: Number(m[2]), root: m[3]!, prevRoot: m[4]! } : null;
}
