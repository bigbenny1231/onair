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
export interface SignatureRow { signature: string; err?: unknown; memo?: string | null; blockTime?: number | null }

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
 * ZR5 (L5): the signature history of EVERY pinned keeper (the memo may be signed by the stream's authority rather than its operator), each paged back until a
 * row is older than `sinceSec` (unix seconds) or the history ends. `complete` is false only when `maxPages` ran out first (a very busy keeper): the caller must
 * say so, since a day's digest could be missing from an incomplete scan. Rows are de-duplicated by signature.
 */
export async function scanKeeperHistory(
  getSigs: (keeper: string, o: { limit: number; before?: string }) => Promise<SignatureRow[]>,
  keepers: string[],
  sinceSec: number,
  o: { pageSize?: number; maxPages?: number } = {},
): Promise<{ rows: SignatureRow[]; complete: boolean }> {
  const pageSize = o.pageSize ?? 1000, maxPages = o.maxPages ?? 400;
  const bySig = new Map<string, SignatureRow>();
  let complete = true;
  for (const keeper of new Set(keepers)) {
    let before: string | undefined;
    let done = false;
    for (let page = 0; page < maxPages && !done; page++) {
      const part = await getSigs(keeper, { limit: pageSize, ...(before ? { before } : {}) });
      for (const r of part) if (!bySig.has(r.signature)) bySig.set(r.signature, r);
      const oldest = part.at(-1)?.blockTime;
      if (part.length < pageSize || (oldest !== undefined && oldest !== null && oldest < sinceSec)) done = true;
      else before = part.at(-1)!.signature;
    }
    if (!done) complete = false;
  }
  return { rows: [...bySig.values()], complete };
}

/** A digest memo that passed `authenticateMemoTx` (a successful transaction, one memo instruction, signed by a pinned keeper). */
export interface AuthDigest { signature: string; memo: NonNullable<ReturnType<typeof parseArchiveMemo>>; signer: string }

/**
 * ZR5 (M3): `getSignaturesForAddress(keeper)` lists every successful transaction that MENTIONS the keeper, not only the ones it signed, so a row's
 * memo text proves nothing (anyone can post a fake digest memo and name the keeper as a read-only account). Every candidate row that carries a digest
 * memo is therefore fetched (`fetchTx` = getTransaction jsonParsed) and counted only when `authenticateMemoTx` accepts it; everything else is ignored.
 * `concurrency` bounds the parallel fetches. A fetch that fails (RPC error) throws: a day must not be judged on a partial history.
 */
export async function authenticateDigestRows(
  rows: SignatureRow[],
  keepers: string[],
  fetchTx: (signature: string) => Promise<ParsedMemoTx | null | undefined>,
  concurrency = 6,
): Promise<{ digests: AuthDigest[]; ignored: number }> {
  const cands: SignatureRow[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if ((r.err !== null && r.err !== undefined) || seen.has(r.signature)) continue;
    if (memosOfSignatureRow(r).some((t) => parseArchiveMemo(t))) { seen.add(r.signature); cands.push(r); }
  }
  const digests: AuthDigest[] = [];
  let ignored = 0;
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= cands.length) return;
      const r = cands[i]!;
      const auth = authenticateMemoTx(await fetchTx(r.signature), keepers);
      const memo = auth.ok ? parseArchiveMemo(auth.memo!) : null;
      if (auth.ok && memo) digests.push({ signature: r.signature, memo, signer: auth.signer! });
      else ignored += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, cands.length)) }, worker));
  return { digests, ignored };
}

const sameDigest = (a: AuthDigest["memo"], b: AuthDigest["memo"]) => a.day === b.day && a.count === b.count && a.root === b.root && a.prevRoot === b.prevRoot;

/**
 * Over the AUTHENTICATED digests of the house keeper(s) (see `authenticateDigestRows`): the day must have one digest. An honest duplicate (the poster's first
 * post landed after a timeout and the next tick posted the same text again, L2) is the SAME digest and is accepted; a second digest with another root, count
 * or prevRoot is a fork and fails. `signature` must be one of the day's posts, and when the previous day's digest is in the history, the memo's prevRoot must
 * be that day's root (the days form a chain).
 */
export function checkDayMemoChain(digests: AuthDigest[], day: string, signature: string, memoText: string): { ok: boolean; detail: string; note?: string } {
  const forDay = digests.filter((d) => d.memo.day === day);
  if (forDay.length === 0) return { ok: false, detail: `no authenticated digest memo for ${day} in the keeper's history` };
  if (forDay.some((d) => !sameDigest(d.memo, forDay[0]!.memo))) return { ok: false, detail: `the house keeper posted different digests for ${day} (a fork: ${forDay.map((d) => d.memo.root.slice(0, 8)).join(", ")}); exactly one digest is required` };
  if (!forDay.some((d) => d.signature === signature)) return { ok: false, detail: `the digest memo of ${day} in the keeper's history is another transaction (${forDay[0]!.signature})` };
  const mine = parseArchiveMemo(memoText);
  if (!mine) return { ok: false, detail: "the memo is not an onair-archive-v1 digest" };
  if (!sameDigest(mine, forDay[0]!.memo)) return { ok: false, detail: "the memo text is not the one the keeper posted" };
  const dup = forDay.length > 1 ? ` (posted ${forDay.length} times with identical text)` : "";
  const prevDays = digests.filter((d) => d.memo.day < day);
  if (prevDays.length) {
    const lastDay = prevDays.reduce((m, d) => (d.memo.day > m ? d.memo.day : m), "");
    const prev = prevDays.filter((d) => d.memo.day === lastDay);
    if (prev.some((d) => !sameDigest(d.memo, prev[0]!.memo))) return { ok: false, detail: `the house keeper posted different digests for the previous day ${lastDay} (a fork)` };
    if (mine.prevRoot !== prev[0]!.memo.root) return { ok: false, detail: `the memo's prevRoot is not the root of the previous digest (${lastDay}): the day chain is broken` };
    return { ok: true, detail: `the only digest of ${day}${dup}; it chains to ${lastDay}` };
  }
  return { ok: true, detail: `the only digest of ${day}${dup} in the scanned history`, note: mine.prevRoot === "0".repeat(64) ? "no earlier digest in the scanned history (prevRoot is the zero root: the first day)" : "no earlier digest in the scanned history to check prevRoot against" };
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
