/** onair_core user actions: daily Play points (creates the Profile), creator registration and bond. */
import { type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/core/instructions";
import { ASSOCIATED_TOKEN_PROGRAM, SYSTEM_PROGRAM, TOKEN_PROGRAM, modeCode, type ModeCode, type ModeName } from "../constants";
import * as pda from "../pda";
import { modeMint, wrapSolIxs } from "../mode";

const prog = () => ({ programAddress: pda.programIds().core });

/** 1,000 PTS per wallet per UTC day into the wallet's PTS ATA (created if needed). */
export async function claimDailyIx(wallet: TransactionSigner): Promise<Instruction> {
  const ptsMint = await pda.core.ptsMint();
  return ix.getClaimDailyInstruction({
    wallet, config: await pda.core.config(), profile: await pda.core.profile(wallet.address), excluded: await pda.core.excluded(wallet.address),
    ptsMint, mintAuth: await pda.core.mintAuth(), walletPts: await pda.ata(wallet.address, ptsMint), tokenProgram: TOKEN_PROGRAM,
    associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM, systemProgram: SYSTEM_PROGRAM,
  }, prog());
}

export async function registerCreatorIx(authority: TransactionSigner, feedKey: Address): Promise<Instruction> {
  return ix.getRegisterCreatorInstruction({ authority, config: await pda.core.config(), creator: await pda.core.creator(authority.address), feedKeyClaim: await pda.core.feedKeyClaim(feedKey), feedKey }, prog());
}

/** Post creator bond in a mode (Real wraps the SOL first). Exposure cap = 80% of bond. */
export async function postBondIxs(authority: TransactionSigner, mode: ModeName | ModeCode, amount: bigint): Promise<Instruction[]> {
  const m = modeCode(mode);
  const mint = await modeMint(m);
  const from = await pda.ata(authority.address, mint);
  const pre = m === 1 ? await wrapSolIxs(authority, amount) : [];
  return [...pre, ix.getPostBondInstruction({ authority, config: await pda.core.config(), creator: await pda.core.creator(authority.address), from, bondVault: await pda.core.bondVault(m), mode: m, amount }, prog())];
}

export async function withdrawBondIx(authority: TransactionSigner, mode: ModeName | ModeCode, amount: bigint): Promise<Instruction> {
  const m = modeCode(mode);
  const to = await pda.ata(authority.address, await modeMint(m));
  return ix.getWithdrawBondInstruction({ authority, config: await pda.core.config(), creator: await pda.core.creator(authority.address), to, bondVault: await pda.core.bondVault(m), vaultAuth: await pda.core.vaultAuth(), mode: m, amount }, prog());
}

/**
 * Point the creator's Grade F / R feed key at a new public key (the Onair Bridge's key on the streamer's PC). A feed key
 * belongs to one creator (RT-C-8): a key already registered fails, and the claim on `currentFeedKey` (the creator's
 * present Creator.feedKey) is closed back to the authority.
 */
export async function setFeedKeyIx(authority: TransactionSigner, newKey: Address, currentFeedKey: Address): Promise<Instruction> {
  const creator = await pda.core.creator(authority.address);
  return ix.getSetFeedKeyInstruction({
    authority, creator, newKeyExcluded: await pda.core.excluded(newKey), newFeedKeyClaim: await pda.core.feedKeyClaim(newKey),
    oldFeedKeyClaim: await pda.core.feedKeyClaim(currentFeedKey), newKey,
  }, prog());
}
