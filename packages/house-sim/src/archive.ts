/**
 * Checking an archived house window against the daily on-chain archive digest (services/relay/src/archive-digest.ts is the writer side; the algorithm is
 * the same and both are tested on one fixture).
 *
 * A disputer saves the window the relay serves at /house/archive/<channel>/<windowId>.json while it is still kept (a couple of hours after its verdict).
 * Later the operator cannot change it without breaking the digest the house runner posted on chain (an SPL Memo `onair-archive-v1 <day> <count> <root> <prevRoot>`
 * signed by the house keeper). To check a saved window:
 *   1. `archiveWindowLeaf(window)`: the sha256 of its canonical public form;
 *   2. the relay's proof (/house/archive/proof/<channel>/<windowId>.json: leaf, path) folds to the day's root: `foldArchiveProof(leaf, path)`;
 *   3. that root is the one in the memo on chain: `parseArchiveMemo(memoText).root`.
 * `verifyArchiveWindow` does all three and says which one fails.
 */
import { sha256, bytesToHex, hexToBytes } from "./bytes.ts";

const LEAF = Uint8Array.of(0), NODE = Uint8Array.of(1);

/** JSON with sorted keys and no spaces. */
export function archiveCanonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(archiveCanonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${archiveCanonical(o[k])}`).join(",")}}`;
}

export interface ArchivedWindow { channel: string; windowId: number; live: unknown[]; events: unknown[]; settled: boolean; truncated: boolean }
export interface ArchiveProof { leaf: string; path: { hash: string; left: boolean }[]; root: string; day: string }

export function archiveWindowLeaf(w: ArchivedWindow): string {
  const { channel, windowId, live, events, settled, truncated } = w;
  return bytesToHex(sha256(new TextEncoder().encode(archiveCanonical({ v: 1, channel, windowId, live, events, settled, truncated }))));
}
/** The day's root over its leaves (hex, in the relay's order): leaf = sha256(0x00 || item), node = sha256(0x01 || l || r), an odd node moves up. */
export function archiveMerkleRoot(items: string[]): string {
  if (!items.length) throw new Error("empty day");
  let level: Uint8Array[] = items.map((i) => sha256(LEAF, hexToBytes(i)));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha256(NODE, level[i]!, level[i + 1]!) : level[i]!);
    level = next;
  }
  return bytesToHex(level[0]!);
}
export function foldArchiveProof(leaf: string, path: { hash: string; left: boolean }[]): string {
  let cur: Uint8Array = sha256(LEAF, hexToBytes(leaf));
  for (const p of path) cur = p.left ? sha256(NODE, hexToBytes(p.hash), cur) : sha256(NODE, cur, hexToBytes(p.hash));
  return bytesToHex(cur);
}
export function parseArchiveMemo(text: string): { day: string; count: number; root: string; prevRoot: string } | null {
  const m = /^onair-archive-v1 (\d{4}-\d{2}-\d{2}) (\d{1,9}) ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(text);
  return m ? { day: m[1]!, count: Number(m[2]), root: m[3]!, prevRoot: m[4]! } : null;
}

/** `memoText` is the text of the on-chain memo for the proof's day. Returns the first failing step, or ok. */
export function verifyArchiveWindow(window: ArchivedWindow, proof: ArchiveProof, memoText: string): { ok: boolean; step?: "window" | "proof" | "memo"; detail: string } {
  const leaf = archiveWindowLeaf(window);
  if (leaf !== proof.leaf.toLowerCase()) return { ok: false, step: "window", detail: "the saved window does not hash to the leaf the relay committed to: it was changed" };
  const root = foldArchiveProof(leaf, proof.path);
  if (root !== proof.root.toLowerCase()) return { ok: false, step: "proof", detail: "the inclusion path does not lead to the day's root" };
  const memo = parseArchiveMemo(memoText);
  if (!memo) return { ok: false, step: "memo", detail: "the memo is not an onair-archive-v1 digest" };
  if (memo.day !== proof.day) return { ok: false, step: "memo", detail: `the memo is for ${memo.day}, the proof for ${proof.day}` };
  if (memo.root !== root) return { ok: false, step: "memo", detail: "the day's root is not the one posted on chain" };
  return { ok: true, detail: `window ${window.channel}:${window.windowId} is in the ${memo.day} archive digest posted on chain (${memo.count} windows)` };
}
