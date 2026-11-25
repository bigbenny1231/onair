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
import { archiveMerkleRoot, archiveWindowLeaf, authenticateMemoTx, checkDayMemoChain, houseSignedOutcome } from "../src/archive.ts";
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
  it("requires exactly one successful digest memo for the day, and the previous day's root as prevRoot", () => {
    const m = (day: string, root: string, prev: string) => `[80] onair-archive-v1 ${day} 3 ${root} ${prev}`;
    const prevRoot = "bb".repeat(32), root = "cc".repeat(32);
    const rows = [{ signature: "S2", memo: m(DAY, root, prevRoot) }, { signature: "S1", memo: m("2026-11-24", prevRoot, "00".repeat(32)) }, { signature: "X", memo: null }];
    const mine = `onair-archive-v1 ${DAY} 3 ${root} ${prevRoot}`;
    expect(checkDayMemoChain(rows, DAY, "S2", mine)).toMatchObject({ ok: true });
    expect(checkDayMemoChain([...rows, { signature: "S3", memo: m(DAY, "dd".repeat(32), prevRoot) }], DAY, "S2", mine).ok).toBe(false); // a second digest for the day
    expect(checkDayMemoChain([...rows, { signature: "S3", memo: m(DAY, "dd".repeat(32), prevRoot), err: { InstructionError: 1 } }], DAY, "S2", mine).ok).toBe(true); // a failed one does not count
    expect(checkDayMemoChain(rows, DAY, "S9", mine).ok).toBe(false); // the unique memo is another tx
    expect(checkDayMemoChain(rows, DAY, "S2", `onair-archive-v1 ${DAY} 3 ${root} ${"ee".repeat(32)}`).detail).toMatch(/chain is broken/);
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
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const q = JSON.parse(body);
        const result = q.method === "getTransaction" ? (txs.get(q.params[0]) ?? null) : q.method === "getSignaturesForAddress" ? history : null;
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
    expect(ok.stdout).toMatch(/OK .*exactly one digest memo/);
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
    expect(twice.stdout).toMatch(/2 successful digest memos/);
    history = history.slice(1);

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
