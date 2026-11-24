/** What the worker posts at a call window's close: onair_proof commit_frames args. */
export interface CommitFramesArgs {
  /** The call's subject pubkey (base58); FrameRoot PDA = [b"frames", subject]. */
  subject: string;
  /** 32-byte frame Merkle root, hex. */
  root: string;
  frameCount: number;
  /** Unix seconds of the first and last frame in the window. */
  firstTs: number;
  lastTs: number;
  /**
   * The onair_core Creator account whose feed key signs. Optional: adapters fall back to their
   * configured default creator.
   */
  creator?: string;
}

export interface CommitResult {
  /** "posted": this call wrote it. "already": the same root was on chain before (idempotent repost). */
  status: "posted" | "already";
  signature?: string;
  slot?: number;
}

/** The chain refused for a reason a retry cannot fix (another root already committed, bad args). */
export class PermanentChainError extends Error {
  readonly permanent = true;
  constructor(message: string) {
    super(message);
    this.name = "PermanentChainError";
  }
}

/**
 * Chain writes the proof worker makes. commitFrames must be idempotent: if a FrameRoot for the
 * subject already holds the same root and count it returns { status: "already" }; a different
 * root is a PermanentChainError (onair_proof's FrameRoot is init-once per subject).
 */
export interface ChainAdapter {
  readonly kind: string;
  commitFrames(args: CommitFramesArgs): Promise<CommitResult>;
}

const HEX32 = /^[0-9a-f]{64}$/;
const BASE58_32 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The same checks the program makes (frame_count > 0, last_ts >= first_ts) plus type ranges. */
export function checkCommitArgs(a: CommitFramesArgs) {
  if (a.creator !== undefined && !BASE58_32.test(a.creator)) throw new PermanentChainError("creator must be a base58 pubkey");
  if (!BASE58_32.test(a.subject)) throw new PermanentChainError("subject must be a base58 pubkey");
  if (!HEX32.test(a.root)) throw new PermanentChainError("root must be 32 bytes of hex");
  if (!Number.isInteger(a.frameCount) || a.frameCount < 1 || a.frameCount > 0xffff_ffff) throw new PermanentChainError("frameCount must be a u32 > 0");
  for (const t of [a.firstTs, a.lastTs]) if (!Number.isSafeInteger(t)) throw new PermanentChainError("timestamps must be integers");
  if (a.lastTs < a.firstTs) throw new PermanentChainError("lastTs must be >= firstTs");
}
