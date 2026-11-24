/** onair_proof user actions: disputes (bond 10% of the pot, 5 to 50 units), resolver stake and votes. */
import { type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/proof/instructions";
import { TOKEN_PROGRAM, type ModeCode } from "../constants";
import * as pda from "../pda";
import { modeMint, wrapSolIxs } from "../mode";
import type { Reader } from "../accounts";

const prog = () => ({ programAddress: pda.programIds().proof });

/** Opens a dispute on the verdict for `subject` (a call, a market link) claiming `claimedOutcome` (1 yes, 2 no, 3 void). */
export async function openDisputeIxs(read: Reader, i: { disputer: TransactionSigner; subject: Address; claimedOutcome: number; wrapLamports?: bigint }): Promise<Instruction[]> {
  const verdictAddr = await pda.proof.verdict(i.subject);
  const v = await read.verdict(verdictAddr);
  if (!v) throw new Error("no verdict for this subject yet");
  const mode = v.mode as ModeCode;
  const from = await pda.ata(i.disputer.address, await modeMint(mode));
  const pre = mode === 1 && i.wrapLamports ? await wrapSolIxs(i.disputer, i.wrapLamports) : [];
  return [...pre, ix.getOpenDisputeInstruction({
    disputer: i.disputer, proofConfig: await pda.proof.config(), verdict: verdictAddr, excluded: await pda.core.excluded(i.disputer.address),
    dispute: await pda.proof.dispute(verdictAddr), coreConfig: await pda.core.config(), creator: v.creator, proofCaller: await pda.proof.callerAuth(),
    from, escrow: await pda.proof.escrow(mode), coreProgram: pda.programIds().core, tokenProgram: TOKEN_PROGRAM, claimedOutcome: i.claimedOutcome,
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

export async function unstakeResolverIx(wallet: TransactionSigner): Promise<Instruction> {
  return ix.getUnstakeResolverInstruction({
    wallet, proofConfig: await pda.proof.config(), resolver: await pda.proof.resolver(wallet.address), registry: await pda.proof.registry(),
    to: await pda.ata(wallet.address, await pda.core.ptsMint()), stakeVault: await pda.proof.stakeVault(), proofAuth: await pda.proof.auth(), tokenProgram: TOKEN_PROGRAM,
  }, prog());
}

/** A drawn panel member votes `choice` (outcome code) on the review or dispute panel of a subject's verdict. */
export async function voteIx(i: { voter: TransactionSigner; subject: Address; kind: number; choice: number }): Promise<Instruction> {
  return ix.getVoteInstruction({ voter: i.voter, panel: await pda.proof.panel(await pda.proof.verdict(i.subject), i.kind), choice: i.choice }, prog());
}
