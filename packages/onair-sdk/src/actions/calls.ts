/**
 * onair_calls user actions: mode wallet deposit / withdraw, place a call (owner or session key), claim,
 * Ride in (join_ride) and cash out, session keys. The hot path (place_call, join_ride, cash_out) moves
 * Wallet balance with no token CPI, so a funded Wallet plus a session key places calls with no popup.
 */
import { type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/calls/instructions";
import { TOKEN_PROGRAM, modeCode, sideCode, type ModeCode, type ModeName, type SideName } from "../constants";
import * as pda from "../pda";
import { modeMint, wrapSolIxs } from "../mode";
import type { Reader } from "../accounts";

const DEFAULT = "11111111111111111111111111111111" as Address;
const none = (a: Address) => a === DEFAULT;

/** Accounts a creator (non-house) stream needs for onair_core add/release_exposure. */
async function exposureAccounts(stream: { isHouse: boolean; creator: Address }) {
  if (stream.isHouse) return {};
  return { coreConfig: await pda.core.config(), creator: stream.creator, callerAuth: await pda.calls.callerAuth(), coreProgram: pda.programIds().core };
}

export async function depositIxs(input: { owner: TransactionSigner; mode: ModeName | ModeCode; amount: bigint; wrap?: boolean; wsolHeld?: bigint }): Promise<Instruction[]> {
  const mode = modeCode(input.mode);
  const mint = await modeMint(mode);
  const userToken = await pda.ata(input.owner.address, mint);
  const out: Instruction[] = [];
  if (mode === 1 && input.wrap !== false) out.push(...(await wrapSolIxs(input.owner, input.amount - (input.wsolHeld ?? 0n) > 0n ? input.amount - (input.wsolHeld ?? 0n) : 0n)));
  out.push(ix.getDepositInstruction({
    owner: input.owner, treasury: await pda.calls.treasury(mode), wallet: await pda.calls.wallet(input.owner.address, mode), mint, userToken,
    escrow: await pda.calls.escrow(mode), tokenProgram: TOKEN_PROGRAM, mode, amount: input.amount,
  }, { programAddress: pda.programIds().calls }));
  return out;
}

export async function withdrawIx(input: { owner: TransactionSigner; mode: ModeName | ModeCode; amount: bigint; to?: Address }): Promise<Instruction> {
  const mode = modeCode(input.mode);
  const mint = await modeMint(mode);
  return ix.getWithdrawInstruction({
    owner: input.owner, treasury: await pda.calls.treasury(mode), wallet: await pda.calls.wallet(input.owner.address, mode), mint,
    userToken: input.to ?? (await pda.ata(input.owner.address, mint)), escrow: await pda.calls.escrow(mode), granteeAuth: await pda.calls.granteeAuth(),
    tokenProgram: TOKEN_PROGRAM, mode, amount: input.amount,
  }, { programAddress: pda.programIds().calls });
}

export interface PlaceCallInput {
  /** The wallet owner (the Wallet / Position belong to it). */
  owner: Address;
  /** Signs: the owner, or a session key authorized by create_session. */
  signer: TransactionSigner;
  stream: Address;
  call: Address;
  side: SideName;
  amount: bigint;
}

export async function placeCallIx(read: Reader, i: PlaceCallInput): Promise<Instruction> {
  const stream = await read.stream(i.stream);
  if (!stream) throw new Error("stream not found");
  const call = await read.call(i.call);
  if (!call) throw new Error("call not found");
  let holderToken: Address | undefined;
  if (call.holderThreshold > 0n) holderToken = await pda.ata(i.owner, stream.coinMint, await mintProgram(read, stream.coinMint));
  const viaSession = i.signer.address !== i.owner;
  return ix.getPlaceCallInstruction({
    signer: i.signer, config: await pda.calls.config(), stream: i.stream, call: i.call,
    wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode), position: await pda.calls.position(i.call, i.owner),
    session: viaSession ? await pda.calls.session(i.owner, i.signer.address) : undefined,
    excluded: await pda.core.excluded(i.owner), holderToken, ...(await exposureAccounts(stream)),
    side: sideCode(i.side), amount: i.amount,
  }, { programAddress: pda.programIds().calls });
}

/** Show Coin mints may be classic SPL or Token-2022 (DBC supports both): the mint's owner says which. */
async function mintProgram(read: Reader, mint: Address): Promise<Address> {
  return (await read.ownerOf(mint)) ?? TOKEN_PROGRAM;
}

/** Credits a settled position's payout (or a void refund) to the owner's Wallet. Permissionless. */
export async function claimIx(read: Reader, i: { call: Address; owner: Address }): Promise<Instruction> {
  const call = await read.call(i.call);
  if (!call) throw new Error("call not found");
  const stream = await read.stream(call.stream);
  if (!stream) throw new Error("stream not found");
  return ix.getClaimInstruction({ stream: call.stream, call: i.call, position: await pda.calls.position(i.call, i.owner), wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode) }, { programAddress: pda.programIds().calls });
}

export async function joinRideIx(read: Reader, i: { owner: Address; signer: TransactionSigner; ride: Address; stake: bigint }): Promise<Instruction> {
  const ride = await read.ride(i.ride);
  if (!ride) throw new Error("ride not found");
  const stream = await read.stream(ride.stream);
  if (!stream) throw new Error("stream not found");
  const rungOpen = !none(ride.rungCall);
  const viaSession = i.signer.address !== i.owner;
  return ix.getJoinRideInstruction({
    signer: i.signer, config: await pda.calls.config(), stream: ride.stream, ride: i.ride, rider: await pda.calls.rider(i.ride, i.owner),
    wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode), session: viaSession ? await pda.calls.session(i.owner, i.signer.address) : undefined,
    excluded: await pda.core.excluded(i.owner), rungCall: rungOpen ? ride.rungCall : undefined,
    ...(rungOpen ? await exposureAccounts(stream) : {}), stake: i.stake,
  }, { programAddress: pda.programIds().calls });
}

export async function cashOutIx(read: Reader, i: { owner: Address; signer: TransactionSigner; ride: Address }): Promise<Instruction> {
  const ride = await read.ride(i.ride);
  if (!ride) throw new Error("ride not found");
  const stream = await read.stream(ride.stream);
  if (!stream) throw new Error("stream not found");
  const viaSession = i.signer.address !== i.owner;
  return ix.getCashOutInstruction({
    signer: i.signer, stream: ride.stream, ride: i.ride, rider: await pda.calls.rider(i.ride, i.owner),
    wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode), session: viaSession ? await pda.calls.session(i.owner, i.signer.address) : undefined,
    rungCall: ride.status === 0 && !none(ride.rungCall) ? ride.rungCall : undefined,
  }, { programAddress: pda.programIds().calls });
}

/** Authorize `sessionSigner` for place_call / join_ride / cash_out until `expiresAt`, up to `spendCap`; `lamports` funds its fees. */
export async function createSessionIx(i: { owner: TransactionSigner; sessionSigner: Address; expiresAt: bigint; spendCap: bigint; lamports: bigint }): Promise<Instruction> {
  return ix.getCreateSessionInstruction({
    owner: i.owner, session: await pda.calls.session(i.owner.address, i.sessionSigner), sessionSignerAccount: i.sessionSigner,
    sessionSigner: i.sessionSigner, expiresAt: i.expiresAt, spendCap: i.spendCap, lamports: i.lamports,
  }, { programAddress: pda.programIds().calls });
}

export async function revokeSessionIx(i: { owner: TransactionSigner; sessionSigner: Address }): Promise<Instruction> {
  return ix.getRevokeSessionInstruction({ owner: i.owner, session: await pda.calls.session(i.owner.address, i.sessionSigner) }, { programAddress: pda.programIds().calls });
}

