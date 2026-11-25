// Final round: a disputer checks a saved archive window against the daily on-chain digest (same fixture as services/relay/test/fin-off-archive.test.ts).
import { describe, expect, it } from "vitest";
import { archiveMerkleRoot, archiveWindowLeaf, foldArchiveProof, parseArchiveMemo, verifyArchiveWindow } from "../src/archive.ts";

const W = { channel: "botball", windowId: 5, live: [{ type: "checkpoint", tick: 501, sig: "g" }], events: [{ type: "phase", phase: "open", windowId: 5 }, { type: "verdict", outcome: "YES" }], settled: true, truncated: false };
const GOLD = {
  leaf: "9c58180015fde7f36fde7d8959d8521419fbcbce4a87be0fc62300fd390bb08f",
  root: "0ac0b92b848b50e8f6afb623659cbaec7efed038dc15182eda5f0d98e510f3b9",
  path: [{ hash: "4635e1fa62a599a7880a8d14a56f720a1d40f6e5448ab5a5e39bedc8bd87fa8e", left: true }, { hash: "96cfe136315282442cd0133b934dd99622a510c075930239725ced808ce7dfa0", left: false }],
};
const proof = { leaf: GOLD.leaf, path: GOLD.path, root: GOLD.root, day: "2026-11-24" };
const memo = `onair-archive-v1 2026-11-24 4 ${GOLD.root} ${"0".repeat(64)}`;

describe("archive digest verification", () => {
  it("matches the relay's leaf and root byte for byte", () => {
    expect(archiveWindowLeaf(W)).toBe(GOLD.leaf);
    expect(foldArchiveProof(GOLD.leaf, GOLD.path)).toBe(GOLD.root);
    expect(archiveMerkleRoot(["11".repeat(32), GOLD.leaf, "22".repeat(32), "33".repeat(32)])).toBe(GOLD.root);
    expect(parseArchiveMemo(memo)).toMatchObject({ day: "2026-11-24", count: 4, root: GOLD.root });
  });
  it("accepts an untouched window, and names the step that fails for a changed window, a wrong path, a wrong day or a wrong root", () => {
    expect(verifyArchiveWindow(W, proof, memo)).toMatchObject({ ok: true });
    const edited = { ...W, events: [W.events[0]!, { type: "verdict", outcome: "NO" }] };
    expect(verifyArchiveWindow(edited, proof, memo)).toMatchObject({ ok: false, step: "window" });
    expect(verifyArchiveWindow(W, { ...proof, path: [GOLD.path[0]!] }, memo)).toMatchObject({ ok: false, step: "proof" });
    expect(verifyArchiveWindow(W, proof, memo.replace("2026-11-24", "2026-11-23"))).toMatchObject({ ok: false, step: "memo" });
    expect(verifyArchiveWindow(W, proof, memo.replace(GOLD.root, "ab".repeat(32)))).toMatchObject({ ok: false, step: "memo" });
    expect(verifyArchiveWindow(W, proof, "not a digest")).toMatchObject({ ok: false, step: "memo" });
  });
});
