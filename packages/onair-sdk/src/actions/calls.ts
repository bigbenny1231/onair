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

/** Accounts every stream needs for onair_core add/release_exposure (P1-03: a house stream counts exposure on its bond too). */
async function exposureAccounts(stream: { isHouse: boolean; creator: Address }) {
  void stream.isHouse;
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
    // N6: the stream's creator is always passed (its feed key cannot ride); N3 also reads the core config for a house ride's limits.
    ...(await exposureAccounts(stream)), stake: i.stake,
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


// ------------------------------------------------------------------ rent reclaim and dispute payouts (audit fix set)

/** The call's verdict PDA ([verdict, stream.creator, call] under onair_proof); the account may not exist. */
async function verdictFor(stream: Address, creator: Address, call: Address): Promise<Address> {
  void stream;
  return pda.proof.verdict(creator, call);
}

/** Closes a settled or void call's Position and sends its rent back to whoever paid it (`position.rentPayer`). Permissionless. */
export async function closePositionIx(read: Reader, i: { call: Address; owner: Address }): Promise<Instruction> {
  const call = await read.call(i.call);
  const stream = call && (await read.stream(call.stream));
  if (!call || !stream) throw new Error("call not found");
  const position = await pda.calls.position(i.call, i.owner);
  const p = await read.position(position);
  if (!p) throw new Error("position not found");
  return ix.getClosePositionInstruction({ stream: call.stream, call: i.call, position, rentReceiver: p.rentPayer, verdict: await verdictFor(call.stream, stream.creator, i.call) }, { programAddress: pda.programIds().calls });
}

/**
 * Permissionless (RT-A-2): releases the creator exposure that settle_call kept on a settled call while its verdict was
 * disputable, once the verdict is FINAL / OVERTURNED or its dispute window is over. The bond cannot be withdrawn before.
 */
export async function releaseCallExposureIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  return ix.getReleaseCallExposureInstruction({
    stream: c.stream, call, verdict: await verdictFor(c.stream, stream.creator, call), coreConfig: await pda.core.config(), creator: stream.creator,
    callerAuth: await pda.calls.callerAuth(), coreProgram: pda.programIds().core,
  }, { programAddress: pda.programIds().calls });
}

/** Closes a finished call once its positions are closed; rent goes to `call.rentPayer`. Permissionless. */
export async function closeCallIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  return ix.getCloseCallInstruction({ stream: c.stream, call, rentReceiver: c.rentPayer, verdict: await verdictFor(c.stream, stream.creator, call) }, { programAddress: pda.programIds().calls });
}

/** Closes a rider's RidePosition; a busted ride that still has bust shares unclaimed needs its bust call and verdict. */
export async function closeRidePositionIx(read: Reader, i: { ride: Address; owner: Address }): Promise<Instruction> {
  const ride = await read.ride(i.ride);
  const stream = ride && (await read.stream(ride.stream));
  if (!ride || !stream) throw new Error("ride not found");
  const rider = await pda.calls.rider(i.ride, i.owner);
  const r = await read.rider(rider);
  if (!r) throw new Error("rider not found");
  const bust = !none(ride.bustCall);
  return ix.getCloseRidePositionInstruction({
    stream: ride.stream, ride: i.ride, rider, rentReceiver: r.rentPayer,
    bustCall: bust ? ride.bustCall : undefined, verdict: bust ? await verdictFor(ride.stream, stream.creator, ride.bustCall) : undefined,
  }, { programAddress: pda.programIds().calls });
}

/** Closes an ended ride once all its riders are closed; rent goes to `ride.rentPayer`. */
export async function closeRideIx(read: Reader, ride: Address): Promise<Instruction> {
  const r = await read.ride(ride);
  if (!r) throw new Error("ride not found");
  return ix.getCloseRideInstruction({ stream: r.stream, ride, rentReceiver: r.rentPayer }, { programAddress: pda.programIds().calls });
}

async function disputePayoutAccounts(stream: { mode: number }) {
  const mode = stream.mode as ModeCode;
  return { coreConfig: await pda.core.config(), callerAuth: await pda.calls.callerAuth(), coreVaultAuth: await pda.core.vaultAuth(), disputePool: await pda.core.disputePool(mode), treasury: await pda.calls.treasury(mode), escrow: await pda.calls.escrow(mode) };
}

/** Pays a call position's share of an overturned verdict's dispute pool into its owner's Wallet (claim_dispute_payout). */
export async function claimDisputePayoutIx(read: Reader, i: { call: Address; owner: Address }): Promise<Instruction> {
  const call = await read.call(i.call);
  const stream = call && (await read.stream(call.stream));
  if (!call || !stream) throw new Error("call not found");
  const verdict = await verdictFor(call.stream, stream.creator, i.call);
  return ix.getClaimDisputePayoutInstruction({
    stream: call.stream, call: i.call, position: await pda.calls.position(i.call, i.owner), wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode),
    verdict, dispute: await pda.proof.dispute(verdict), ...(await disputePayoutAccounts(stream)),
  }, { programAddress: pda.programIds().calls });
}

/** Same for a ride rider (claim_ride_dispute_payout): `call` is the ride's busting call. */
export async function claimRideDisputePayoutIx(read: Reader, i: { ride: Address; call: Address; owner: Address }): Promise<Instruction> {
  const ride = await read.ride(i.ride);
  const stream = ride && (await read.stream(ride.stream));
  if (!ride || !stream) throw new Error("ride not found");
  const verdict = await verdictFor(ride.stream, stream.creator, i.call);
  return ix.getClaimRideDisputePayoutInstruction({
    stream: ride.stream, call: i.call, ride: i.ride, rider: await pda.calls.rider(i.ride, i.owner), wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode),
    verdict, dispute: await pda.proof.dispute(verdict), ...(await disputePayoutAccounts(stream)),
  }, { programAddress: pda.programIds().calls });
}

// ------------------------------------------------------------------ house penalty, Sentinel seed, remainder sweep (P1-03 / P1-04 / P1-11)

async function poolAccounts(stream: { mode: number }) {
  const mode = stream.mode as ModeCode;
  return { coreConfig: await pda.core.config(), callerAuth: await pda.calls.callerAuth(), coreVaultAuth: await pda.core.vaultAuth(), disputePool: await pda.core.disputePool(mode), treasury: await pda.calls.treasury(mode), escrow: await pda.calls.escrow(mode) };
}

/** Permissionless: a house call that voided because the house never revealed slashes 10% of the players' stake off the house bond into the dispute pool. */
export async function penalizeHouseVoidIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  const mode = stream.mode as ModeCode;
  return ix.getPenalizeHouseVoidInstruction({
    stream: c.stream, call, coreConfig: await pda.core.config(), creator: stream.creator, callerAuth: await pda.calls.callerAuth(), coreVaultAuth: await pda.core.vaultAuth(),
    bondVault: await pda.core.bondVault(mode), disputePool: await pda.core.disputePool(mode), tokenProgram: TOKEN_PROGRAM, coreProgram: pda.programIds().core,
  }, { programAddress: pda.programIds().calls });
}

/** Permissionless: pays a position's pro-rata share of the house void penalty into its owner's Wallet (on top of the refund `claim` pays). */
export async function claimVoidPenaltyIx(read: Reader, i: { call: Address; owner: Address }): Promise<Instruction> {
  const c = await read.call(i.call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  return ix.getClaimVoidPenaltyInstruction({
    stream: c.stream, call: i.call, position: await pda.calls.position(i.call, i.owner), wallet: await pda.calls.wallet(i.owner, stream.mode as ModeCode), ...(await poolAccounts(stream)),
    tokenProgram: TOKEN_PROGRAM, coreProgram: pda.programIds().core,
  }, { programAddress: pda.programIds().calls });
}

/** Same for the riders of a ride rung on the voided call: credited to the ride's index. */
export async function claimVoidPenaltyRideIx(read: Reader, i: { call: Address; ride: Address }): Promise<Instruction> {
  const c = await read.call(i.call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  return ix.getClaimVoidPenaltyRideInstruction({
    stream: c.stream, call: i.call, ride: i.ride, ...(await poolAccounts(stream)), tokenProgram: TOKEN_PROGRAM, coreProgram: pda.programIds().core,
  }, { programAddress: pda.programIds().calls });
}

/**
 * Permissionless: after an overturned house verdict the Sentinel seed takes what the corrected outcome would have paid it
 * (from the same dispute budget as the players); booked as a gain to the Sentinel vault. `sentinel` gives the vault accounts.
 */
export async function claimSeedDisputeIx(read: Reader, i: { call: Address; sentinelVault: Address; sentinelAllowance: Address; sentinelTreasury: Address }): Promise<Instruction> {
  const c = await read.call(i.call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  const verdict = await verdictFor(c.stream, stream.creator, i.call);
  return ix.getClaimSeedDisputeInstruction({
    stream: c.stream, call: i.call, verdict, dispute: await pda.proof.dispute(verdict), ...(await poolAccounts(stream)),
    sentinelVault: i.sentinelVault, sentinelAllowance: i.sentinelAllowance, sentinelTreasury: i.sentinelTreasury, granteeAuth: await pda.calls.granteeAuth(),
    tokenProgram: TOKEN_PROGRAM, vaultsProgram: pda.programIds().vaults, coreProgram: pda.programIds().core,
  }, { programAddress: pda.programIds().calls });
}

/** Permissionless, once claims are over: the dispute budget (or house penalty) nobody claimed goes to the core forfeit counter; close_call waits for it. */
export async function sweepDisputeRemainderIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  const stream = c && (await read.stream(c.stream));
  if (!c || !stream) throw new Error("call not found");
  const verdict = await verdictFor(c.stream, stream.creator, call);
  const dispute = await pda.proof.dispute(verdict);
  return ix.getSweepDisputeRemainderInstruction({
    stream: c.stream, call, verdict, dispute: (await read.ownerOf(dispute)) ? dispute : undefined, coreConfig: await pda.core.config(), callerAuth: await pda.calls.callerAuth(), coreProgram: pda.programIds().core,
  }, { programAddress: pda.programIds().calls });
}

/** Upgrade authority only: the Real per-call pot cap (lamports) and the MagicBlock validator every ER delegation is pinned to. */
export async function setExtraConfigIx(i: { admin: TransactionSigner; realPotCap: bigint; erValidator: Address }): Promise<Instruction> {
  return ix.getSetExtraConfigInstruction({ admin: i.admin, config: await pda.calls.config(), realPotCap: i.realPotCap, erValidator: i.erValidator }, { programAddress: pda.programIds().calls });
}

/** Upgrade authority only: the house stake limits (N3, bps of the house bond's exposure cap), the Real per-wallet share of the pot cap (N4) and the reveal grace seconds (N8, 120..=600; R3-10); 0 = the default of each. */
export async function setHouseParamsIx(i: { admin: TransactionSigner; houseCallCapBps: number; houseWalletCapBps: number; houseReserveBps: number; realWalletCapBps: number; revealGraceSecs: bigint }): Promise<Instruction> {
  return ix.getSetHouseParamsInstruction({
    admin: i.admin, config: await pda.calls.config(), houseCallCapBps: i.houseCallCapBps, houseWalletCapBps: i.houseWalletCapBps, houseReserveBps: i.houseReserveBps,
    realWalletCapBps: i.realWalletCapBps, revealGraceSecs: i.revealGraceSecs,
  }, { programAddress: pda.programIds().calls });
}
