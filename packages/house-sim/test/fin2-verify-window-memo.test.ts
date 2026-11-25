// fin-off2: verify-window authenticates the digest memo (successful tx, signed by the pinned keeper, the only digest of the day, chained) and compares an
// overturned verdict with the house's ORIGINAL outcome.
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { bytesToHex, concatBytes, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import { lockRound } from "../src/drand.ts";
import { archiveMerkleRoot, archiveWindowLeaf, authenticateDigestRows, authenticateMemoTx, checkDayMemoChain, houseSignedOutcome, scanKeeperHistory, type AuthDigest, type SignatureRow } from "../src/archive.ts";
import { verify } from "../src/verify.ts";
import { beacon, botballBundle, hiloBundle, LOCK_AT, seed, signer } from "./helpers.ts";

const SCRIPT = fileURLToPath(new URL("../../../scripts/verify-window.mjs", import.meta.url));
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const KEEPER = getAddressDecoder().decode(seed("fin2 keeper"));
const STRANGER = getAddressDecoder().decode(seed("fin2 stranger"));
const CALL = seed("fin2 verify-window call");
const callAddr = getAddressDecoder().decode(CALL);
const commit = (secret: string) => bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), CALL, hexToBytes(secret))));
const dir = mkdtempSync(join(tmpdir(), "verify-window-fin2-"));
const put = (name: string, v: unknown) => { const p = join(dir, name); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); return p; };
const run = (...a: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
  const c = spawn("node", [SCRIPT, ...(a.includes("--bundle") ? ["--local-test-chain", "house-sim-tests"] : []), ...a]);
  let stdout = "", stderr = "";
  c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
  c.on("close", (status) => resolve({ status, stdout, stderr }));
});

const DAY = "2026-11-25";
const txOf = (memo: string, signers: string[], err: unknown = null, memoCount = 1) => ({
  meta: { err },
  transaction: { message: { accountKeys: signers.map((pubkey) => ({ pubkey, signer: true })), instructions: Array.from({ length: memoCount }, () => ({ program: "spl-memo", programId: MEMO_PROGRAM, parsed: memo })) } },
});

describe("authenticateMemoTx / checkDayMemoChain / houseSignedOutcome (pure)", () => {
  const memo = `onair-archive-v1 ${DAY} 2 ${"aa".repeat(32)} ${"00".repeat(32)}`;
  it("accepts only a successful, single-memo transaction signed by a pinned keeper", () => {
    expect(authenticateMemoTx(txOf(memo, [KEEPER]), [KEEPER])).toMatchObject({ ok: true, memo, signer: KEEPER });
    expect(authenticateMemoTx(txOf(memo, [STRANGER]), [KEEPER]).ok).toBe(false); // any wallet can post a memo
    expect(authenticateMemoTx(txOf(memo, [KEEPER], { InstructionError: [0, "Custom"] }), [KEEPER]).detail).toMatch(/FAILED/); // a failed tx still shows its instruction
    expect(authenticateMemoTx(txOf(memo, [KEEPER], null, 2), [KEEPER]).ok).toBe(false);
    expect(authenticateMemoTx(txOf(memo, [KEEPER]), []).detail).toMatch(/no house keeper is pinned/);
    expect(authenticateMemoTx(null, [KEEPER]).ok).toBe(false);
  });
  it("requires exactly one authenticated digest for the day (an identical re-post counts once), and the previous day's root as prevRoot", () => {
    const d = (signature: string, day: string, root: string, prevRoot: string, count = 3): AuthDigest => ({ signature, signer: KEEPER, memo: { day, count, root, prevRoot } });
    const prevRoot = "bb".repeat(32), root = "cc".repeat(32);
    const digests = [d("S2", DAY, root, prevRoot), d("S1", "2026-11-24", prevRoot, "00".repeat(32))];
    const mine = `onair-archive-v1 ${DAY} 3 ${root} ${prevRoot}`;
    expect(checkDayMemoChain(digests, DAY, "S2", mine)).toMatchObject({ ok: true });
    expect(checkDayMemoChain([...digests, d("S3", DAY, "dd".repeat(32), prevRoot)], DAY, "S2", mine).detail).toMatch(/different digests/); // a fork
    // ZR5 (L2): the poster's first post landed after a timeout and the next tick posted the same text again: one digest, either signature
    const dup = [...digests, d("S2b", DAY, root, prevRoot)];
    expect(checkDayMemoChain(dup, DAY, "S2", mine)).toMatchObject({ ok: true });
    expect(checkDayMemoChain(dup, DAY, "S2b", mine)).toMatchObject({ ok: true });
    expect(checkDayMemoChain(digests, DAY, "S9", mine).ok).toBe(false); // the digest is another tx
    expect(checkDayMemoChain(digests, DAY, "S2", `onair-archive-v1 ${DAY} 3 ${root} ${"ee".repeat(32)}`).ok).toBe(false);
    expect(checkDayMemoChain([d("S1", "2026-11-24", prevRoot, "00".repeat(32))], DAY, "S2", mine).detail).toMatch(/no authenticated digest/);
    const noPrev = [d("S2", DAY, root, "ee".repeat(32))];
    expect(checkDayMemoChain([...noPrev, d("S1", "2026-11-24", prevRoot, "00".repeat(32))], DAY, "S2", `onair-archive-v1 ${DAY} 3 ${root} ${"ee".repeat(32)}`).detail).toMatch(/chain is broken/);
  });
  it("M3: only transactions the keeper signed count: a stranger's digest memo that merely lists the keeper is ignored, an RPC failure is not silent", async () => {
    const m = (root: string, prev = "00".repeat(32)) => `onair-archive-v1 ${DAY} 2 ${root} ${prev}`;
    const real = m("aa".repeat(32)), fake = m("99".repeat(32));
    const rows: SignatureRow[] = [
      { signature: "FAKE", memo: `[${fake.length}] ${fake}` }, { signature: "REAL", memo: `[${real.length}] ${real}` },
      { signature: "FAILED", memo: `[${real.length}] ${real}`, err: { InstructionError: 1 } }, { signature: "PLAIN", memo: null },
    ];
    const txsBy: Record<string, unknown> = { FAKE: txOf(fake, [STRANGER]), REAL: txOf(real, [KEEPER]) };
    const res = await authenticateDigestRows(rows, [KEEPER], async (sig) => txsBy[sig] as never);
    expect(res.digests.map((x) => x.signature)).toEqual(["REAL"]);
    expect(res.ignored).toBe(1);
    expect(checkDayMemoChain(res.digests, DAY, "REAL", real)).toMatchObject({ ok: true });
    await expect(authenticateDigestRows(rows, [KEEPER], async () => { throw new Error("rpc down"); })).rejects.toThrow(/rpc down/);
  });
  it("L5: every pinned keeper's history is scanned, paged back to the start of the day", async () => {
    const KEEPER2 = STRANGER;
    const mk = (n: number, base: number): SignatureRow[] => Array.from({ length: n }, (_, i) => ({ signature: `${base}-${i}`, blockTime: 10_000 - (base * 1000 + i) }));
    const calls: string[] = [];
    // keeper 1 is busy: 2500 rows (3 pages of 1000); keeper 2 holds one row
    const all1 = mk(2500, 1);
    const getSigs = async (k: string, o: { limit: number; before?: string }) => {
      calls.push(`${k === KEEPER ? "k1" : "k2"}${o.before ? ":" + o.before : ""}`);
      if (k !== KEEPER) return [{ signature: "K2ROW", blockTime: 9_000 }];
      const at = o.before ? all1.findIndex((r) => r.signature === o.before) + 1 : 0;
      return all1.slice(at, at + o.limit);
    };
    const full = await scanKeeperHistory(getSigs, [KEEPER, KEEPER2, KEEPER], 0);
    expect(full.complete).toBe(true);
    expect(full.rows.length).toBe(2501);
    expect(full.rows.some((r) => r.signature === "K2ROW")).toBe(true); // the second keeper's history is read too
    expect(calls.filter((c) => c.startsWith("k1")).length).toBe(3); // paged until the end, not stopped at page 1 (and a repeated keeper is read once)
    // stops once a row is older than the day's start
    const stop = await scanKeeperHistory(getSigs, [KEEPER], 10_000 - 1500);
    expect(stop.complete).toBe(true);
    expect(stop.rows.length).toBeLessThan(2500);
    // a page limit that runs out is reported, not hidden
    const capped = await scanKeeperHistory(getSigs, [KEEPER], 0, { maxPages: 2 });
    expect(capped.complete).toBe(false);
  });
  it("an overturned verdict is compared with the original outcome", () => {
    expect(houseSignedOutcome({ status: 2, outcome: 1, original_outcome: 0 })).toBe("YES");
    expect(houseSignedOutcome({ status: 4, outcome: 2, original_outcome: 1 })).toBe("YES");
    expect(houseSignedOutcome({ status: 4, outcome: 2, original_outcome: 0 })).toBe("NO");
  });
  it("a lapsed dispute (FINAL, VOID over YES / NO) settles on the original outcome (R4 NF-A)", () => {
    expect(houseSignedOutcome({ status: 2, outcome: 3, original_outcome: 1 })).toBe("YES");
    expect(houseSignedOutcome({ status: 2, outcome: 3, original_outcome: 2 })).toBe("NO");
    expect(houseSignedOutcome({ status: 2, outcome: 3, original_outcome: 0 })).toBe("VOID");
  });
});

async function world() {
  const b = await botballBundle();
  const solo = await verify(b, { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey), call: { pubkey: CALL, secretHash: commit(b.secret) } });
  const outcome = ["", "YES", "NO", "VOID"][b.verdict.outcome === "YES" ? 1 : b.verdict.outcome === "NO" ? 2 : 3]!;
  const chain = {
    call: callAddr, lockAt: LOCK_AT / 1000, openedAt: LOCK_AT / 1000 - 12, drandRound: lockRound(beacon.chain, LOCK_AT), questionHash: b.open.questionHash, secretHash: commit(b.secret),
    feedKey: bytesToHex(signer.publicKey), configRoot: b.configRoot, configCommittedAt: LOCK_AT / 1000 - 3600, openAnchor: solo.openAnchor!, openAnchorCommittedAt: LOCK_AT / 1000 - 8, evidenceRoot: b.verdict.checkpointRoot, outcome,
    keepers: [KEEPER],
  };
  return { b, chain, outcome };
}

describe("scripts/verify-window.mjs: the digest memo is authenticated", () => {
  let server: Server, url = "";
  // what the mock RPC serves: signature -> tx, and the keeper's history
  const txs = new Map<string, unknown>();
  let history: { signature: string; err?: unknown; memo?: string; blockTime?: number }[] = [];
  const historyBy = new Map<string, typeof history>();
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const q = JSON.parse(body);
        const result = q.method === "getTransaction" ? (txs.get(q.params[0]) ?? null) : q.method === "getSignaturesForAddress" ? (historyBy.get(q.params[0]) ?? history) : null;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(() => { server.close(); });

  it("rejects a forged memo (text, foreign signer, failed tx, a second digest) and accepts the keeper's only one; overturned compares with original_outcome", async () => {
    const { b, chain, outcome } = await world();
    const bundle = put("bundle.json", b);
    const win = { channel: b.channel, windowId: b.windowId, live: [], events: [{ type: "phase", phase: "open" }], settled: true, truncated: false };
    const leaf = archiveWindowLeaf(win);
    const other = bytesToHex(sha256(utf8ToBytes("another window")));
    const root = archiveMerkleRoot([other, leaf]);
    const proof = { leaf, root, day: DAY, path: [{ hash: bytesToHex(sha256(Uint8Array.of(0), hexToBytes(other))), left: true }] };
    const memo = `onair-archive-v1 ${DAY} 2 ${root} ${"00".repeat(32)}`;
    const base = ["--bundle", bundle, "--chain", put("chain.json", chain), "--archive", put("win.json", win), "--proof", put("proof.json", proof)];

    // 1. a memo copied as text proves nothing: refused unless the operator of the check accepts that explicitly
    const text = await run(...base, "--memo", memo);
    expect(text.status).toBe(1);
    expect(text.stdout).toMatch(/FAIL the memo text is authenticated/);
    const textOk = await run(...base, "--memo", memo, "--allow-unauthenticated-memo");
    expect(textOk.status).toBe(0);
    expect(textOk.stdout).toMatch(/NOT authenticated/);

    // 2. the keeper's own successful memo, the only one of the day
    txs.set("SIG_OK", txOf(memo, [KEEPER]));
    history = [{ signature: "SIG_OK", memo: `[${memo.length}] ${memo}`, blockTime: 1 }];
    const ok = await run(...base, "--rpc", url, "--memo-tx", "SIG_OK");
    expect(ok.stdout).toMatch(/OK .*signed by the house keeper/);
    expect(ok.stdout).toMatch(/OK .*exactly one digest exists/);
    expect(ok.stdout).toMatch(/RESULT: every requested check passed/);
    expect(ok.status).toBe(0);
    // found by itself from the keeper's history when no signature is given
    const auto = await run(...base, "--rpc", url);
    expect(auto.status).toBe(0);

    // 3. a forged digest from another wallet, a failed transaction, a keeper that posted twice
    txs.set("SIG_FORGED", txOf(memo, [STRANGER]));
    const forged = await run(...base, "--rpc", url, "--memo-tx", "SIG_FORGED");
    expect(forged.status).toBe(1);
    expect(forged.stdout).toMatch(/not signed by the house keeper/);
    txs.set("SIG_FAILED", txOf(memo, [KEEPER], { InstructionError: [0, "Custom"] }));
    const failed = await run(...base, "--rpc", url, "--memo-tx", "SIG_FAILED");
    expect(failed.status).toBe(1);
    expect(failed.stdout).toMatch(/FAILED on chain/);
    const forgedRoot = `onair-archive-v1 ${DAY} 2 ${"99".repeat(32)} ${"00".repeat(32)}`;
    txs.set("SIG_2", txOf(forgedRoot, [KEEPER]));
    history = [{ signature: "SIG_2", memo: `[${forgedRoot.length}] ${forgedRoot}`, blockTime: 2 }, ...history];
    const twice = await run(...base, "--rpc", url, "--memo-tx", "SIG_OK");
    expect(twice.status).toBe(1);
    expect(twice.stdout).toMatch(/different digests/);
    history = history.slice(1);

    // 3b. ZR5 M3: a stranger's digest memo that merely lists the keeper (it shows in the keeper's history) no longer breaks the day
    const strangerMemo = `onair-archive-v1 ${DAY} 2 ${"77".repeat(32)} ${"00".repeat(32)}`;
    txs.set("SIG_STRANGER", txOf(strangerMemo, [STRANGER]));
    history = [{ signature: "SIG_STRANGER", memo: `[${strangerMemo.length}] ${strangerMemo}`, blockTime: 3 }, ...history];
    const poisoned = await run(...base, "--rpc", url, "--memo-tx", "SIG_OK");
    expect(poisoned.stdout).toMatch(/RESULT: every requested check passed/);
    expect(poisoned.stdout).toMatch(/not signed by the keeper or did not succeed: ignored/);
    const poisonedAuto = await run(...base, "--rpc", url); // auto-discovery finds one memo, not two
    expect(poisonedAuto.status, poisonedAuto.stdout).toBe(0);
    // ZR5 L2: the same digest posted twice by the keeper (the first landed after a timeout) is still one digest
    txs.set("SIG_OK2", txOf(memo, [KEEPER]));
    history = [{ signature: "SIG_OK2", memo: `[${memo.length}] ${memo}`, blockTime: 4 }, ...history];
    const dupe = await run(...base, "--rpc", url, "--memo-tx", "SIG_OK");
    expect(dupe.stdout).toMatch(/posted 2 times with identical text/);
    expect(dupe.status, dupe.stdout).toBe(0);
    expect((await run(...base, "--rpc", url)).status).toBe(0);
    history = history.filter((r) => r.signature === "SIG_OK");

    // 3c. ZR5 L5: the memo was signed by the stream's authority (the second pinned keeper): that keeper's history is scanned too
    const KEEPER2 = STRANGER;
    txs.set("SIG_K2", txOf(memo, [KEEPER2]));
    historyBy.set(KEEPER, []);
    historyBy.set(KEEPER2, [{ signature: "SIG_K2", memo: `[${memo.length}] ${memo}`, blockTime: 5 }]);
    const two = await run("--bundle", bundle, "--chain", put("chain-2k.json", { ...chain, keepers: [KEEPER, KEEPER2] }), "--archive", put("win.json", win), "--proof", put("proof.json", proof), "--rpc", url);
    expect(two.status, two.stdout).toBe(0);
    historyBy.clear();

    // 4. a keeper that is not pinned for this call
    const nokeeper = await run("--bundle", bundle, "--chain", put("chain-nk.json", { ...chain, keepers: undefined }), "--archive", put("win.json", win), "--proof", put("proof.json", proof), "--rpc", url, "--memo-tx", "SIG_OK");
    expect(nokeeper.status).toBe(1);
    expect(nokeeper.stdout).toMatch(/no house keeper is pinned/);
    const flagged = await run("--bundle", bundle, "--chain", put("chain-nk.json", { ...chain, keepers: undefined }), "--archive", put("win.json", win), "--proof", put("proof.json", proof), "--rpc", url, "--memo-tx", "SIG_OK", "--keeper", KEEPER);
    expect(flagged.status).toBe(0);

    // 5. an overturned verdict: the chain holds the corrected outcome, the replay must match the house's ORIGINAL one
    const corrected = outcome === "YES" ? "NO" : "YES";
    const over = await run("--bundle", bundle, "--chain", put("chain-over.json", { ...chain, outcome: corrected, verdictStatus: 4, originalOutcome: outcome }));
    expect(over.status).toBe(0);
    expect(over.stdout).toMatch(/overturned by a dispute/);
    // R4 NF-A: a LAPSED dispute (FINAL, VOID over the original YES / NO) settles on the original outcome: the replay is compared with it, not with VOID
    const lapsed = await run("--bundle", bundle, "--chain", put("chain-lapsed.json", { ...chain, outcome: "VOID", verdictStatus: 2, originalOutcome: outcome }));
    expect(lapsed.status, lapsed.stdout).toBe(0);
    expect(lapsed.stdout).toMatch(/overturned by a dispute; the house signed/);
    const notOver = await run("--bundle", bundle, "--chain", put("chain-not.json", { ...chain, outcome: corrected, verdictStatus: 2 }));
    expect(notOver.status).toBe(1);
  }, 600_000);
});

describe("scripts/verify-window.mjs: the Hilo pack seed pin (fin-off2)", () => {
  it("pins to the round of a call named in the seed; the first pack after a fresh start passes and says its seed is not pinned; a wrong seed call fails", async () => {
    const b = await hiloBundle(3, 21);
    const solo = await verify(b, { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey), call: { pubkey: CALL, secretHash: commit(b.secret) } });
    const round = (b.question as { seed: { round: number } }).seed.round;
    const outcome = ["", "YES", "NO", "VOID"][b.verdict.outcome === "YES" ? 1 : b.verdict.outcome === "NO" ? 2 : 3]!;
    const chain = {
      call: callAddr, lockAt: LOCK_AT / 1000, openedAt: LOCK_AT / 1000 - 12, drandRound: lockRound(beacon.chain, LOCK_AT), questionHash: b.open.questionHash, secretHash: commit(b.secret),
      feedKey: bytesToHex(signer.publicKey), configRoot: b.configRoot, configCommittedAt: LOCK_AT / 1000 - 3600, openAnchor: solo.openAnchor!, openAnchorCommittedAt: LOCK_AT / 1000 - 8, evidenceRoot: b.verdict.checkpointRoot, outcome,
    };
    const bundle = put("hilo.json", b);
    const pinned = await run("--bundle", bundle, "--chain", put("h1.json", { ...chain, packSeedRound: round, packSeedStatus: "pinned" }));
    expect(pinned.status, pinned.stdout).toBe(0);
    expect(pinned.stdout).toMatch(/PINNED to the chain/);
    const fresh = await run("--bundle", bundle, "--chain", put("h2.json", { ...chain, packSeedStatus: "unpinned", packSeedDetail: "This is the first pack after the channel started" }));
    expect(fresh.status, fresh.stdout).toBe(0);
    expect(fresh.stdout).toMatch(/pack seed is NOT pinned to the chain/);
    expect(fresh.stdout).not.toMatch(/FAIL/);
    const wrong = await run("--bundle", bundle, "--chain", put("h3.json", { ...chain, packSeedRound: round + 1, packSeedStatus: "wrong", packSeedDetail: "The pack seed round is not the lock round of the call it names" }));
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toMatch(/FAIL the pack's seed is the lock round/);
  }, 600_000);
});
