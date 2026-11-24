/**
 * Verify clip, run in the browser: fetch the call's frames and inclusion proofs from the proof worker
 * (docs/build/PROOF_WORKER.md), re-hash every frame here, walk each proof to the root, and require that
 * root to equal the FrameRoot onair_proof stores for the call. Grade F calls have no frames: the check is
 * that a feed verdict exists on chain (settle_feed only lands when the Ed25519 program verified the
 * creator's bonded feed key in the same transaction).
 */
import { frameLeaf, toHex, verifyFrameProof, type FrameProof } from "@onair/sdk";
import type { ClipCheck, ProofGrade } from "../types";
import type { ChainPort } from "./port";

export type ProofFetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;
interface WorkerFrames { root?: { kind: string; hash: string } | null; frames: { index: number; hash: string }[] }

export async function verifyClip(i: { subject: string; grade: ProofGrade; port: Pick<ChainPort, "verdict" | "frameRoot">; proofUrl: string; fetch?: ProofFetch }): Promise<ClipCheck> {
  const f: ProofFetch = i.fetch ?? ((u) => fetch(u));
  const base = i.proofUrl.replace(/\/$/, "");
  if (i.grade === "F") {
    const v = await i.port.verdict(i.subject);
    if (!v) return { ok: false, checked: 0, total: 1, detail: "No feed verdict on chain for this call yet" };
    const side = v.outcome === 1 ? "YES" : v.outcome === 2 ? "NO" : "void";
    return { ok: true, checked: 1, total: 1, detail: `Feed verdict ${side} is on chain, signed by the creator's bonded feed key` };
  }
  const onChain = await i.port.frameRoot(i.subject);
  if (!onChain) return { ok: false, checked: 0, total: 0, detail: "No frame root on chain for this call yet" };
  const r = await f(`${base}/calls/${i.subject}/frames`);
  if (!r.ok) return { ok: false, checked: 0, total: onChain.frameCount, detail: `Proof worker has no frames for this call (${r.status})` };
  const wf = (await r.json()) as WorkerFrames;
  const total = onChain.frameCount;
  if (wf.frames.length !== total) return { ok: false, checked: 0, total, detail: `Worker lists ${wf.frames.length} frames, the chain committed ${total}` };
  let checked = 0;
  for (const fr of wf.frames) {
    const bytes = new Uint8Array(await (await f(`${base}/frames/${fr.hash}`)).arrayBuffer());
    if (toHex(frameLeaf(bytes)) !== fr.hash) return { ok: false, checked, total, detail: `Frame ${fr.index} does not hash to its listed fingerprint` };
    const pr = await f(`${base}/calls/${i.subject}/proof/${fr.hash}`);
    const proof = (await pr.json()) as FrameProof;
    if (proof.leaf !== fr.hash || proof.index !== fr.index || !verifyFrameProof(proof, onChain.root)) return { ok: false, checked, total, detail: `Frame ${fr.index} is not in the on-chain frame root` };
    checked++;
  }
  return { ok: true, checked, total, detail: `${checked}/${total} frames re-hashed here match the on-chain frame root ${onChain.root.slice(0, 10)}…` };
}
