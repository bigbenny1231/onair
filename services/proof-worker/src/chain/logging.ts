import { createHash } from "node:crypto";
import type { Logger } from "../log.js";
import { checkCommitArgs, PermanentChainError, type ChainAdapter, type CommitFramesArgs, type CommitResult } from "./adapter.js";
import { HandCodec } from "./codec.js";

/**
 * Writes nothing to a chain. It applies the same rules onair_proof would (argument checks, one
 * FrameRoot per subject, same root reposted = no-op, a different root = refused), encodes the real
 * instruction bytes so a bad arg fails here too, and logs every commit. Dev, dry runs and tests.
 */
export class LoggingChainAdapter implements ChainAdapter {
  readonly kind = "logging";
  readonly committed = new Map<string, CommitFramesArgs & { signature: string }>();
  calls = 0;

  constructor(private readonly logger?: Logger) {}

  async commitFrames(args: CommitFramesArgs): Promise<CommitResult> {
    this.calls++;
    checkCommitArgs(args);
    const data = HandCodec.instructionData(args);
    const prev = this.committed.get(args.subject);
    if (prev) {
      if (prev.root === args.root && prev.frameCount === args.frameCount) return { status: "already", signature: prev.signature };
      throw new PermanentChainError(`a different frame root is already committed for ${args.subject}`);
    }
    const signature = createHash("sha256").update(data).digest("hex");
    this.committed.set(args.subject, { ...args, signature });
    this.logger?.log("info", "commit_frames (logging adapter)", { ...args, ixData: Buffer.from(data).toString("hex"), signature });
    return { status: "posted", signature };
  }
}
