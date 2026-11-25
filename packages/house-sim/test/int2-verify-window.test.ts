// Final integration: scripts/verify-window.mjs, the offline verifier of a house window (bundle + archive proof + on-chain anchor).
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { bytesToHex, concatBytes, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import { lockRound } from "../src/drand.ts";
import { archiveMerkleRoot, archiveWindowLeaf } from "../src/archive.ts";
import { verify } from "../src/verify.ts";
import { beacon, botballBundle, LOCK_AT, seed, signer } from "./helpers.ts";

const SCRIPT = fileURLToPath(new URL("../../../scripts/verify-window.mjs", import.meta.url));
const CALL = seed("int2 verify-window call");
const callAddr = getAddressDecoder().decode(CALL);
const commit = (secret: string) => bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), CALL, hexToBytes(secret))));
const dir = mkdtempSync(join(tmpdir(), "verify-window-"));
const put = (name: string, v: unknown) => { const p = join(dir, name); writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v)); return p; };
const run = (...a: string[]) => spawnSync("node", [SCRIPT, ...(a.includes("--bundle") ? ["--local-test-chain", "house-sim-tests"] : []), ...a], { encoding: "utf8", timeout: 240_000 });

async function world() {
  const b = await botballBundle();
  const solo = await verify(b, { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey), call: { pubkey: CALL, secretHash: commit(b.secret) } });
  const chain = {
    call: callAddr, lockAt: LOCK_AT / 1000, openedAt: LOCK_AT / 1000 - 12, drandRound: lockRound(beacon.chain, LOCK_AT), questionHash: b.open.questionHash, secretHash: commit(b.secret),
    feedKey: bytesToHex(signer.publicKey), configRoot: b.configRoot, configCommittedAt: LOCK_AT / 1000 - 3600, openAnchor: solo.openAnchor!, openAnchorCommittedAt: LOCK_AT / 1000 - 8, evidenceRoot: b.verdict.checkpointRoot, outcome: ["", "YES", "NO", "VOID"][b.verdict.outcome === "YES" ? 1 : b.verdict.outcome === "NO" ? 2 : 3],
  };
  return { b, chain };
}

describe("scripts/verify-window.mjs", () => {
  it("passes a Botball window pinned to the chain's facts, the open anchor and the on-chain archive digest; says what failed otherwise", async () => {
    const { b, chain } = await world();
    const bundle = put("bundle.json", b);
    const good = run("--bundle", bundle, "--chain", put("chain.json", chain));
    expect(good.stdout + good.stderr).toMatch(/RESULT: every requested check passed/);
    expect(good.status).toBe(0);
    expect(good.stdout).toMatch(/PINNED to the chain/);
    // the window the chain names differently: another feed key, a re-signed anchor, a wrong outcome
    const key = run("--bundle", bundle, "--chain", put("c1.json", { ...chain, feedKey: "00".repeat(32) }));
    expect(key.status).toBe(1);
    const anchor = run("--bundle", bundle, "--chain", put("c2.json", { ...chain, openAnchor: "11".repeat(32) }));
    expect(anchor.status).toBe(1);
    expect(anchor.stdout).toMatch(/FAIL/);
    const outcome = run("--bundle", bundle, "--chain", put("c3.json", { ...chain, outcome: chain.outcome === "YES" ? "NO" : "YES" }));
    expect(outcome.status).toBe(1);
    expect(outcome.stdout).toMatch(/verdict on chain is/);

    // the archive digest
    const win = { channel: b.channel, windowId: b.windowId, live: [], events: [{ type: "phase", phase: "open" }], settled: true, truncated: false };
    const leaf = archiveWindowLeaf(win);
    const other = bytesToHex(sha256(utf8ToBytes("another window")));
    const items = [other, leaf];
    const root = archiveMerkleRoot(items);
    // leaf is index 1; its sibling is index 0 (on the left)
    const proof = { leaf, root, day: "2026-11-25", path: [{ hash: bytesToHex(sha256(Uint8Array.of(0), hexToBytes(other))), left: true }] };
    const memo = `onair-archive-v1 2026-11-25 2 ${root} ${"00".repeat(32)}`;
    const ok = run("--bundle", bundle, "--chain", put("chain2.json", chain), "--archive", put("win.json", win), "--proof", put("proof.json", proof), "--memo", memo, "--allow-unauthenticated-memo");
    expect(ok.stdout).toMatch(/archive: the saved window is in the daily digest/);
    expect(ok.status).toBe(0);
    const changed = run("--bundle", bundle, "--chain", put("chain3.json", chain), "--archive", put("win2.json", { ...win, events: [{ type: "phase", phase: "tampered" }] }), "--proof", put("proof2.json", proof), "--memo", memo, "--allow-unauthenticated-memo");
    expect(changed.status).toBe(1);
    expect(changed.stdout).toMatch(/changed/);
    const wrongMemo = run("--bundle", bundle, "--chain", put("chain4.json", chain), "--archive", put("win3.json", win), "--proof", put("proof3.json", proof), "--memo", `onair-archive-v1 2026-11-25 2 ${"22".repeat(32)} ${"00".repeat(32)}`, "--allow-unauthenticated-memo");
    expect(wrongMemo.status).toBe(1);
    expect(wrongMemo.stdout).toMatch(/not the one posted on chain/);
  }, 600_000);
  it("prints its usage and exits 2 without a bundle", () => {
    const r = run();
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Offline verifier/);
  });
});
