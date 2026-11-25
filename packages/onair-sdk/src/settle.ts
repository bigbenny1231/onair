/**
 * Proof settlement builders, kept apart from the rest of the SDK on purpose: onair_proof's settle_feed is
 * getting security fixes (verdict bound to the subject's creator, possibly more accounts), so when the IDL
 * changes only this file and src/generated/proof need regenerating. Everything here is re-exported by admin.
 */
import { address, getAddressEncoder, signBytes, type Address, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import * as proofIx from "./generated/proof/instructions";
import { COMMIT_KIND, GRADE, INSTRUCTIONS_SYSVAR, PANEL_KIND, TOKEN_PROGRAM, type ModeCode } from "./constants";
import * as pda from "./pda";
import { modeMint } from "./mode";
import type { Reader } from "./accounts";
import { verdictSubjectAccounts, withRemaining } from "./subject";

const ids = () => pda.programIds();
export const ED25519_PROGRAM = address("Ed25519SigVerify111111111111111111111111111");


const SETTLE_DOMAIN = new TextEncoder().encode("ONAIR_SETTLE_V1\0");
/** Length of the settle message since P1-14 (123 bytes of fields + the 32-byte cluster tag). */
export const SETTLE_MSG_LEN = 155;
/**
 * The 155-byte message a feed key signs for settle_feed (onair_proof messages::settle_message). `clusterTag` is
 * ProofConfig.cluster_tag (32 bytes; read it with `clusterTagOf`); a message signed for another tag is refused on chain.
 */
export function settleMessage(i: { grade: number; mode: number; subject: Address; outcome: number; evidenceRoot: Uint8Array; drandRound: bigint; clusterTag?: Uint8Array }): Uint8Array {
  const m = new Uint8Array(SETTLE_MSG_LEN);
  m.set(SETTLE_DOMAIN, 0);
  m.set(addrBytes(ids().proof), 16);
  m[48] = i.grade; m[49] = i.mode;
  m.set(addrBytes(i.subject), 50);
  m[82] = i.outcome;
  m.set(i.evidenceRoot, 83);
  new DataView(m.buffer).setBigUint64(115, i.drandRound, true);
  if (i.clusterTag) {
    if (i.clusterTag.length !== 32) throw new Error("cluster tag must be 32 bytes");
    m.set(i.clusterTag, 123);
  }
  return m;
}

/** The cluster tag the proof config binds settle messages to (zero until the admin sets one). */
export async function clusterTagOf(read: Pick<Reader, "proofConfig">): Promise<Uint8Array> {
  const cfg = await read.proofConfig(await pda.proof.config());
  if (!cfg) throw new Error("proof config missing");
  return new Uint8Array(cfg.clusterTag);
}
const addrEnc = getAddressEncoder();
const addrBytes = (a: Address) => new Uint8Array(addrEnc.encode(a));

/** Ed25519 precompile instruction with every offset inside the instruction (one signature). */
export function ed25519Ix(pubkey: Uint8Array, signature: Uint8Array, message: Uint8Array): Instruction {
  const head = new Uint8Array(16);
  const dv = new DataView(head.buffer);
  head[0] = 1; head[1] = 0;
  [48, 0xffff, 16, 0xffff, 112, message.length, 0xffff].forEach((v, k) => dv.setUint16(2 + k * 2, v, true));
  const data = new Uint8Array(112 + message.length);
  data.set(head, 0); data.set(pubkey, 16); data.set(signature, 48); data.set(message, 112);
  return { programAddress: ED25519_PROGRAM, accounts: [], data };
}

/**
 * Grade F / R settle signed by the creator's feed key: [ed25519 precompile, settle_feed].
 * Since wave 1e the program also takes the subject (and a call's Stream) as trailing accounts and refuses a verdict
 * under the wrong mode (BadMode): pass `read` (the subject is read) or `stream` (`null` when the subject is no call).
 */
export async function settleFeedIxs(i: { payer: TransactionSigner; feed: KeyPairSigner; creatorAuthority: Address; subject: Address; grade?: number; mode: ModeCode; outcome: number; evidenceRoot: Uint8Array; drandRound?: bigint; read?: Pick<Reader, "raw" | "proofConfig">; stream?: Address | null; clusterTag?: Uint8Array }): Promise<Instruction[]> {
  const grade = i.grade ?? GRADE.FEED;
  const drandRound = i.drandRound ?? 0n;
  // P1-14: the message ends with the cluster tag of the proof config: given, else read from chain, else zero (the default).
  // (a reader that cannot read the config, or a config not created yet, signs for the zero tag: the chain refuses it if one is set)
  const clusterTag = i.clusterTag ?? (i.read && "proofConfig" in i.read ? await clusterTagOf(i.read as Pick<Reader, "proofConfig">).catch(() => new Uint8Array(32)) : new Uint8Array(32));
  const msg = settleMessage({ grade, mode: i.mode, subject: i.subject, outcome: i.outcome, evidenceRoot: i.evidenceRoot, drandRound, clusterTag });
  const sig = await signBytes(i.feed.keyPair.privateKey, msg);
  const pub = new Uint8Array(addrEnc.encode(i.feed.address));
  const creator = await pda.core.creator(i.creatorAuthority);
  const extra = await verdictSubjectAccounts(i.read, i.subject, i.stream);
  return [
    ed25519Ix(pub, new Uint8Array(sig), msg),
    withRemaining(proofIx.getSettleFeedInstruction({
      payer: i.payer, proofConfig: await pda.proof.config(), creator, verdict: await pda.proof.verdict(creator, i.subject),
      window: grade === GRADE.REPLAY ? await pda.proof.commit(creator, i.subject, COMMIT_KIND.WINDOW) : undefined, instructions: INSTRUCTIONS_SYSVAR,
      floorShard: await pda.proof.floorFor(i.subject),
      subject: i.subject, grade, mode: i.mode, outcome: i.outcome, evidenceRoot: i.evidenceRoot, drandRound,
    }, { programAddress: ids().proof }), extra),
  ];
}

/** `creator` is the subject owner's Creator PDA (see subjectCreator). */
export async function finalizeIx(creator: Address, subject: Address): Promise<Instruction> {
  return proofIx.getFinalizeInstruction({ verdict: await pda.proof.verdict(creator, subject) }, { programAddress: ids().proof });
}

// ------------------------------------------------------------------ Grade M, panels and lapses

/**
 * post_ai_verdict signed by ProofConfig.verdict_key. The fast path (PROVISIONAL) is taken when the models agree
 * and `confidenceBps >= ProofConfig.min_confidence_bps`; otherwise the verdict goes PENDING, commits a panel slot
 * and freezes the resolver registry into a DrawSnapshot paid by the verdict key. The snapshot account must be
 * passed exactly in the PENDING case (else BadSnapshot), so the builder reads the threshold from ProofConfig
 * unless `minConfidenceBps` is given. `creator` is the subject owner's Creator PDA (see subjectCreator). The subject
 * (and a call's Stream) are appended as trailing accounts (wave 1e): from `stream` when given, else read.
 */
export async function postAiVerdictIx(read: Reader | null, i: { verdictKey: TransactionSigner; creator: Address; subject: Address; mode: ModeCode; outcome: number; evidenceRoot: Uint8Array; modelsAgree: boolean; confidenceBps: number; minConfidenceBps?: number; stream?: Address | null }): Promise<{ ix: Instruction; pending: boolean }> {
  let min = i.minConfidenceBps;
  if (min === undefined) {
    if (!read) throw new Error("postAiVerdictIx needs a reader or minConfidenceBps");
    const cfg = await read.proofConfig(await pda.proof.config());
    if (!cfg) throw new Error("proof config missing");
    min = cfg.minConfidenceBps;
  }
  const pending = !(i.modelsAgree && i.confidenceBps >= min);
  const verdict = await pda.proof.verdict(i.creator, i.subject);
  const extra = await verdictSubjectAccounts(read, i.subject, i.stream);
  const ix = withRemaining(proofIx.getPostAiVerdictInstruction({
    verdictKey: i.verdictKey, proofConfig: await pda.proof.config(), creator: i.creator, verdict, registry: await pda.proof.registryOf(i.mode), floorShard: await pda.proof.floorFor(i.subject),
    snapshot: pending ? await pda.proof.snapshot(verdict) : undefined,
    subject: i.subject, mode: i.mode, outcome: i.outcome, evidenceRoot: i.evidenceRoot, modelsAgree: i.modelsAgree, confidenceBps: i.confidenceBps,
  }, { programAddress: ids().proof }), extra);
  return { ix, pending };
}

/** The snapshot of a verdict waiting on a panel, and who gets its rent back when it closes. */
async function snapshotAccounts(read: Reader, verdict: Address): Promise<{ snapshot: Address; snapshotPayer: Address }> {
  const snapshot = await pda.proof.snapshot(verdict);
  const snap = await read.snapshot(snapshot);
  if (!snap) throw new Error("no draw snapshot for this verdict (no panel is waiting)");
  return { snapshot, snapshotPayer: snap.payer };
}

/**
 * draw_panel (anyone, once Verdict.panel_slot has passed): kind 0 review (PENDING Grade M), 1 dispute (DISPUTED).
 * Draws from the DrawSnapshot and closes it to its payer. Needs about 200k CU with a full registry.
 */
export async function drawPanelIx(read: Reader, i: { payer: TransactionSigner; verdict: Address; kind: number }): Promise<Instruction> {
  const v = await read.verdict(i.verdict);
  if (!v) throw new Error("verdict not found");
  const dispute = await pda.proof.dispute(i.verdict);
  const hasDispute = i.kind === PANEL_KIND.DISPUTE || (await read.ownerOf(dispute)) !== null;
  return proofIx.getDrawPanelInstruction({
    payer: i.payer, proofConfig: await pda.proof.config(), verdict: i.verdict, creator: v.creator, registry: await pda.proof.registryOf(v.mode),
    dispute: hasDispute ? dispute : undefined, panel: await pda.proof.panel(i.verdict, i.kind), ...(await snapshotAccounts(read, i.verdict)), kind: i.kind,
  }, { programAddress: ids().proof });
}

/** recommit_panel_slot (anyone) once the committed slot's hash aged out of SlotHashes; refills the snapshot. */
export async function recommitPanelSlotIx(verdict: Address, mode: ModeCode = 0): Promise<Instruction> {
  // `mode` is the verdict's mode: a Real verdict's snapshot refills from the Real (wSOL) registry
  return proofIx.getRecommitPanelSlotInstruction({ verdict, registry: await pda.proof.registryOf(mode), snapshot: await pda.proof.snapshot(verdict) }, { programAddress: ids().proof });
}

/** lapse_review (anyone, LAPSE_SECS after a Grade M verdict went PENDING with no review panel): FINAL VOID; releases the snapshot's seat locks in the registry. */
export async function lapseReviewIx(read: Reader, verdict: Address): Promise<Instruction> {
  const v = await read.verdict(verdict);
  if (!v) throw new Error("verdict not found");
  return proofIx.getLapseReviewInstruction({ verdict, panel: await pda.proof.panel(verdict, PANEL_KIND.REVIEW), ...(await snapshotAccounts(read, verdict)), registry: await pda.proof.registryOf(v.mode) }, { programAddress: ids().proof });
}

/**
 * lapse_dispute (anyone, LAPSE_SECS after a dispute opened with no panel): since wave 1e the verdict becomes FINAL VOID
 * (`original_outcome` keeps the creator's outcome; an unpaid subject refunds), the disputer's bond goes back to
 * `disputerToken` (default: the disputer's mode ATA; the program recreates it, paid by `payer`, when it was closed), the creator's dispute hold is released and
 * the snapshot's seat locks in the registry are freed.
 */
export async function lapseDisputeIx(read: Reader, i: { verdict: Address; payer: TransactionSigner; disputerToken?: Address }): Promise<Instruction> {
  const v = await read.verdict(i.verdict);
  if (!v) throw new Error("verdict not found");
  const disputeAddr = await pda.proof.dispute(i.verdict);
  const d = await read.dispute(disputeAddr);
  if (!d) throw new Error("no dispute on this verdict");
  const mode = d.mode as ModeCode;
  return proofIx.getLapseDisputeInstruction({
    proofConfig: await pda.proof.config(), verdict: i.verdict, dispute: disputeAddr, panel: await pda.proof.panel(i.verdict, PANEL_KIND.DISPUTE),
    ...(await snapshotAccounts(read, i.verdict)), coreConfig: await pda.core.config(), creator: v.creator, proofCaller: await pda.proof.callerAuth(),
    proofAuth: await pda.proof.auth(), escrow: await pda.proof.escrow(mode), disputerToken: i.disputerToken ?? (await pda.ata(d.disputer, await modeMint(mode))), mint: await modeMint(mode), disputer: d.disputer, payer: i.payer,
    coreProgram: ids().core, tokenProgram: TOKEN_PROGRAM, registry: await pda.proof.registryOf(mode), disputerLock: await pda.proof.disputerLock(d.disputer),
  }, { programAddress: ids().proof });
}
