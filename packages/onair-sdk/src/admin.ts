/**
 * Operator-side builders: protocol bootstrap (admin), stream running (creator / house runner / keeper) and
 * verdict posting by a feed key. The app never calls these; local end to end, the e2e tests and the house
 * runner do. Every account comes from src/pda.ts, so the same code bootstraps a test validator or devnet.
 */
import { address, getAddressEncoder, signBytes, type Address, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import * as coreIx from "./generated/core/instructions";
import * as proofIx from "./generated/proof/instructions";
import * as callsIx from "./generated/calls/instructions";
import * as vaultsIx from "./generated/vaults/instructions";
import * as marketsIx from "./generated/markets/instructions";
import * as perpsIx from "./generated/perps/instructions";
import { ASSOCIATED_TOKEN_PROGRAM, COMMIT_KIND, GRADE, INSTRUCTIONS_SYSVAR, NATIVE_MINT, RENT_SYSVAR, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_KIND, type ModeCode } from "./constants";
import * as pda from "./pda";
import { modeMint } from "./mode";
import type { Reader } from "./accounts";

const ids = () => pda.programIds();
export const ED25519_PROGRAM = address("Ed25519SigVerify111111111111111111111111111");
const DEFAULT = "11111111111111111111111111111111" as Address;

// ------------------------------------------------------------------ bootstrap (core admin)

/** core initialize + both mode vault pairs + pass mint; proof initialize + both escrows; calls config + both treasuries. */
export async function bootstrapIxs(i: { admin: TransactionSigner; verdictKey: Address; keeper: Address; feeRecipients: [Address, Address, Address]; exposureCapBps?: number }): Promise<Instruction[][]> {
  const admin = i.admin;
  const coreConfig = await pda.core.config();
  const ptsMint = await pda.core.ptsMint();
  const batches: Instruction[][] = [];
  batches.push([coreIx.getInitializeInstruction({ admin, config: coreConfig, mintAuth: await pda.core.mintAuth(), ptsMint, callsProgram: ids().calls, proofProgram: ids().proof, exposureCapBps: i.exposureCapBps ?? 8000 }, { programAddress: ids().core })]);
  const modeVaults: Instruction[] = [];
  for (const mode of [0, 1] as ModeCode[]) {
    modeVaults.push(coreIx.getInitModeVaultsInstruction({ admin, config: coreConfig, mint: mode === 0 ? ptsMint : NATIVE_MINT, vaultAuth: await pda.core.vaultAuth(), bondVault: await pda.core.bondVault(mode), disputePool: await pda.core.disputePool(mode), mode }, { programAddress: ids().core }));
  }
  modeVaults.push(coreIx.getInitPassMintInstruction({ admin, config: coreConfig, passMint: await pda.core.passMint(), mintAuth: await pda.core.mintAuth(), token2022Program: TOKEN_2022_PROGRAM }, { programAddress: ids().core }));
  batches.push(modeVaults);
  const proofBatch: Instruction[] = [proofIx.getInitializeInstruction({ admin, coreConfig, proofConfig: await pda.proof.config(), registry: await pda.proof.registry(), proofAuth: await pda.proof.auth(), ptsMint, stakeVault: await pda.proof.stakeVault(), verdictKey: i.verdictKey }, { programAddress: ids().proof })];
  for (const mode of [0, 1] as ModeCode[]) proofBatch.push(proofIx.getInitEscrowInstruction({ admin, proofConfig: await pda.proof.config(), coreConfig, mint: await modeMint(mode), proofAuth: await pda.proof.auth(), escrow: await pda.proof.escrow(mode), mode }, { programAddress: ids().proof }));
  batches.push(proofBatch);
  const callsBatch: Instruction[] = [callsIx.getInitConfigInstruction({ admin, config: await pda.calls.config(), keeper: i.keeper, feeRecipients: i.feeRecipients }, { programAddress: ids().calls })];
  for (const mode of [0, 1] as ModeCode[]) callsBatch.push(callsIx.getInitTreasuryInstruction({ admin, config: await pda.calls.config(), coreConfig, mint: await modeMint(mode), treasury: await pda.calls.treasury(mode), granteeAuth: await pda.calls.granteeAuth(), escrow: await pda.calls.escrow(mode), tokenProgram: TOKEN_PROGRAM, mode }, { programAddress: ids().calls }));
  batches.push(callsBatch);
  return batches;
}

export async function registerHouseCreatorIx(admin: TransactionSigner, house: TransactionSigner, feedKey: Address): Promise<Instruction> {
  return coreIx.getRegisterHouseCreatorInstruction({ admin, config: await pda.core.config(), houseAuthority: house, creator: await pda.core.creator(house.address), authorityExcluded: await pda.core.excluded(house.address), feedExcluded: await pda.core.excluded(feedKey), feedKey }, { programAddress: ids().core });
}

export async function issuePassIx(admin: TransactionSigner, wallet: Address): Promise<Instruction> {
  const passMint = await pda.core.passMint();
  return coreIx.getIssuePassInstruction({ admin, config: await pda.core.config(), wallet, profile: await pda.core.profile(wallet), excluded: await pda.core.excluded(wallet), passMint, mintAuth: await pda.core.mintAuth(), walletPass: await pda.ata(wallet, passMint, TOKEN_2022_PROGRAM), token2022Program: TOKEN_2022_PROGRAM, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM }, { programAddress: ids().core });
}

export async function setExcludedIx(admin: TransactionSigner, wallet: Address, reason: number): Promise<Instruction> {
  return coreIx.getSetExcludedInstruction({ admin, config: await pda.core.config(), excluded: await pda.core.excluded(wallet), wallet, reason }, { programAddress: ids().core });
}

// ------------------------------------------------------------------ quorum vaults

export async function initVaultRegistryIx(admin: TransactionSigner): Promise<Instruction> {
  return vaultsIx.getInitRegistryInstruction({ registry: await pda.vaults.registry(), admin }, { programAddress: ids().vaults });
}

export const VAULT_QUORUM: Record<number, [number, number]> = { [VAULT_KIND.SENTINEL]: [3, 5], [VAULT_KIND.ORACLE]: [4, 7], [VAULT_KIND.TEMPO]: [3, 4], [VAULT_KIND.HERALD]: [2, 3] };

export async function initializeVaultIx(i: { admin: TransactionSigner; kind: number; mode: ModeCode; signers: Address[]; policy?: { withdrawDelay: bigint; depositCap: bigint; maxMarkStepBps: number; proposalTtl: bigint } }): Promise<Instruction> {
  const vault = await pda.vaults.vault(i.kind, i.mode);
  return vaultsIx.getInitializeVaultInstruction({
    registry: await pda.vaults.registry(), admin: i.admin, vault, mint: await modeMint(i.mode), treasury: await pda.vaults.treasury(vault), shareMint: await pda.vaults.shares(vault), escrow: await pda.vaults.escrow(vault),
    vaultKind: i.kind, mode: i.mode, signers: i.signers, policy: i.policy ?? { withdrawDelay: 3600n, depositCap: 0n, maxMarkStepBps: 200, proposalTtl: 3600n },
  }, { programAddress: ids().vaults });
}

/** Deposit into a vault from the owner's mode ATA, shares to the owner's share ATA (created first by the caller). */
export async function vaultDepositIx(i: { owner: TransactionSigner; kind: number; mode: ModeCode; amount: bigint }): Promise<Instruction> {
  const vault = await pda.vaults.vault(i.kind, i.mode);
  const mint = await modeMint(i.mode);
  const shareMint = await pda.vaults.shares(vault);
  return vaultsIx.getDepositInstruction({ vault, owner: i.owner, mint, source: await pda.ata(i.owner.address, mint), treasury: await pda.vaults.treasury(vault), shareMint, shareAccount: await pda.ata(i.owner.address, shareMint), amount: i.amount }, { programAddress: ids().vaults });
}

/** SET_ALLOWANCE through the quorum: signer 0 proposes, signers 1..t-1 approve, signer 0 executes. */
export async function allowanceIxs(read: Reader, i: { kind: number; mode: ModeCode; signers: TransactionSigner[]; threshold: number; grantee: Address; maxPerDraw: bigint; maxOutstanding: bigint }): Promise<Instruction[][]> {
  const vault = await pda.vaults.vault(i.kind, i.mode);
  const v = await read.vault(vault);
  if (!v) throw new Error("vault missing");
  const proposal = await pda.vaults.proposal(vault, v.nextProposal);
  const s0 = i.signers[0]!;
  const rationale = new Uint8Array(32); rationale.set(new TextEncoder().encode("allowance for grantee"));
  const out: Instruction[][] = [[vaultsIx.getProposeInstruction({ vault, proposer: s0, proposal, actionKind: 3, amount: i.maxPerDraw, target: i.grantee, param: i.maxOutstanding, adjust: 0n, rationaleHash: rationale }, { programAddress: ids().vaults })]];
  for (const s of i.signers.slice(1, i.threshold)) out.push([vaultsIx.getApproveInstruction({ vault, signer: s, proposal }, { programAddress: ids().vaults })]);
  out.push([vaultsIx.getSetAllowanceInstruction({ vault, signer: s0, proposal, granteeProgram: i.grantee, allowance: await pda.vaults.allowance(vault, i.grantee) }, { programAddress: ids().vaults })]);
  return out;
}

// ------------------------------------------------------------------ markets + perps (admin / creator)

export async function marketKeys(marketId: bigint) {
  const pmMarket = await pda.pmAmm.market(marketId);
  const link = await pda.markets.link(pmMarket);
  const authority = await pda.markets.authority(pmMarket);
  const yesMint = await pda.pmAmm.yesMint(pmMarket);
  const noMint = await pda.pmAmm.noMint(pmMarket);
  return {
    pmMarket, link, authority, yesMint, noMint, pmVault: await pda.pmAmm.vault(pmMarket), yesMeta: await pda.tokenMetadata(yesMint), noMeta: await pda.tokenMetadata(noMint),
    fees: await pda.markets.fees(link), stage: await pda.markets.stage(link), lpPosition: await pda.pmAmm.lp(pmMarket, authority),
  };
}

/** A registered creator opens a pm-AMM market through onair_markets. */
export async function createMarketIx(i: { creator: TransactionSigner; marketId: bigint; endTs: bigint; name: string; initialPriceBps: number; kind: number; mode: ModeCode; stream: Address; segment: number }): Promise<Instruction> {
  const k = await marketKeys(i.marketId);
  return marketsIx.getCreateMarketInstruction({
    creator: i.creator, coreCreator: await pda.core.creator(i.creator.address), coreConfig: await pda.core.config(), link: k.link, authority: k.authority, pmMarket: k.pmMarket,
    collateralMint: await modeMint(i.mode), yesMint: k.yesMint, noMint: k.noMint, pmVault: k.pmVault, yesMetadata: k.yesMeta, noMetadata: k.noMeta, feeAccount: k.fees, stage: k.stage,
    tokenMetadataProgram: ids().tokenMetadata, pmAmmProgram: ids().pmAmm, tokenProgram: TOKEN_PROGRAM, rent: RENT_SYSVAR,
    marketId: i.marketId, endTs: i.endTs, name: i.name, initialPriceBps: i.initialPriceBps, kind: i.kind, mode: i.mode, stream: i.stream, segment: i.segment,
  }, { programAddress: ids().markets });
}

/** Admin moves Oracle vault liquidity into a market (draws through the Oracle allowance). */
export async function depositLiquidityIx(i: { admin: TransactionSigner; marketId: bigint; mode: ModeCode; amount: bigint }): Promise<Instruction> {
  const k = await marketKeys(i.marketId);
  const oracleVault = await pda.vaults.vault(VAULT_KIND.ORACLE, i.mode);
  return marketsIx.getDepositLiquidityInstruction({
    admin: i.admin, coreConfig: await pda.core.config(), link: k.link, authority: k.authority, pmMarket: k.pmMarket, collateralMint: await modeMint(i.mode), pmVault: k.pmVault, stage: k.stage,
    lpPosition: k.lpPosition, oracleVault, allowance: await pda.vaults.allowance(oracleVault, ids().markets), oracleTreasury: await pda.vaults.treasury(oracleVault),
    granteeAuth: await pda.markets.granteeAuth(), quorumVaultsProgram: ids().vaults, pmAmmProgram: ids().pmAmm, tokenProgram: TOKEN_PROGRAM, amount: i.amount,
  }, { programAddress: ids().markets });
}

export const symBytes = (s: string) => { const b = new Uint8Array(16); b.set(new TextEncoder().encode(s).slice(0, 16)); return b; };

export async function createPerpMarketIx(i: { admin: TransactionSigner; marketLink: Address; mode: ModeCode; sym: string; kind: number; cutTs: bigint; keeper: Address; isHouse: boolean; borrowBpsHour: number }): Promise<{ ix: Instruction; perpMarket: Address }> {
  const perpMarket = await pda.perps.market(i.marketLink);
  const ix = perpsIx.getCreateMarketInstruction({
    admin: i.admin, coreConfig: await pda.core.config(), perpMarket, marketLink: i.marketLink, mint: await modeMint(i.mode), escrow: await pda.perps.escrow(perpMarket),
    tempoVault: await pda.vaults.vault(VAULT_KIND.TEMPO, i.mode), granteeAuth: await pda.perps.granteeAuth(), tokenProgram: TOKEN_PROGRAM,
    sym: symBytes(i.sym), kind: i.kind, mode: i.mode, cutTs: i.cutTs, keeper: i.keeper, isHouse: i.isHouse, borrowBpsHour: i.borrowBpsHour,
  }, { programAddress: ids().perps });
  return { ix, perpMarket };
}

// ------------------------------------------------------------------ streams (creator / runner / keeper)

export async function createStreamIx(i: { authority: TransactionSigner; id: bigint; mode: ModeCode; coinMint?: Address }): Promise<{ ix: Instruction; stream: Address }> {
  const stream = await pda.calls.stream(i.authority.address, i.id);
  const ix = callsIx.getCreateStreamInstruction({ authority: i.authority, config: await pda.calls.config(), creator: await pda.core.creator(i.authority.address), treasury: await pda.calls.treasury(i.mode), stream, id: i.id, mode: i.mode, coinMint: i.coinMint ?? null }, { programAddress: ids().calls });
  return { ix, stream };
}

async function exposure(stream: { isHouse: boolean; creator: Address }) {
  return stream.isHouse ? {} : { coreConfig: await pda.core.config(), creator: stream.creator, callerAuth: await pda.calls.callerAuth(), coreProgram: ids().core };
}

/** Runner opens the next call; `rideRung` puts the active ride's riders on the survive side. Gives the call address. */
export async function openCallIx(read: Reader, i: { signer: TransactionSigner; stream: Address; questionHash: Uint8Array; secretHash?: Uint8Array; holderThreshold?: bigint; rideRung?: boolean }): Promise<{ ix: Instruction; call: Address }> {
  const s = await read.stream(i.stream);
  if (!s) throw new Error("stream not found");
  const call = await pda.calls.call(i.stream, s.nextCall);
  const ix = callsIx.getOpenCallInstruction({
    signer: i.signer, config: await pda.calls.config(), stream: i.stream, call, ride: i.rideRung ? s.activeRide : undefined, ...(i.rideRung ? await exposure(s) : {}),
    questionHash: i.questionHash, holderThreshold: i.holderThreshold ?? 0n, secretHash: i.secretHash ?? new Uint8Array(32), seedEach: 0n, rideRung: !!i.rideRung,
  }, { programAddress: ids().calls });
  return { ix, call };
}

export async function lockCallIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  if (!c) throw new Error("call not found");
  return callsIx.getLockCallInstruction({ stream: c.stream, call }, { programAddress: ids().calls });
}

/** Permissionless settle from the call's verdict (records the pot on the proof verdict, steps the ride, releases exposure). */
export async function settleCallIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  if (!c) throw new Error("call not found");
  const s = await read.stream(c.stream);
  if (!s) throw new Error("stream not found");
  const isRung = c.ride !== DEFAULT;
  const windowAddr = await pda.proof.commit(call, COMMIT_KIND.WINDOW);
  const hasWindow = s.isHouse && (await read.ownerOf(windowAddr)) !== null;
  return callsIx.getSettleCallInstruction({
    stream: c.stream, call, verdict: await pda.proof.verdict(call), window: hasWindow ? windowAddr : undefined, proofProgram: ids().proof, ride: isRung ? c.ride : undefined,
    coreConfig: await pda.core.config(), callerAuth: await pda.calls.callerAuth(), ...(s.isHouse ? {} : { creator: s.creator, coreProgram: ids().core }),
  }, { programAddress: ids().calls });
}

export async function startRideIx(read: Reader, i: { signer: TransactionSigner; stream: Address; questionHash: Uint8Array; surviveSide: 1 | 2 }): Promise<{ ix: Instruction; ride: Address }> {
  const s = await read.stream(i.stream);
  if (!s) throw new Error("stream not found");
  const ride = await pda.calls.ride(i.stream, s.nextRide);
  return { ride, ix: callsIx.getStartRideInstruction({ signer: i.signer, config: await pda.calls.config(), stream: i.stream, ride, questionHash: i.questionHash, surviveSide: i.surviveSide }, { programAddress: ids().calls }) };
}

export async function endRideIx(i: { signer: TransactionSigner; stream: Address; ride: Address }): Promise<Instruction> {
  return callsIx.getEndRideInstruction({ signer: i.signer, config: await pda.calls.config(), stream: i.stream, ride: i.ride }, { programAddress: ids().calls });
}

// ------------------------------------------------------------------ verdicts (feed key)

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
  return [
    ed25519Ix(pub, new Uint8Array(sig), msg),
    proofIx.getSettleFeedInstruction({
      payer: i.payer, proofConfig: await pda.proof.config(), creator: await pda.core.creator(i.creatorAuthority), verdict: await pda.proof.verdict(i.subject),
      window: grade === GRADE.REPLAY ? await pda.proof.commit(i.subject, COMMIT_KIND.WINDOW) : undefined, instructions: INSTRUCTIONS_SYSVAR,
      subject: i.subject, grade, mode: i.mode, outcome: i.outcome, evidenceRoot: i.evidenceRoot, drandRound,
    }, { programAddress: ids().proof }),
  ];
}

export async function finalizeIx(subject: Address): Promise<Instruction> {
  return proofIx.getFinalizeInstruction({ verdict: await pda.proof.verdict(subject) }, { programAddress: ids().proof });
}
