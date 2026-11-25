/**
 * Session keys. onair_calls supports a delegated signer natively (create_session / revoke_session, a
 * SessionToken PDA [b"session", owner, signer] with an expiry and a spend cap): place_call, join_ride and
 * cash_out accept the session key instead of the owner. The owner approves once (one wallet popup that
 * also funds the key's fees and, optionally, tops up the mode Wallet); after that every quick call is
 * signed locally by the ephemeral key.
 *
 * Scope and limits (what the program enforces): only those three instructions; total stake <= spend_cap;
 * expires_at <= now + 7 days. Everything else (deposits, withdrawals, perps, markets, coins, bonds,
 * disputes) still needs the owner's signature. The key is held in memory; an app that wants it to survive a reload
 * derives it from a wallet signature (see src/data/solana/sessionStore.ts) so nothing secret is stored.
 * revoke_session closes the token and returns its rent; endSessionIxs also empties the key.
 */
import { createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, type Address, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { MAX_SESSION_SECS } from "./constants";
import { createSessionIx, revokeSessionIx } from "./actions/calls";

export interface SessionPlan { signer: KeyPairSigner; expiresAt: bigint; spendCap: bigint; lamports: bigint }

/** A fresh ephemeral key plus the create_session instruction for it. */
export async function planSession(i: { owner: TransactionSigner; nowSecs: number; ttlSecs?: number; spendCap: bigint; feeLamports?: bigint; key?: KeyPairSigner }): Promise<{ plan: SessionPlan; ixs: Instruction[] }> {
  const signer = i.key ?? (await generateKeyPairSigner());
  const ttl = Math.min(i.ttlSecs ?? 3600, MAX_SESSION_SECS);
  const expiresAt = BigInt(i.nowSecs + ttl);
  const lamports = i.feeLamports ?? 20_000_000n; // fees + position rent for a session's worth of calls
  const ix = await createSessionIx({ owner: i.owner, sessionSigner: signer.address, expiresAt, spendCap: i.spendCap, lamports });
  return { plan: { signer, expiresAt, spendCap: i.spendCap, lamports }, ixs: [ix] };
}

/**
 * Revoke the token and sweep what is left on the session key back to the owner. The whole balance moves: the owner is the fee
 * payer, and a system account that keeps 1..890,879 lamports fails the runtime's rent-state check (InsufficientFundsForRent),
 * which would fail the entire transaction (a Withdraw included). Emptying it to 0 closes the account, which is always allowed.
 * `revoke: false` sweeps only (the token is already gone, or was never created).
 */
export async function endSessionIxs(i: { owner: TransactionSigner; session: KeyPairSigner; leftoverLamports?: bigint; revoke?: boolean }): Promise<Instruction[]> {
  const out: Instruction[] = i.revoke === false ? [] : [await revokeSessionIx({ owner: i.owner, sessionSigner: i.session.address })];
  if (i.leftoverLamports && i.leftoverLamports > 0n) out.push(getTransferSolInstruction({ source: i.session, destination: i.owner.address, amount: i.leftoverLamports }));
  return out;
}

/** Ephemeral key from 32 secret bytes (persisting a key for a tab). */
export const sessionKeyFromBytes = (bytes: Uint8Array) => createKeyPairSignerFromPrivateKeyBytes(bytes, true);
export const isLive = (s: { expiresAt: bigint; spendCap: bigint; spent?: bigint }, nowSecs: number, amount = 0n) => BigInt(nowSecs) < s.expiresAt && (s.spent ?? 0n) + amount <= s.spendCap;
export type { Address };
