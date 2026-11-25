/**
 * Writes test/vectors/frame_merkle.json: frame trees (bytes, leaves, root, every inclusion proof)
 * and one fully encoded commit_frames instruction. The TS tests check the file matches this code,
 * and tests/litesvm/tests/frame_merkle.rs recomputes every root and proof in Rust and sends the
 * encoded instruction to the real onair_proof program in LiteSVM. If either side drifts, a test fails.
 *
 *   npm run vectors
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountRole, createKeyPairSignerFromPrivateKeyBytes, getAddressDecoder } from "@solana/kit";
import { COMMIT_FRAMES_DISCRIMINATOR, creatorPda, framesPda, verdictPda, HandCodec, ONAIR_CORE_PROGRAM_ID, ONAIR_PROOF_PROGRAM_ID } from "../chain/codec.js";
import { buildProof, leafHash, merkleRoot, toHex } from "../merkle.js";

export const TREE_SIZES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 15, 16, 17, 21, 33];

/** Deterministic frame bytes of varying length (never 64), starting like a JPEG. */
export function vectorFrame(tree: number, i: number): Uint8Array {
  const len = 65 + ((tree * 31 + i * 17) % 120);
  const out = Buffer.alloc(len);
  let block = createHash("sha256").update(`onair-frame-vector/${tree}/${i}`).digest();
  for (let o = 0; o < len; o += 32) {
    block.copy(out, o, 0, Math.min(32, len - o));
    block = createHash("sha256").update(block).digest();
  }
  out[0] = 0xff;
  out[1] = 0xd8;
  return new Uint8Array(out);
}

const seed = (label: string) => new Uint8Array(createHash("sha256").update(`onair-proof-worker-vector/${label}`).digest());
const ROLE: Record<number, string> = {
  [AccountRole.READONLY]: "readonly",
  [AccountRole.WRITABLE]: "writable",
  [AccountRole.READONLY_SIGNER]: "readonly_signer",
  [AccountRole.WRITABLE_SIGNER]: "writable_signer",
};

export async function buildVectors() {
  const trees = TREE_SIZES.map((n) => {
    const frames = Array.from({ length: n }, (_, i) => vectorFrame(n, i));
    const leaves = frames.map(leafHash);
    return {
      frameCount: n,
      frames: frames.map(toHex),
      leaves: leaves.map(toHex),
      root: toHex(merkleRoot(leaves)),
      proofs: leaves.map((_, i) => buildProof(leaves, i)),
    };
  });

  // commit_frames for the 21-frame tree (one 42 s call window), signed by deterministic test keys.
  const feedSeed = seed("feed");
  const payerSeed = seed("payer");
  const authoritySeed = seed("authority");
  const feed = await createKeyPairSignerFromPrivateKeyBytes(feedSeed);
  const payer = await createKeyPairSignerFromPrivateKeyBytes(payerSeed);
  const authority = await createKeyPairSignerFromPrivateKeyBytes(authoritySeed);
  const subject = getAddressDecoder().decode(seed("subject"));
  const tree = trees.find((t) => t.frameCount === 21)!;
  const args = { subject, root: tree.root, frameCount: 21, firstTs: 1_795_521_600, lastTs: 1_795_521_640 };
  const creator = await creatorPda(authority.address);
  const frames = await framesPda(creator, subject);
  const accounts = HandCodec.accountMetas({ payer: payer.address, feed: feed.address, creator, frames, verdict: await verdictPda(creator, subject) });
  // A second root for the same subject: the program must refuse it (FrameRoot is init-once).
  const otherRoot = trees.find((t) => t.frameCount === 17)!;
  const conflictArgs = { ...args, root: otherRoot.root, frameCount: 17 };

  return {
    rule: "leaf = sha256(frame bytes); parent = sha256(left || right); odd last node carried up unchanged; no prefixes",
    generator: "services/proof-worker/src/tools/vectors.ts",
    trees,
    commitFrames: {
      proofProgramId: ONAIR_PROOF_PROGRAM_ID,
      coreProgramId: ONAIR_CORE_PROGRAM_ID,
      discriminator: toHex(COMMIT_FRAMES_DISCRIMINATOR),
      feedSeed: toHex(feedSeed),
      payerSeed: toHex(payerSeed),
      authoritySeed: toHex(authoritySeed),
      feed: feed.address,
      payer: payer.address,
      authority: authority.address,
      creator,
      framesPda: frames,
      args,
      data: toHex(HandCodec.instructionData(args)),
      conflictData: toHex(HandCodec.instructionData(conflictArgs)),
      accounts: accounts.map((a) => ({ address: a.address, role: ROLE[a.role] })),
    },
  };
}

export const VECTORS_PATH = join(dirname(fileURLToPath(import.meta.url)), "../../test/vectors/frame_merkle.json");

if (process.argv[1] && /vectors\.(t|j)s$/.test(process.argv[1])) {
  const v = await buildVectors();
  writeFileSync(VECTORS_PATH, JSON.stringify(v, null, 1) + "\n");
  process.stdout.write(`wrote ${VECTORS_PATH}\n`);
}
