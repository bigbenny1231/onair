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
  /** The same rows by day, so a request touches only its own day (not every row of the 60 kept days). */
  private byDay = new Map<string, Map<string, LedgerRow>>();
  /** A COMPLETE day never changes (windows are sealed into the day they end in), so its sorted leaves, root and proof paths are built once. */
  private doneDays = new Map<string, { digest: DayDigest; leafIdx: Map<string, number>; proofs: Map<number, { hash: string; left: boolean }[]> }>();
  private lastPrune = 0;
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
          if (r && /^\d{4}-\d{2}-\d{2}$/.test(r.day) && typeof r.channel === "string" && Number.isSafeInteger(r.windowId) && /^[0-9a-f]{64}$/.test(r.leaf)) this.index(r);
        } catch { /* a torn last line */ }
      }
      this.prune(true);
    }
  }
  private index(r: LedgerRow) {
    const k = `${r.channel}:${r.windowId}`;
    const old = this.rows.get(k);
    if (old && old.day !== r.day) this.byDay.get(old.day)?.delete(k);
    this.rows.set(k, r);
    let d = this.byDay.get(r.day);
    if (!d) this.byDay.set(r.day, (d = new Map()));
    d.set(k, r);
    this.doneDays.delete(r.day);
  }
  /** Drops the days older than `keepDays` from memory (and, with `rewrite`, from the file). Runs at load and at most once an hour while the relay runs. */
  private prune(rewrite = false) {
    const cutoff = utcDay(this.now() - this.keepDays * 86_400_000);
    let dropped = 0;
    for (const day of [...this.byDay.keys()]) {
      if (day >= cutoff) continue;
      for (const k of this.byDay.get(day)!.keys()) { this.rows.delete(k); dropped++; }
      this.byDay.delete(day);
      this.doneDays.delete(day);
    }
    this.lastPrune = this.now();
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
    if (this.now() - this.lastPrune > 3_600_000) this.prune();
    const row: LedgerRow = { day: utcDay(sealedAt), channel, windowId, leaf, sealedAt };
    this.index(row);
    if (this.path) {
      try { mkdirSync(dirname(this.path), { recursive: true }); appendFileSync(this.path, JSON.stringify(row) + "\n"); } catch { /* memory still has it */ }
    }
    return true;
  }
  rowOf(channel: string, windowId: number): LedgerRow | undefined { return this.rows.get(`${channel}:${windowId}`); }
  days(): string[] { return [...this.byDay.keys()].sort(); }
  private build(day: string): { digest: DayDigest; leafIdx: Map<string, number>; proofs: Map<number, { hash: string; left: boolean }[]> } | undefined {
    const complete = day < utcDay(this.now());
    const hit = this.doneDays.get(day);
    if (hit) return hit;
    const rows = this.byDay.get(day);
    if (!rows?.size) return undefined;
    const leaves = [...rows.values()].sort((a, b) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : a.windowId - b.windowId)).map((r) => ({ channel: r.channel, windowId: r.windowId, leaf: r.leaf }));
    this.builds++;
    const built = { digest: { v: 1 as const, day, count: leaves.length, root: merkleRoot(leaves.map((l) => l.leaf)), complete, leaves }, leafIdx: new Map(leaves.map((l, i) => [`${l.channel}:${l.windowId}`, i])), proofs: new Map<number, { hash: string; left: boolean }[]>() };
    if (complete) this.doneDays.set(day, built); // only a finished day is immutable; today's is rebuilt per request (it is small and still growing)
    return built;
  }
  digest(day: string): DayDigest | undefined { return this.build(day)?.digest; }
  proof(channel: string, windowId: number): { day: string; leaf: string; index: number; path: { hash: string; left: boolean }[]; root: string; complete: boolean } | undefined {
    const r = this.rows.get(`${channel}:${windowId}`);
    const b = r && this.build(r.day);
    if (!r || !b) return undefined;
    const index = b.leafIdx.get(`${channel}:${windowId}`)!;
    let path = b.proofs.get(index);
    if (!path) { path = merkleProof(b.digest.leaves.map((l) => l.leaf), index); if (b.digest.complete) b.proofs.set(index, path); }
    return { day: r.day, leaf: r.leaf, index, path, root: b.digest.root, complete: b.digest.complete };
  }
  /** Rows held in memory (tests). */
  size(): number { return this.rows.size; }
  /** How many times a day's tree has been built since start (tests: a complete day is built once). */
  builds = 0;
}

/** The memo text the house runner posts for a finished day. `prevRoot` chains the days (the previous posted day's root, or 64 zeros). */
export const memoText = (d: { day: string; count: number; root: string }, prevRoot = "0".repeat(64)) => `onair-archive-v1 ${d.day} ${d.count} ${d.root} ${prevRoot}`;
export function parseMemo(text: string): { day: string; count: number; root: string; prevRoot: string } | null {
  const m = /^onair-archive-v1 (\d{4}-\d{2}-\d{2}) (\d{1,9}) ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(text);
  return m ? { day: m[1]!, count: Number(m[2]), root: m[3]!, prevRoot: m[4]! } : null;
}
