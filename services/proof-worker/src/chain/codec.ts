import { createHash } from "node:crypto";
import { AccountRole, address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/kit";
import { checkCommitArgs, type CommitFramesArgs } from "./adapter.js";

/** Program ids from declare_id! in programs/onair_core and programs/onair_proof. */
export const ONAIR_CORE_PROGRAM_ID = address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79");
export const ONAIR_PROOF_PROGRAM_ID = address("TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q");
export const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");

const sha = (s: string) => createHash("sha256").update(s).digest();
/** Anchor's default discriminators: first 8 bytes of sha256("global:<ix>") / sha256("account:<Struct>"). */
export const ixDiscriminator = (name: string) => new Uint8Array(sha(`global:${name}`).subarray(0, 8));
export const accountDiscriminator = (name: string) => new Uint8Array(sha(`account:${name}`).subarray(0, 8));

export interface CommitFramesAccounts {
  payer: Address;
  feed: Address;
  creator: Address;
  frames: Address;
  /** The subject's Verdict PDA [verdict, creator, subject] (P1-12): read to freeze the root once a verdict exists; may not exist yet. */
  verdict: Address;
  systemProgram?: Address;
}

export interface AccountMetaLike {
  address: Address;
  role: AccountRole;
}

/** FrameRoot as stored by onair_proof (programs/onair_proof/src/lib.rs). */
export interface FrameRootAccount {
  subject: string;
  creator: string;
  root: string;
  frameCount: number;
  firstTs: bigint;
  lastTs: bigint;
  committedAt: bigint;
  bump: number;
  /** P1-12: how many times the root was replaced (0 after the first commit). */
  revision: number;
}

/**
 * Encodes commit_frames and decodes FrameRoot. HandCodec mirrors the Rust source by hand; once
 * idls/onair_proof.json lands, an IDL-driven codec can implement this same interface and be passed
 * to SolanaChainAdapter instead, with the cross-check vectors guarding the swap.
 */
export interface CommitFramesCodec {
  readonly source: string;
  instructionData(args: CommitFramesArgs): Uint8Array;
  accountMetas(accounts: CommitFramesAccounts): AccountMetaLike[];
  decodeFrameRoot(data: Uint8Array): FrameRootAccount;
}

export const COMMIT_FRAMES_DISCRIMINATOR = ixDiscriminator("commit_frames");
export const FRAME_ROOT_DISCRIMINATOR = accountDiscriminator("FrameRoot");
export const CREATOR_DISCRIMINATOR = accountDiscriminator("Creator");
/** 8 discriminator + subject 32 + creator 32 + root 32 + frame_count 4 + first_ts 8 + last_ts 8 + committed_at 8 + bump 1 + revision 2. */
export const FRAME_ROOT_SIZE = 8 + 32 + 32 + 32 + 4 + 8 + 8 + 8 + 1 + 2;

const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();

export const HandCodec: CommitFramesCodec = {
  source: "hand (programs/onair_proof/src/lib.rs)",

  /**
   * Borsh args in declaration order:
   *   commit_frames(subject: Pubkey, root: [u8; 32], frame_count: u32, first_ts: i64, last_ts: i64)
   */
  instructionData(args) {
    checkCommitArgs(args);
    const out = Buffer.alloc(8 + 32 + 32 + 4 + 8 + 8);
    let o = 0;
    out.set(COMMIT_FRAMES_DISCRIMINATOR, o);
    o += 8;
    out.set(addrEnc.encode(address(args.subject)), o);
    o += 32;
    out.set(Buffer.from(args.root, "hex"), o);
    o += 32;
    out.writeUInt32LE(args.frameCount, o);
    o += 4;
    out.writeBigInt64LE(BigInt(args.firstTs), o);
    o += 8;
    out.writeBigInt64LE(BigInt(args.lastTs), o);
    return new Uint8Array(out);
  },

  /** CommitFrames accounts, in order: payer (mut signer), feed (signer), creator, frames (mut, init), verdict, system_program. */
  accountMetas(a) {
    return [
      { address: a.payer, role: AccountRole.WRITABLE_SIGNER },
      { address: a.feed, role: AccountRole.READONLY_SIGNER },
      { address: a.creator, role: AccountRole.READONLY },
      { address: a.frames, role: AccountRole.WRITABLE },
      { address: a.verdict, role: AccountRole.READONLY },
      { address: a.systemProgram ?? SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
    ];
  },

  decodeFrameRoot(data) {
    if (data.length < FRAME_ROOT_SIZE) throw new Error("FrameRoot account too small");
    if (!Buffer.from(data.subarray(0, 8)).equals(Buffer.from(FRAME_ROOT_DISCRIMINATOR))) throw new Error("not a FrameRoot account");
    const b = Buffer.from(data);
    let o = 8;
    const subject = addrDec.decode(data.subarray(o, o + 32));
    o += 32;
    const creator = addrDec.decode(data.subarray(o, o + 32));
    o += 32;
    const root = b.subarray(o, o + 32).toString("hex");
    o += 32;
    const frameCount = b.readUInt32LE(o);
    o += 4;
    const firstTs = b.readBigInt64LE(o);
    o += 8;
    const lastTs = b.readBigInt64LE(o);
    o += 8;
    const committedAt = b.readBigInt64LE(o);
    o += 8;
    return { subject, creator, root, frameCount, firstTs, lastTs, committedAt, bump: b[o]!, revision: b.readUInt16LE(o + 1) };
  },
};

/** FrameRoot PDA: [b"frames", creator, subject] under onair_proof (creator = the Creator account). */
export async function framesPda(creator: string, subject: string, programId: Address = ONAIR_PROOF_PROGRAM_ID): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [Buffer.from("frames"), addrEnc.encode(address(creator)), addrEnc.encode(address(subject))],
  });
  return pda;
}

/** Verdict PDA: [b"verdict", creator, subject] under onair_proof. */
export async function verdictPda(creator: string, subject: string, programId: Address = ONAIR_PROOF_PROGRAM_ID): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [Buffer.from("verdict"), addrEnc.encode(address(creator)), addrEnc.encode(address(subject))],
  });
  return pda;
}

/** Creator PDA: [b"creator", authority] under onair_core. */
export async function creatorPda(authority: string, programId: Address = ONAIR_CORE_PROGRAM_ID): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: [Buffer.from("creator"), addrEnc.encode(address(authority))] });
  return pda;
}

/** Reads feed_key out of an onair_core Creator account (authority 32, then feed_key 32). */
export function creatorAuthority(data: Uint8Array): string {
  if (data.length < 8 + 64 || !Buffer.from(data.subarray(0, 8)).equals(Buffer.from(CREATOR_DISCRIMINATOR))) throw new Error("not a Creator account");
  return addrDec.decode(data.subarray(8, 8 + 32));
}
export function creatorFeedKey(data: Uint8Array): string {
  if (data.length < 8 + 64 || !Buffer.from(data.subarray(0, 8)).equals(Buffer.from(CREATOR_DISCRIMINATOR))) throw new Error("not a Creator account");
  return addrDec.decode(data.subarray(8 + 32, 8 + 64));
}
