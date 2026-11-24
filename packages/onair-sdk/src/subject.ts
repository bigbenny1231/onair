/**
 * onair_proof accounts (Verdict, FrameRoot, Commitment) are seeded by the subject owner's Creator PDA and the
 * subject: a call's creator is its stream's `creator`; a market link's (also a perp market's subject) is the
 * Creator PDA of `link.creator`.
 */
import { AccountRole, getAddressDecoder, type Address, type Instruction } from "@solana/kit";
import type { Reader } from "./accounts";
import { CALL_DISCRIMINATOR } from "./generated/calls/accounts";
import * as pda from "./pda";

/** The Creator PDA that owns `subject` (a call or a market link). Throws when the subject is neither. */
export async function subjectCreator(read: Reader, subject: Address): Promise<Address> {
  const owner = await read.ownerOf(subject);
  const ids = pda.programIds();
  const call = owner === ids.calls ? await read.call(subject) : null;
  if (call) {
    const s = await read.stream(call.stream);
    if (!s) throw new Error("stream not found for call");
    return s.creator;
  }
  const link = owner === ids.markets ? await read.marketLink(subject) : null;
  if (link) return pda.core.creator(link.creator);
  throw new Error("subject is not a call or a market link");
}

/** Verdict, FrameRoot and window Commitment addresses for a subject. */
export async function subjectProofPdas(read: Reader, subject: Address, creator?: Address): Promise<{ creator: Address; verdict: Address; frames: Address }> {
  const c = creator ?? (await subjectCreator(read, subject));
  return { creator: c, verdict: await pda.proof.verdict(c, subject), frames: await pda.proof.frames(c, subject) };
}

const eq8 = (a: Uint8Array, b: ArrayLike<number>) => a.length >= 8 && Array.from({ length: 8 }, (_, i) => a[i] === b[i]).every(Boolean);

/**
 * The trailing (remaining) accounts every onair_proof verdict writer takes since wave 1e (settle_feed, reveal,
 * post_ai_verdict): the subject, then its Stream when the subject is an onair_calls Call (the program reads the
 * mode from it and refuses a mismatch with BadMode, a missing or wrong account with WrongSubject). Give `stream`
 * when it is known (`null` for a subject that is not a call); otherwise the subject is read to find out (a Call is
 * recognized by its discriminator, so a call delegated to the ER works too).
 */
export async function verdictSubjectAccounts(read: Pick<Reader, "raw"> | null | undefined, subject: Address, stream?: Address | null): Promise<Address[]> {
  if (stream !== undefined) return stream ? [subject, stream] : [subject];
  if (!read) throw new Error("verdict writers need the subject's stream: pass `read` or `stream`");
  const raw = await read.raw(subject);
  if (raw && eq8(raw.data, CALL_DISCRIMINATOR) && raw.data.length >= 40) return [subject, getAddressDecoder().decode(raw.data.subarray(8, 40))];
  return [subject];
}

/** The instruction with read-only accounts appended after its IDL accounts. */
export function withRemaining<T extends Instruction>(ix: T, extra: Address[]): T {
  return { ...ix, accounts: [...(ix.accounts ?? []), ...extra.map((address) => ({ address, role: AccountRole.READONLY }))] };
}
