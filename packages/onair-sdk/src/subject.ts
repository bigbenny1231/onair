/**
 * onair_proof accounts (Verdict, FrameRoot, Commitment) are seeded by the subject owner's Creator PDA and the
 * subject: a call's creator is its stream's `creator`; a market link's (also a perp market's subject) is the
 * Creator PDA of `link.creator`.
 */
import { AccountRole, getAddressDecoder, type Address, type Instruction } from "@solana/kit";
import type { Reader } from "./accounts";
import { CALL_DISCRIMINATOR, getCallDecoder, getStreamDecoder, STREAM_DISCRIMINATOR } from "./generated/calls/accounts";
import { getMarketLinkDecoder, MARKET_LINK_DISCRIMINATOR } from "./generated/markets/accounts";
import { OnairTxError } from "./client";
import { friendlyError } from "./errors";
import { MIN_PANEL, REAL_MIN_RESOLVERS, SYSTEM_PROGRAM } from "./constants";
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

/**
 * Earliest unix second a verdict may be written for `subject` (wave 1f; wave 1g for creator calls): a house Call's `lock_at`, a creator Call's `watch_ends_at`, a MarketLink's
 * `end_ts`; null for a subject the program does not time (anything else that exists). Every verdict writer
 * (settle_feed, reveal, post_ai_verdict, Void included) is refused before it (SubjectNotReady), and for a subject
 * that does not exist (WrongSubject), which this reports by throwing.
 */
export async function subjectReadyAt(read: Pick<Reader, "raw">, subject: Address): Promise<number | null> {
  const raw = await read.raw(subject);
  if (!raw || raw.data.length === 0 || raw.owner === SYSTEM_PROGRAM) throw new OnairTxError(friendlyError("WrongSubject")!, [], "WrongSubject");
  if (eq8(raw.data, CALL_DISCRIMINATOR)) {
    // Wave 1g: a creator (non-house) call takes no verdict before its watch window ends; house calls at lock.
    const c = getCallDecoder().decode(raw.data);
    const s = await read.raw(c.stream);
    const house = !s || !eq8(s.data, STREAM_DISCRIMINATOR) || getStreamDecoder().decode(s.data).isHouse;
    return Number(house ? c.lockAt : c.watchEndsAt);
  }
  if (raw.owner === pda.programIds().markets && eq8(raw.data, MARKET_LINK_DISCRIMINATOR)) return Number(getMarketLinkDecoder().decode(raw.data).endTs);
  return null;
}

/** Throws SubjectNotReady (or WrongSubject) unless a verdict for `subject` can be written at `nowSecs` (chain clock). */
export async function assertSubjectReady(read: Pick<Reader, "raw">, subject: Address, nowSecs: number): Promise<void> {
  const at = await subjectReadyAt(read, subject);
  if (at !== null && nowSecs < at) throw new OnairTxError(friendlyError("SubjectNotReady")!, [], "SubjectNotReady");
}

/** Resolvers in the onair_proof registry with weight > 0 (what the Real-mode open gate counts). */
export async function stakedResolvers(read: Pick<Reader, "registry">): Promise<number> {
  const reg = await read.registry(await pda.proof.registry());
  return reg ? reg.entries.filter((e) => e.weight > 0n).length : 0;
}

/** Whether Real-mode open_call / create_market would pass the resolver gate (REAL_MIN_RESOLVERS staked resolvers). */
export async function realOpenReady(read: Pick<Reader, "registry">): Promise<{ ok: boolean; staked: number; needed: number }> {
  const staked = await stakedResolvers(read);
  return { ok: staked >= REAL_MIN_RESOLVERS, staked, needed: REAL_MIN_RESOLVERS };
}

/**
 * Resolvers a dispute panel could draw for a verdict: registry entries with weight > 0 other than the subject
 * creator's authority, its feed key and the disputer (the snapshot bars them). open_dispute refuses with fewer than
 * MIN_PANEL (NotEnoughResolvers, no bond taken).
 */
export async function drawableResolvers(read: Pick<Reader, "registry" | "creator">, i: { creator: Address; disputer: Address }): Promise<number> {
  const [reg, c] = await Promise.all([read.registry(await pda.proof.registry()), read.creator(i.creator)]);
  if (!reg) return 0;
  const barred = new Set<string>([i.disputer, ...(c ? [c.authority, c.feedKey] : [])]);
  return reg.entries.filter((e) => e.weight > 0n && !barred.has(e.wallet)).length;
}

export const disputeHearable = async (read: Pick<Reader, "registry" | "creator">, i: { creator: Address; disputer: Address }) => (await drawableResolvers(read, i)) >= MIN_PANEL;
