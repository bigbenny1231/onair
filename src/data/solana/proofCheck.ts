/**
 * Verify clip, run in the browser: fetch the call's frames and inclusion proofs from the proof worker
 * (docs/build/PROOF_WORKER.md), re-hash every frame here, walk each proof to the root, and require that
 * root to equal the FrameRoot onair_proof stores for the call. The frame set must be exactly indexes 0..n-1
 * with the on-chain frame count, so a worker cannot pass by repeating one genuine frame.
 * Grade F calls have no frames: the check is that the on-chain verdict is a Grade F verdict that is posted
 * (provisional or final) with an outcome, and was settled by the creator's bonded feed key (settle_feed only
 * lands when the Ed25519 program verified that key in the same transaction).
 */
import { frameLeaf, GRADE, GRADE_LETTER, toHex, VERDICT_STATUS, verifyFrameProof, type FrameProof } from "@onair/sdk";
import type { ClipCheck, ProofGrade } from "../types";
import type { ChainPort } from "./port";

export type ProofFetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;
interface WorkerFrames { root?: { kind: string; hash: string } | null; frames: { index: number; hash: string }[] }

export async function verifyClip(i: { subject: string; grade: ProofGrade; port: Pick<ChainPort, "verdict" | "frameRoot">; proofUrl: string; fetch?: ProofFetch; /** The creator's feed key on chain (Grade F). */ feedKey?: string }): Promise<ClipCheck> {
  const f: ProofFetch = i.fetch ?? ((u) => fetch(u));
  const base = i.proofUrl.replace(/\/$/, "");
  const v = await i.port.verdict(i.subject);
  // The chain decides the grade once a verdict exists; the catalog's grade is only the stream's usual one.
  const grade: ProofGrade = v ? ((GRADE_LETTER[v.grade] as ProofGrade | undefined) ?? i.grade) : i.grade;
  if (grade === "F") {
    if (!v) return { ok: false, checked: 0, total: 1, detail: "No feed verdict on chain for this call yet" };
    if (v.grade !== GRADE.FEED) return { ok: false, checked: 0, total: 1, detail: `The verdict on chain is not a feed verdict (grade ${GRADE_LETTER[v.grade] ?? v.grade}), so there is no feed signature to check` };
    if (v.status !== VERDICT_STATUS.PROVISIONAL && v.status !== VERDICT_STATUS.FINAL) return { ok: false, checked: 0, total: 1, detail: "The feed verdict is not posted yet (still pending, disputed or overturned)" };
    if (v.outcome === 0) return { ok: false, checked: 0, total: 1, detail: "The feed verdict has no outcome yet" };
    if (!i.feedKey) return { ok: false, checked: 0, total: 1, detail: "Could not read the creator's feed key from chain, so the signer cannot be checked" };
    if (v.settledBy !== i.feedKey) return { ok: false, checked: 0, total: 1, detail: "The verdict was not settled by the creator's bonded feed key" };
    const side = v.outcome === 1 ? "YES" : v.outcome === 2 ? "NO" : "void";
    return { ok: true, checked: 1, total: 1, title: "Feed verdict checked", detail: `Feed verdict ${side} is on chain and was settled by the creator's bonded feed key` };
  }
  const onChain = await i.port.frameRoot(i.subject);
  if (!onChain) return { ok: false, checked: 0, total: 0, detail: "No frame root on chain for this call yet" };
  const r = await f(`${base}/calls/${i.subject}/frames`);
  if (!r.ok) return { ok: false, checked: 0, total: onChain.frameCount, detail: `Proof worker has no frames for this call (${r.status})` };
  const wf = (await r.json()) as WorkerFrames;
  const total = onChain.frameCount;
  if (wf.frames.length !== total) return { ok: false, checked: 0, total, detail: `Worker lists ${wf.frames.length} frames, the chain committed ${total}` };
  let checked = 0;
  for (const [n, fr] of wf.frames.entries()) {
    if (fr.index !== n) return { ok: false, checked, total, detail: `Frame list is not 0 to ${total - 1} in order (entry ${n} says index ${fr.index})` };
    const bytes = new Uint8Array(await (await f(`${base}/frames/${fr.hash}`)).arrayBuffer());
    if (toHex(frameLeaf(bytes)) !== fr.hash) return { ok: false, checked, total, detail: `Frame ${fr.index} does not hash to its listed fingerprint` };
    const pr = await f(`${base}/calls/${i.subject}/proof/${fr.hash}`);
    const proof = (await pr.json()) as FrameProof;
    if (proof.leaf !== fr.hash || proof.index !== fr.index || proof.frameCount !== total || !verifyFrameProof(proof, onChain.root)) return { ok: false, checked, total, detail: `Frame ${fr.index} is not in the on-chain frame root` };
    checked++;
  }
  return { ok: true, checked, total, title: "Frames match the on-chain root", detail: `${checked}/${total} frames re-hashed here match the on-chain frame root ${onChain.root.slice(0, 10)}…` };
}
