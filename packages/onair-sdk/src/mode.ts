/**
 * Play / Real handling. Play = the PTS mint (onair_core [b"pts_mint"], 6 decimals, 1 SOL = 100 pts);
 * Real = the native mint (wrapped devnet SOL, 9 decimals). Both go through the same code path: a token
 * account of the mode's mint. Real needs wSOL in an associated token account first (wrap), and can be
 * turned back into SOL by closing that account (unwrap).
 */
import { type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { getCloseAccountInstruction, getCreateAssociatedTokenIdempotentInstruction, getSyncNativeInstruction } from "@solana-program/token";
import { getTransferSolInstruction } from "@solana-program/system";
import { NATIVE_MINT, PTS_DECIMALS, PTS_PER_SOL, SOL_DECIMALS, TOKEN_PROGRAM, modeCode, type ModeCode, type ModeName } from "./constants";
import { ata, core } from "./pda";

export const decimals = (mode: ModeName | ModeCode) => (modeCode(mode) === 0 ? PTS_DECIMALS : SOL_DECIMALS);
/** The mode's mint: PTS for Play, the native mint for Real. */
export const modeMint = async (mode: ModeName | ModeCode): Promise<Address> => (modeCode(mode) === 0 ? core.ptsMint() : NATIVE_MINT);

/** UI amount in the mode's unit (points for Play, SOL for Real) to base units. */
export function toBase(mode: ModeName | ModeCode, amount: number): bigint {
  if (!Number.isFinite(amount) || amount < 0) throw new Error(`bad amount ${amount}`);
  const d = decimals(mode);
  const [i, f = ""] = amount.toFixed(d).split(".");
  return BigInt(i!) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0");
}
/** Base units to the UI amount in the mode's unit. */
export function fromBase(mode: ModeName | ModeCode, base: bigint | number): number {
  return Number(BigInt(base)) / 10 ** decimals(mode);
}
/** Base units to SOL-equivalent (the unit pools, bonds and exposure use in the UI: Play points / 100). */
export function toSolEq(mode: ModeName | ModeCode, base: bigint | number): number {
  const v = fromBase(mode, base);
  return modeCode(mode) === 0 ? v / PTS_PER_SOL : v;
}
/** SOL-equivalent to the mode's UI unit. */
export const solEqToUnit = (mode: ModeName | ModeCode, solEq: number) => (modeCode(mode) === 0 ? solEq * PTS_PER_SOL : solEq);

/** The owner's token account for the mode (associated token account of the mode's mint). */
export async function modeTokenAccount(owner: Address, mode: ModeName | ModeCode): Promise<Address> {
  return ata(owner, await modeMint(mode));
}

/** Creates the owner's ATA for `mint` if missing (anyone may pay). */
export async function ensureAtaIx(payer: TransactionSigner, owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM): Promise<{ ix: Instruction; ata: Address }> {
  const a = await ata(owner, mint, tokenProgram);
  return { ata: a, ix: getCreateAssociatedTokenIdempotentInstruction({ payer, ata: a, owner, mint, tokenProgram }) };
}

/** Wrap `lamports` SOL into the owner's wSOL ATA (create if needed, transfer, sync). */
export async function wrapSolIxs(owner: TransactionSigner, lamports: bigint): Promise<Instruction[]> {
  const { ix, ata: a } = await ensureAtaIx(owner, owner.address, NATIVE_MINT);
  if (lamports <= 0n) return [ix];
  return [ix, getTransferSolInstruction({ source: owner, destination: a, amount: lamports }), getSyncNativeInstruction({ account: a })];
}

/** Unwrap: close the owner's wSOL ATA, all of its lamports (wSOL + rent) go back to the owner. */
export async function unwrapSolIxs(owner: TransactionSigner): Promise<Instruction[]> {
  const a = await ata(owner.address, NATIVE_MINT);
  return [getCloseAccountInstruction({ account: a, destination: owner.address, owner })];
}
