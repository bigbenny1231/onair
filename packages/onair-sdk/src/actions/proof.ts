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
  if (i.preflight !== false && (await drawableResolvers(read, { creator: v.creator, disputer: i.disputer.address, mode: v.mode as 0 | 1 })) < MIN_PANEL) {
    throw new OnairTxError(friendlyError("NotEnoughResolvers")!, [], "NotEnoughResolvers");
  }
  const mode = v.mode as ModeCode;
  const from = await pda.ata(i.disputer.address, await modeMint(mode));
  const pre = mode === 1 && i.wrapLamports ? await wrapSolIxs(i.disputer, i.wrapLamports) : [];
  return [...pre, ix.getOpenDisputeInstruction({
    disputer: i.disputer, proofConfig: await pda.proof.config(), verdict: verdictAddr, excluded: await pda.core.excluded(i.disputer.address),
    dispute: await pda.proof.dispute(verdictAddr), coreConfig: await pda.core.config(), creator: v.creator, proofCaller: await pda.proof.callerAuth(),
    from, escrow: await pda.proof.escrow(mode), coreProgram: pda.programIds().core, tokenProgram: TOKEN_PROGRAM, subject: v.subject,
    registry: await pda.proof.registryOf(mode), snapshot: await pda.proof.snapshot(verdictAddr), disputerLock: await pda.proof.disputerLock(i.disputer.address),
    // P1-10: a Real-mode dispute names the disputer's Profile, which must hold an eligibility pass (NotEligible otherwise)
    disputerProfile: mode === 1 ? await pda.core.profile(i.disputer.address) : undefined, claimedOutcome: i.claimedOutcome,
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

/** P1-01: stake wSOL (ProofConfig.realResolverStake, 0.5 SOL by default) into the Real resolver pool, which hears Real-mode disputes. */
export async function stakeResolverRealIx(wallet: TransactionSigner): Promise<Instruction> {
  return ix.getStakeResolverRealInstruction({
    wallet, proofConfig: await pda.proof.config(), profile: await pda.core.profile(wallet.address), excluded: await pda.core.excluded(wallet.address),
    resolver: await pda.proof.resolverReal(wallet.address), registry: await pda.proof.registryReal(), from: await pda.ata(wallet.address, await modeMint(1)),
    stakeVault: await pda.proof.stakeVaultReal(), tokenProgram: TOKEN_PROGRAM,
  }, prog());
}

/** Admin, once: creates the Real resolver registry and its wSOL stake vault (P1-01). */
export async function initRealPoolIx(admin: TransactionSigner): Promise<Instruction> {
  return ix.getInitRealPoolInstruction({
    admin, proofConfig: await pda.proof.config(), mint: await modeMint(1), proofAuth: await pda.proof.auth(), registry: await pda.proof.registryReal(),
    stakeVault: await pda.proof.stakeVaultReal(), tokenProgram: TOKEN_PROGRAM,
  }, prog());
}

/**
 * Admin: the appended proof parameters (Real stake, panel notice window, AI fast-path pot caps per mode, cluster tag). R3-8: a live cluster tag is
 * never replaced; pass 32 zero bytes to keep it (any other value than the live one is refused with ClusterTagLive).
 */
export async function updateExtraParamsIx(i: { admin: TransactionSigner; realResolverStake: bigint; noticeSecs: bigint; aiFastMaxPot: [bigint, bigint]; clusterTag: Uint8Array }): Promise<Instruction> {
  if (i.clusterTag.length !== 32) throw new Error("cluster tag must be 32 bytes");
  return ix.getUpdateExtraParamsInstruction({
    admin: i.admin, proofConfig: await pda.proof.config(), coreConfig: await pda.core.config(),
    realResolverStake: i.realResolverStake, noticeSecs: i.noticeSecs, aiFastMaxPot: i.aiFastMaxPot, clusterTag: i.clusterTag,
  }, prog());
}

/**
 * Admin (R3-9): how long after a market's end a non-VOID MarketLink verdict may still be written, in seconds (0 = the 3 h default; at least
 * 1 h, at most EXIT_DELAY - dispute window - 15 min). A resolver outage shorter than this only delays the verdict; a longer one voids the market.
 */
export async function setMarketVerdictSecsIx(i: { admin: TransactionSigner; secs: bigint }): Promise<Instruction> {
  return ix.getSetMarketVerdictSecsInstruction({ admin: i.admin, proofConfig: await pda.proof.config(), coreConfig: await pda.core.config(), secs: i.secs }, prog());
}

/** P1-07: take back an announced exit (the resolver stays staked and drawable; a new announcement starts a new delay). */
export async function cancelUnstakeResolverIx(wallet: TransactionSigner, mode: ModeCode = 0): Promise<Instruction> {
  return ix.getCancelUnstakeResolverInstruction({ wallet, resolver: await pda.proof.resolverOf(mode, wallet.address) }, prog());
}

/**
 * Announce an exit (RT-A-4). The stake can be taken back with unstakeResolverIx EXIT_DELAY_SECS (6 h) later; the resolver
 * stays drawable meanwhile. While a verdict is disputable the registry floor can hold an exit for at most 24 h more (RT-A-3).
 */
export async function requestUnstakeResolverIx(wallet: TransactionSigner, mode: ModeCode = 0): Promise<Instruction> {
  return ix.getRequestUnstakeResolverInstruction({ wallet, resolver: await pda.proof.resolverOf(mode, wallet.address) }, prog());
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

/** The stake goes back in the pool's own token (PTS for Play, wSOL for Real). All 16 dispute-floor shards ride along (P1-09, BadFloorShards otherwise). */
export async function unstakeResolverIx(wallet: TransactionSigner, mode: ModeCode = 0): Promise<Instruction> {
  const base = ix.getUnstakeResolverInstruction({
    wallet, proofConfig: await pda.proof.config(), resolver: await pda.proof.resolverOf(mode, wallet.address), registry: await pda.proof.registryOf(mode),
    to: await pda.ata(wallet.address, mode === 1 ? await modeMint(1) : await pda.core.ptsMint()), stakeVault: await pda.proof.stakeVaultOf(mode), proofAuth: await pda.proof.auth(), tokenProgram: TOKEN_PROGRAM,
  }, prog());
  return withRemaining(base, await pda.proof.floors());
}

// ------------------------------------------------------------------ closing settled accounts (P1-11), permissionless

/** Closes a FINAL / OVERTURNED verdict 30 days after it settled (its Dispute closed first); the rent goes to whoever paid it. */
export async function closeVerdictIx(read: Reader, verdict: Address): Promise<Instruction> {
  const v = await read.verdict(verdict);
  if (!v) throw new Error("verdict not found");
  return ix.getCloseVerdictInstruction({ verdict, rentReceiver: v.rentPayer, subject: v.subject, dispute: await pda.proof.dispute(verdict) }, prog());
}

/** Closes a tallied panel whose seats are all settled, 30 days after it closed; the rent goes back to whoever drew it. */
export async function closePanelIx(read: Reader, i: { verdict: Address; kind: number }): Promise<Instruction> {
  const panel = await pda.proof.panel(i.verdict, i.kind);
  const p = await read.panel(panel);
  if (!p) throw new Error("panel not found");
  return ix.getClosePanelInstruction({ panel, rentReceiver: p.rentPayer, verdict: i.verdict }, prog());
}

/** Closes a ruled or lapsed dispute 120 days after the ruling (the disputer must have pulled any parked refund); the rent goes to the disputer. */
export async function closeDisputeIx(read: Reader, verdict: Address): Promise<Instruction> {
  const dispute = await pda.proof.dispute(verdict);
  const d = await read.dispute(dispute);
  if (!d) throw new Error("dispute not found");
  return ix.getCloseDisputeInstruction({ dispute, disputer: d.disputer }, prog());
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
    verdict: await pda.proof.verdict(creator, i.subject), floorShard: await pda.proof.floorFor(i.subject), subject: i.subject, mode: i.mode, questionHash: i.questionHash, answer: i.answer, salt: i.salt,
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

// ------------------------------------------------------------------ frame roots (P1-12)

/**
 * commit_frames by the feed key. The first commit for a subject needs nothing more; a later commit REPLACES the root (the clip may
 * still be uploading) until the subject's window ended + 120 s or a verdict exists (FramesFrozen), and then needs the subject
 * (and a call's Stream) as trailing accounts to read the window: pass `read` or `stream` (`null` for a subject that is no call).
 */
export async function commitFramesIx(i: { payer: TransactionSigner; feed: TransactionSigner; creatorAuthority: Address; subject: Address; root: Uint8Array; frameCount: number; firstTs: bigint; lastTs: bigint; read?: Pick<Reader, "raw">; stream?: Address | null }): Promise<Instruction> {
  const creator = await pda.core.creator(i.creatorAuthority);
  const base = ix.getCommitFramesInstruction({
    payer: i.payer, feed: i.feed, creator, frames: await pda.proof.frames(creator, i.subject), verdict: await pda.proof.verdict(creator, i.subject),
    subject: i.subject, root: i.root, frameCount: i.frameCount, firstTs: i.firstTs, lastTs: i.lastTs,
  }, prog());
  const extra = i.read || i.stream !== undefined ? await verdictSubjectAccounts(i.read, i.subject, i.stream) : [];
  return withRemaining(base, extra);
}
