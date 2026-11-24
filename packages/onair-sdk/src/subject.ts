/**
 * onair_proof accounts (Verdict, FrameRoot, Commitment) are seeded by the subject owner's Creator PDA and the
 * subject: a call's creator is its stream's `creator`; a market link's (also a perp market's subject) is the
 * Creator PDA of `link.creator`.
 */
import type { Address } from "@solana/kit";
import type { Reader } from "./accounts";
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
