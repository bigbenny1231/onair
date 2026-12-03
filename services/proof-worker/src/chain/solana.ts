import { readFileSync } from "node:fs";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  fetchEncodedAccount,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSolanaError,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  type InstructionWithSigners,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import type { Logger } from "../log.js";
import type { FeedKeyDeriver } from "../feedkey.js";
import { checkCommitArgs, PermanentChainError, type ChainAdapter, type CommitFramesArgs, type CommitResult } from "./adapter.js";
import { creatorAuthority, creatorFeedKey, framesPda, verdictPda, HandCodec, ONAIR_PROOF_PROGRAM_ID, type CommitFramesCodec } from "./codec.js";

export interface SolanaAdapterOptions {
  rpcUrl: string;
  /** Feed keys this worker holds. The Creator account's feed_key picks which one signs. */
  feedSigners: KeyPairSigner[];
  /** Per-creator derived feed keys (feedkey.ts): a creator whose feed key is not a static one may hold the key derived for its authority. */
  feedDeriver?: FeedKeyDeriver;
  /** Pays rent for the FrameRoot account and the fee. Defaults to the signing feed key. */
  payer?: KeyPairSigner;
  /** Creator account used when a commit names none. */
  defaultCreator?: string;
  proofProgramId?: Address;
  codec?: CommitFramesCodec;
  commitment?: "confirmed" | "finalized";
  /** How often to poll a sent signature, ms. */
  pollMs?: number;
  logger?: Logger;
}

/** A Solana CLI keypair file (JSON array of 64 bytes). The secret never leaves the signer. */
export async function loadKeypairFile(path: string): Promise<KeyPairSigner> {
  const arr = JSON.parse(readFileSync(path, "utf8")) as number[];
  if (!Array.isArray(arr) || arr.length !== 64) throw new Error(`${path}: keypair must be a JSON array of 64 bytes`);
  return createKeyPairSignerFromBytes(Uint8Array.from(arr));
}

/** Flattens a kit SolanaError chain (message, cause, preflight logs) for logging and matching. */
function describe(err: unknown): { text: string; customCode?: number } {
  const parts: string[] = [];
  let customCode: number | undefined;
  let e: unknown = err;
  for (let depth = 0; e && depth < 5; depth++) {
    if (isSolanaError(e, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM)) customCode = Number((e.context as { code: number }).code);
    const own = (e as { customCode?: unknown }).customCode;
    if (typeof own === "number") customCode = own;
    if (e instanceof Error) parts.push(e.message);
    const ctx = (e as { context?: { logs?: unknown } }).context;
    if (ctx && Array.isArray(ctx.logs)) parts.push(ctx.logs.join(" "));
    e = (e as { cause?: unknown }).cause;
  }
  return { text: parts.join(" | "), customCode };
}

/**
 * Posts frame roots with onair_proof commit_frames. Idempotent: it reads the FrameRoot PDA first,
 * answers "already" when the same root is there and refuses a different one, and re-reads after
 * any failed send so a lost confirmation or a race with another worker never double-posts.
 */
export class SolanaChainAdapter implements ChainAdapter {
  readonly kind = "solana";
  private readonly rpc;
  private readonly codec: CommitFramesCodec;
  private readonly programId: Address;
  private readonly signers = new Map<string, KeyPairSigner>();

  constructor(private readonly o: SolanaAdapterOptions) {
    if (!o.feedSigners.length) throw new Error("the Solana adapter needs at least one feed key");
    this.rpc = createSolanaRpc(o.rpcUrl);
    this.codec = o.codec ?? HandCodec;
    this.programId = o.proofProgramId ?? ONAIR_PROOF_PROGRAM_ID;
    for (const s of o.feedSigners) this.signers.set(s.address, s);
  }

  private get commitment() {
    return this.o.commitment ?? "confirmed";
  }

  /** Which of our keys the Creator account names as its feed key. */
  async feedSignerFor(creator: string): Promise<KeyPairSigner> {
    const acc = await fetchEncodedAccount(this.rpc, address(creator), { commitment: this.commitment });
    if (!acc.exists) throw new PermanentChainError(`creator account ${creator} does not exist`);
    const feed = creatorFeedKey(acc.data);
    const signer = this.signers.get(feed);
    if (signer) return signer;
    if (this.o.feedDeriver) {
      // not a static key: the creator may hold the key derived for its own authority (one creator per feed key on chain)
      const derived = await this.o.feedDeriver.signerFor(creatorAuthority(acc.data));
      if (derived.address === feed) return derived;
    }
    throw new PermanentChainError(`creator ${creator} has feed key ${feed}, which this worker does not hold`);
  }

  /** The FrameRoot on chain for a subject, or null. */
  async readFrameRoot(creator: string, subject: string) {
    const pda = await framesPda(creator, subject, this.programId);
    const acc = await fetchEncodedAccount(this.rpc, pda, { commitment: this.commitment });
    return acc.exists ? this.codec.decodeFrameRoot(acc.data) : null;
  }

  private async existing(creator: string, args: CommitFramesArgs): Promise<CommitResult | null> {
    const fr = await this.readFrameRoot(creator, args.subject);
    if (!fr) return null;
    if (fr.root === args.root && fr.frameCount === args.frameCount) return { status: "already" };
    throw new PermanentChainError(`a different frame root (${fr.root}, ${fr.frameCount} frames) is already committed for ${args.subject}`);
  }

  async commitFrames(args: CommitFramesArgs): Promise<CommitResult> {
    checkCommitArgs(args);
    const creator = args.creator ?? this.o.defaultCreator;
    if (!creator) throw new PermanentChainError("no creator account given and no default configured");
    const done = await this.existing(creator, args);
    if (done) return done;

    const feed = await this.feedSignerFor(creator);
    const payer = this.o.payer ?? feed;
    const frames = await framesPda(creator, args.subject, this.programId);
    const signerFor = new Map<string, KeyPairSigner>([
      [payer.address, payer],
      [feed.address, feed],
    ]);
    const accounts = this.codec
      .accountMetas({ payer: payer.address, feed: feed.address, creator: address(creator), frames, verdict: await verdictPda(creator, args.subject, this.programId) })
      .map((m) => (signerFor.has(m.address) && (m.role === AccountRole.READONLY_SIGNER || m.role === AccountRole.WRITABLE_SIGNER) ? { ...m, signer: signerFor.get(m.address)! } : m)) as unknown as InstructionWithSigners["accounts"];
    const instruction = { programAddress: this.programId, accounts, data: this.codec.instructionData(args) };

    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: this.commitment }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstruction(instruction, m),
    );
    const tx = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(tx);

    try {
      await this.rpc.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: this.commitment }).send();
      const slot = await this.confirm(signature, blockhash.lastValidBlockHeight);
      this.o.logger?.log("info", "commit_frames posted", { subject: args.subject, root: args.root, frameCount: args.frameCount, signature, slot });
      return { status: "posted", signature, slot };
    } catch (err) {
      // Whatever went wrong, the account may now hold our root (lost confirmation, a race).
      const again = await this.existing(creator, args).catch((e) => {
        if (e instanceof PermanentChainError) throw e;
        return null;
      });
      if (again) return again;
      const d = describe(err);
      if (d.customCode !== undefined) throw new PermanentChainError(`commit_frames refused (custom error ${d.customCode}): ${d.text}`);
      throw new Error(`commit_frames send failed: ${d.text}`);
    }
  }

  private async confirm(signature: string, lastValidBlockHeight: bigint): Promise<number | undefined> {
    const poll = this.o.pollMs ?? 400;
    for (;;) {
      const { value } = await this.rpc.getSignatureStatuses([signature as Parameters<typeof this.rpc.getSignatureStatuses>[0][0]]).send();
      const st = value[0];
      if (st?.err) {
        const text = JSON.stringify(st.err, (_, v) => (typeof v === "bigint" ? v.toString() : v));
        const m = /"Custom":"?(\d+)/.exec(text);
        throw Object.assign(new Error(`transaction failed: ${text}`), { customCode: m ? Number(m[1]) : undefined });
      }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        if (this.commitment === "finalized" && st.confirmationStatus !== "finalized") {
          // keep polling
        } else return Number(st.slot);
      }
      const height = await this.rpc.getBlockHeight({ commitment: this.commitment }).send();
      if (height > lastValidBlockHeight) throw new Error("blockhash expired before confirmation");
      await new Promise((r) => setTimeout(r, poll));
    }
  }
}
