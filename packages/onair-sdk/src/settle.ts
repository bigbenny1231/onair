/**
 * Proof settlement builders, kept apart from the rest of the SDK on purpose: onair_proof's settle_feed is
 * getting security fixes (verdict bound to the subject's creator, possibly more accounts), so when the IDL
 * changes only this file and src/generated/proof need regenerating. Everything here is re-exported by admin.
 */
import { address, getAddressEncoder, signBytes, type Address, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import * as proofIx from "./generated/proof/instructions";
import { COMMIT_KIND, GRADE, INSTRUCTIONS_SYSVAR, type ModeCode } from "./constants";
import * as pda from "./pda";

const ids = () => pda.programIds();
export const ED25519_PROGRAM = address("Ed25519SigVerify111111111111111111111111111");


const SETTLE_DOMAIN = new TextEncoder().encode("ONAIR_SETTLE_V1\0");
/** The 123-byte message a feed key signs for settle_feed (onair_proof messages::settle_message). */
export function settleMessage(i: { grade: number; mode: number; subject: Address; outcome: number; evidenceRoot: Uint8Array; drandRound: bigint }): Uint8Array {
  const m = new Uint8Array(123);
  m.set(SETTLE_DOMAIN, 0);
  m.set(addrBytes(ids().proof), 16);
  m[48] = i.grade; m[49] = i.mode;
  m.set(addrBytes(i.subject), 50);
  m[82] = i.outcome;
  m.set(i.evidenceRoot, 83);
  new DataView(m.buffer).setBigUint64(115, i.drandRound, true);
  return m;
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

/** Grade F / R settle signed by the creator's feed key: [ed25519 precompile, settle_feed]. */
export async function settleFeedIxs(i: { payer: TransactionSigner; feed: KeyPairSigner; creatorAuthority: Address; subject: Address; grade?: number; mode: ModeCode; outcome: number; evidenceRoot: Uint8Array; drandRound?: bigint }): Promise<Instruction[]> {
  const grade = i.grade ?? GRADE.FEED;
  const drandRound = i.drandRound ?? 0n;
  const msg = settleMessage({ grade, mode: i.mode, subject: i.subject, outcome: i.outcome, evidenceRoot: i.evidenceRoot, drandRound });
  const sig = await signBytes(i.feed.keyPair.privateKey, msg);
  const pub = new Uint8Array(addrEnc.encode(i.feed.address));
  const creator = await pda.core.creator(i.creatorAuthority);
  return [
    ed25519Ix(pub, new Uint8Array(sig), msg),
    proofIx.getSettleFeedInstruction({
      payer: i.payer, proofConfig: await pda.proof.config(), creator, verdict: await pda.proof.verdict(creator, i.subject),
      window: grade === GRADE.REPLAY ? await pda.proof.commit(creator, i.subject, COMMIT_KIND.WINDOW) : undefined, instructions: INSTRUCTIONS_SYSVAR,
      subject: i.subject, grade, mode: i.mode, outcome: i.outcome, evidenceRoot: i.evidenceRoot, drandRound,
    }, { programAddress: ids().proof }),
  ];
}

/** `creator` is the subject owner's Creator PDA (see subjectCreator). */
export async function finalizeIx(creator: Address, subject: Address): Promise<Instruction> {
  return proofIx.getFinalizeInstruction({ verdict: await pda.proof.verdict(creator, subject) }, { programAddress: ids().proof });
}
