/**
 * onair_proof user actions: disputes (bond 10% of the pot, 5 to 50 units; a market's bond from its Oracle liquidity),
 * resolver stake and votes, and the permissionless lapse cranks (anyone may send them).
 */
import { getAddressDecoder, getAddressEncoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/proof/instructions";
import { COMMIT_KIND, PANEL_KIND, TOKEN_PROGRAM, type ModeCode } from "../constants";
import * as pda from "../pda";
import { modeMint, wrapSolIxs } from "../mode";
import type { Reader } from "../accounts";
import { drawableResolvers, subjectCreator, verdictSubjectAccounts, withRemaining } from "../subject";
import { OnairTxError } from "../client";
import { friendlyError } from "../errors";
import { MIN_PANEL } from "../constants";

const prog = () => ({ programAddress: pda.programIds().proof });

/**
 * Opens a dispute on the verdict for `subject` (a call, a market link) claiming `claimedOutcome` (1 yes, 2 no, 3 void).
 * On a call the pot must be recorded first (settle_call does it), else the program answers PotNotRecorded. Opening
 * commits a panel slot and freezes the resolver registry into a DrawSnapshot whose rent the disputer pays (returned
 * when the panel is drawn or the dispute lapses).
 * Since wave 1f the program refuses a dispute nobody can hear (fewer than MIN_PANEL drawable resolvers once the
 * creator's keys and the disputer are barred) with NotEnoughResolvers and takes no bond; the builder checks the
 * registry first and throws that same error (an OnairTxError with friendly copy) unless `preflight` is false.
 */
export async function openDisputeIxs(read: Reader, i: { disputer: TransactionSigner; subject: Address; claimedOutcome: number; wrapLamports?: bigint; creator?: Address; preflight?: boolean }): Promise<Instruction[]> {
  const verdictAddr = await pda.proof.verdict(i.creator ?? (await subjectCreator(read, i.subject)), i.subject);
  const v = await read.verdict(verdictAddr);
  if (!v) throw new Error("no verdict for this subject yet");
  if (i.preflight !== false && (await drawableResolvers(read, { creator: v.creator, disputer: i.disputer.address })) < MIN_PANEL) {
    throw new OnairTxError(friendlyError("NotEnoughResolvers")!, [], "NotEnoughResolvers");
  }
  const mode = v.mode as ModeCode;
  const from = await pda.ata(i.disputer.address, await modeMint(mode));
  const pre = mode === 1 && i.wrapLamports ? await wrapSolIxs(i.disputer, i.wrapLamports) : [];
  return [...pre, ix.getOpenDisputeInstruction({
    disputer: i.disputer, proofConfig: await pda.proof.config(), verdict: verdictAddr, excluded: await pda.core.excluded(i.disputer.address),
    dispute: await pda.proof.dispute(verdictAddr), coreConfig: await pda.core.config(), creator: v.creator, proofCaller: await pda.proof.callerAuth(),
    from, escrow: await pda.proof.escrow(mode), coreProgram: pda.programIds().core, tokenProgram: TOKEN_PROGRAM, subject: v.subject,
    registry: await pda.proof.registry(), snapshot: await pda.proof.snapshot(verdictAddr), disputerLock: await pda.proof.disputerLock(i.disputer.address), claimedOutcome: i.claimedOutcome,
  }, prog())];
}

/** Stake as a resolver (Silver rep, eligibility pass, the PTS stake from params). */
export async function stakeResolverIx(wallet: TransactionSigner): Promise<Instruction> {
  return ix.getStakeResolverInstruction({
    wallet, proofConfig: await pda.proof.config(), profile: await pda.core.profile(wallet.address), excluded: await pda.core.excluded(wallet.address),
    resolver: await pda.proof.resolver(wallet.address), registry: await pda.proof.registry(), from: await pda.ata(wallet.address, await pda.core.ptsMint()),
    stakeVault: await pda.proof.stakeVault(), tokenProgram: TOKEN_PROGRAM,
  }, prog());
}

/**
 * Announce an exit (RT-A-4). The stake can be taken back with unstakeResolverIx EXIT_DELAY_SECS (6 h) later; the resolver
 * stays drawable meanwhile. While a verdict is disputable the registry floor can hold an exit for at most 24 h more (RT-A-3).
 */
export async function requestUnstakeResolverIx(wallet: TransactionSigner): Promise<Instruction> {
  return ix.getRequestUnstakeResolverInstruction({ wallet, resolver: await pda.proof.resolver(wallet.address) }, prog());
}

/** The disputer pulls a bond / reward the ruling parked in the escrow because their token account could not take it (RT-A-1). */
export async function claimDisputeRefundIx(read: Reader, i: { verdict: Address; disputer: TransactionSigner; to?: Address }): Promise<Instruction> {
  const disputeAddr = await pda.proof.dispute(i.verdict);
  const d = await read.dispute(disputeAddr);
  if (!d) throw new Error("no dispute on this verdict");
  const mode = d.mode as ModeCode;
  return ix.getClaimDisputeRefundInstruction({
    disputer: i.disputer, proofConfig: await pda.proof.config(), dispute: disputeAddr, escrow: await pda.proof.escrow(mode), proofAuth: await pda.proof.auth(),
    to: i.to ?? (await pda.ata(i.disputer.address, await modeMint(mode))), tokenProgram: TOKEN_PROGRAM,
  }, prog());
}

export async function unstakeResolverIx(wallet: TransactionSigner): Promise<Instruction> {
  return ix.getUnstakeResolverInstruction({
    wallet, proofConfig: await pda.proof.config(), resolver: await pda.proof.resolver(wallet.address), registry: await pda.proof.registry(),
    to: await pda.ata(wallet.address, await pda.core.ptsMint()), stakeVault: await pda.proof.stakeVault(), proofAuth: await pda.proof.auth(), tokenProgram: TOKEN_PROGRAM,
  }, prog());
}

/** A drawn panel member votes `choice` (outcome code) on the review or dispute panel of a subject's verdict. */
export async function voteIx(read: Reader, i: { voter: TransactionSigner; subject: Address; kind: number; choice: number; creator?: Address }): Promise<Instruction> {
  const verdict = await pda.proof.verdict(i.creator ?? (await subjectCreator(read, i.subject)), i.subject);
  return ix.getVoteInstruction({ voter: i.voter, panel: await pda.proof.panel(verdict, i.kind), choice: i.choice }, prog());
}

// ------------------------------------------------------------------ show packs (Grade C)

const te = new TextEncoder();
const ae = getAddressEncoder();
const ad = getAddressDecoder();
async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const buf = new Uint8Array(n); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}
/** onair_proof COMMIT_Q_DOMAIN. */
export const COMMIT_Q_DOMAIN = te.encode("ONAIR_COMMIT_Q1\0");
/** sha256 of the question's text, the call's question_hash. */
export const questionHash = (text: string) => sha256(te.encode(text));
/** What reveal re-hashes: sha256(COMMIT_Q_DOMAIN | subject | question_hash | answer | salt) (onair_proof messages::question_commitment). */
export async function questionCommitment(subject: Address, qHash: Uint8Array, answer: number, salt: Uint8Array): Promise<Uint8Array> {
  return sha256(COMMIT_Q_DOMAIN, new Uint8Array(ae.encode(subject)), qHash, new Uint8Array([answer]), salt);
}
/**
 * A show pack's own subject before any call exists: sha256("ONAIR_PACK_V1" | creator authority | pack id) read as an
 * address. The pack root is committed under it (kind QUESTION; CONFIG_ROOT is house only), so it is on chain before air.
 */
export async function packSubject(authority: Address, packId: string): Promise<Address> {
  return ad.decode(await sha256(te.encode("ONAIR_PACK_V1"), new Uint8Array(ae.encode(authority)), te.encode(packId)));
}

/** commit_questions by the creator's authority (or feed key) for `subject`; the Commitment PDA is keyed by the creator. */
export async function commitQuestionIx(i: { payer: TransactionSigner; signer: TransactionSigner; creatorAuthority: Address; subject: Address; hash: Uint8Array; kind?: number }): Promise<Instruction> {
  const creator = await pda.core.creator(i.creatorAuthority);
  const kind = i.kind ?? COMMIT_KIND.QUESTION;
  return ix.getCommitQuestionsInstruction({ payer: i.payer, signer: i.signer, creator, commitment: await pda.proof.commit(creator, i.subject, kind), subject: i.subject, kind, hash: i.hash }, prog());
}

/**
 * Grade C reveal: answer + salt; the program re-hashes against the commitment and writes a PROVISIONAL verdict.
 * The subject (and a call's Stream) trail the IDL accounts (wave 1e): pass `stream` (`null` for no call) or `read`.
 */
export async function revealIx(i: { payer: TransactionSigner; signer: TransactionSigner; creatorAuthority: Address; subject: Address; mode: ModeCode; questionHash: Uint8Array; answer: number; salt: Uint8Array; read?: Pick<Reader, "raw">; stream?: Address | null }): Promise<Instruction> {
  const creator = await pda.core.creator(i.creatorAuthority);
  const extra = await verdictSubjectAccounts(i.read, i.subject, i.stream);
  return withRemaining(ix.getRevealInstruction({
    payer: i.payer, signer: i.signer, proofConfig: await pda.proof.config(), creator, commitment: await pda.proof.commit(creator, i.subject, COMMIT_KIND.QUESTION),
    verdict: await pda.proof.verdict(creator, i.subject), subject: i.subject, mode: i.mode, questionHash: i.questionHash, answer: i.answer, salt: i.salt,
  }, prog()), extra);
}

/** Permissionless: seat the dispute panel for a disputed verdict (after its committed panel slot; reads the frozen DrawSnapshot). */
export async function drawDisputePanelIx(read: Reader, i: { payer: TransactionSigner; verdict: Address }): Promise<Instruction> {
  return drawPanelIx(read, { payer: i.payer, verdict: i.verdict, kind: PANEL_KIND.DISPUTE });
}

/** Permissionless: rule on a dispute once its panel closed (all voted or past closes_at). */
/** `payer` cranks and pays the disputer's associated token account rent if it was closed (the program recreates it). */
export async function ruleDisputeIx(read: Reader, verdict: Address, payer: TransactionSigner): Promise<Instruction> {
  const disputeAddr = await pda.proof.dispute(verdict);
  const [v, d] = await Promise.all([read.verdict(verdict), read.dispute(disputeAddr)]);
  if (!v || !d) throw new Error("dispute not found");
  const mode = d.mode as ModeCode;
  return ix.getRuleDisputeInstruction({
    proofConfig: await pda.proof.config(), verdict, dispute: disputeAddr, panel: await pda.proof.panel(verdict, PANEL_KIND.DISPUTE), coreConfig: await pda.core.config(), creator: v.creator,
    proofCaller: await pda.proof.callerAuth(), proofAuth: await pda.proof.auth(), coreVaultAuth: await pda.core.vaultAuth(), bondVault: await pda.core.bondVault(mode), disputePool: await pda.core.disputePool(mode),
    escrow: await pda.proof.escrow(mode), disputerToken: await pda.ata(d.disputer, await modeMint(mode)), mint: await modeMint(mode), disputer: d.disputer, payer, coreProgram: pda.programIds().core, tokenProgram: TOKEN_PROGRAM, disputerLock: await pda.proof.disputerLock(d.disputer),
  }, prog());
}

/** Lapse cranks (permissionless; LAPSE_SECS after the panel became necessary with none drawn). */
export { lapseReviewIx, lapseDisputeIx } from "../settle";
import { drawPanelIx } from "../settle";
