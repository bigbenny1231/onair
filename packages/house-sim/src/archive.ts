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

/* ---------------- authenticating the memo (who posted it, did it land, is it the only one) ---------------- */

export const ARCHIVE_MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

/** The slice of a `getTransaction(..., {encoding: "jsonParsed"})` result these checks read. */
export interface ParsedMemoTx {
  meta?: { err?: unknown } | null;
  transaction?: { message?: { accountKeys?: ({ pubkey?: string; signer?: boolean } | string)[]; instructions?: { program?: string; programId?: string; parsed?: unknown }[] } };
}
/** A row of `getSignaturesForAddress` (the memo field reads `[<len>] <text>`, several memos joined by `; `). */
export interface SignatureRow { signature: string; err?: unknown; memo?: string | null }

/** The memo text(s) a getSignaturesForAddress row carries. */
export function memosOfSignatureRow(row: SignatureRow): string[] {
  if (!row.memo) return [];
  return String(row.memo).split("; ").map((m) => m.replace(/^\[\d+\]\s/, ""));
}

/**
 * The digest memo of a transaction, accepted only when the transaction SUCCEEDED, carries exactly one SPL Memo instruction, and was signed by one of
 * `keepers` (the house keeper, pinned from outside the relay: a --keeper flag or the stream's operator/authority read from the chain). Anyone can post a memo
 * with any text from any wallet, so the text alone proves nothing.
 */
export function authenticateMemoTx(tx: ParsedMemoTx | null | undefined, keepers: string[]): { ok: boolean; memo?: string; signer?: string; detail: string } {
  if (!tx) return { ok: false, detail: "the memo transaction was not found on this cluster" };
  if (tx.meta?.err !== null && tx.meta?.err !== undefined) return { ok: false, detail: "the memo transaction FAILED on chain, it is not a posted digest" };
  const memos = (tx.transaction?.message?.instructions ?? []).filter((i) => i.program === "spl-memo" || i.programId === ARCHIVE_MEMO_PROGRAM);
  if (memos.length !== 1) return { ok: false, detail: `the transaction has ${memos.length} memo instructions (exactly one is required)` };
  const text = memos[0]!.parsed;
  if (typeof text !== "string") return { ok: false, detail: "the memo instruction is not text" };
  if (!keepers.length) return { ok: false, detail: "no house keeper is pinned (--keeper, or the stream's operator from the chain), so the memo's signer cannot be checked" };
  const signers = (tx.transaction?.message?.accountKeys ?? []).filter((k) => typeof k !== "string" && k.signer).map((k) => (k as { pubkey?: string }).pubkey);
  const signer = signers.find((s) => s && keepers.includes(s));
  if (!signer) return { ok: false, detail: `the memo was not signed by the house keeper (signers: ${signers.join(", ") || "none"})` };
  return { ok: true, memo: text, signer, detail: `memo signed by the house keeper ${signer}` };
}

/**
 * Over the keeper's own signature history: exactly one successful digest memo for `day` may exist, and it must be `signature`; and when the previous day's
 * memo is in the scanned history, the memo's prevRoot must be that day's root (the days form a chain: a re-posted or forked day is visible). `rows` is the
 * keeper's getSignaturesForAddress history (newest first), as far as it was scanned.
 */
export function checkDayMemoChain(rows: SignatureRow[], day: string, signature: string, memoText: string): { ok: boolean; detail: string; note?: string } {
  const digests: { signature: string; memo: NonNullable<ReturnType<typeof parseArchiveMemo>> }[] = [];
  for (const r of rows) {
    if (r.err !== null && r.err !== undefined) continue;
    for (const t of memosOfSignatureRow(r)) { const m = parseArchiveMemo(t); if (m) digests.push({ signature: r.signature, memo: m }); }
  }
  const forDay = digests.filter((d) => d.memo.day === day);
  if (forDay.length !== 1) return { ok: false, detail: `the house keeper posted ${forDay.length} successful digest memos for ${day} (exactly one is required)` };
  if (forDay[0]!.signature !== signature) return { ok: false, detail: `the only digest memo of ${day} in the keeper's history is another transaction (${forDay[0]!.signature})` };
  const mine = parseArchiveMemo(memoText);
  if (!mine) return { ok: false, detail: "the memo is not an onair-archive-v1 digest" };
  const before = digests.filter((d) => d.memo.day < day).sort((a, b) => (a.memo.day < b.memo.day ? 1 : -1));
  if (before.length) {
    if (mine.prevRoot !== before[0]!.memo.root) return { ok: false, detail: `the memo's prevRoot is not the root of the previous digest (${before[0]!.memo.day}): the day chain is broken` };
    return { ok: true, detail: `the only digest memo of ${day}; it chains to ${before[0]!.memo.day}` };
  }
  return { ok: true, detail: `the only digest memo of ${day} in the scanned history`, note: mine.prevRoot === "0".repeat(64) ? "no earlier digest in the scanned history (prevRoot is the zero root: the first day)" : "no earlier digest in the scanned history to check prevRoot against" };
}

/**
 * The outcome the house's replay must end in: the verdict's ORIGINAL outcome once a dispute overturned it, or once a dispute LAPSED (R4 NF-A: FINAL, outcome VOID,
 * original YES / NO: the call then settles on the original outcome), else the verdict's outcome.
 */
export function houseSignedOutcome(v: { status: number; outcome: number; original_outcome?: number }): "YES" | "NO" | "VOID" | "" {
  const orig = Number(v.original_outcome ?? 0);
  const code = (v.status === 4 && orig) || (v.status === 2 && Number(v.outcome) === 3 && (orig === 1 || orig === 2)) ? orig : Number(v.outcome);
  return (["", "YES", "NO", "VOID"][code] ?? "") as "YES" | "NO" | "VOID" | "";
}
