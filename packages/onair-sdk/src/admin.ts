/**
 * Operator-side builders: protocol bootstrap (admin), stream running (creator / house runner / keeper) and
 * verdict posting by a feed key. The app never calls these; local end to end, the e2e tests and the house
 * runner do. Every account comes from src/pda.ts, so the same code bootstraps a test validator or devnet.
 */
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import * as coreIx from "./generated/core/instructions";
import * as proofIx from "./generated/proof/instructions";
import * as callsIx from "./generated/calls/instructions";
import * as vaultsIx from "./generated/vaults/instructions";
import * as marketsIx from "./generated/markets/instructions";
import * as perpsIx from "./generated/perps/instructions";
import { ASSOCIATED_TOKEN_PROGRAM, COMMIT_KIND, MODE, NATIVE_MINT, RENT_SYSVAR, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_KIND, type ModeCode } from "./constants";
import * as pda from "./pda";
import { modeMint } from "./mode";
import type { Reader } from "./accounts";
import { withRemaining } from "./subject";
import { ensureLookupTable, lookupAddressesFor } from "./lookup";
import type { OnairClient, SendResult } from "./client";

const ids = () => pda.programIds();
const DEFAULT = "11111111111111111111111111111111" as Address;

// ------------------------------------------------------------------ bootstrap (core admin)

/** core initialize + both mode vault pairs + pass mint; proof initialize + both escrows; calls config + both treasuries. */
export async function bootstrapIxs(i: { admin: TransactionSigner; verdictKey: Address; keeper: Address; feeRecipients: [Address, Address, Address]; exposureCapBps?: number }): Promise<Instruction[][]> {
  const admin = i.admin;
  const coreConfig = await pda.core.config();
  const ptsMint = await pda.core.ptsMint();
  const batches: Instruction[][] = [];
  batches.push([coreIx.getInitializeInstruction({ admin, config: coreConfig, mintAuth: await pda.core.mintAuth(), ptsMint, program: ids().core, programData: await pda.programData(ids().core), callsProgram: ids().calls, proofProgram: ids().proof, exposureCapBps: i.exposureCapBps ?? 8000 }, { programAddress: ids().core })]);
  const modeVaults: Instruction[] = [];
  for (const mode of [0, 1] as ModeCode[]) {
    modeVaults.push(coreIx.getInitModeVaultsInstruction({ admin, config: coreConfig, mint: mode === 0 ? ptsMint : NATIVE_MINT, vaultAuth: await pda.core.vaultAuth(), bondVault: await pda.core.bondVault(mode), disputePool: await pda.core.disputePool(mode), mode }, { programAddress: ids().core }));
  }
  modeVaults.push(coreIx.getInitPassMintInstruction({ admin, config: coreConfig, passMint: await pda.core.passMint(), mintAuth: await pda.core.mintAuth(), token2022Program: TOKEN_2022_PROGRAM }, { programAddress: ids().core }));
  batches.push(modeVaults);
  const proofBatch: Instruction[] = [proofIx.getInitializeInstruction({ admin, coreConfig, proofConfig: await pda.proof.config(), registry: await pda.proof.registry(), proofAuth: await pda.proof.auth(), ptsMint, stakeVault: await pda.proof.stakeVault(), verdictKey: i.verdictKey }, { programAddress: ids().proof })];
  for (const mode of [0, 1] as ModeCode[]) proofBatch.push(proofIx.getInitEscrowInstruction({ admin, proofConfig: await pda.proof.config(), coreConfig, mint: await modeMint(mode), proofAuth: await pda.proof.auth(), escrow: await pda.proof.escrow(mode), mode }, { programAddress: ids().proof }));
  batches.push(proofBatch);
  // P1-01: the Real resolver pool (registry + wSOL stake vault), which Real opens and Real disputes count.
  batches.push([proofIx.getInitRealPoolInstruction({ admin, proofConfig: await pda.proof.config(), mint: NATIVE_MINT, proofAuth: await pda.proof.auth(), registry: await pda.proof.registryReal(), stakeVault: await pda.proof.stakeVaultReal(), tokenProgram: TOKEN_PROGRAM }, { programAddress: ids().proof })]);
  const callsBatch: Instruction[] = [callsIx.getInitConfigInstruction({ admin, config: await pda.calls.config(), program: ids().calls, programData: await pda.programData(ids().calls), keeper: i.keeper, feeRecipients: i.feeRecipients }, { programAddress: ids().calls })];
  for (const mode of [0, 1] as ModeCode[]) callsBatch.push(callsIx.getInitTreasuryInstruction({ admin, config: await pda.calls.config(), coreConfig, mint: await modeMint(mode), treasury: await pda.calls.treasury(mode), granteeAuth: await pda.calls.granteeAuth(), escrow: await pda.calls.escrow(mode), tokenProgram: TOKEN_PROGRAM, mode }, { programAddress: ids().calls }));
  batches.push(callsBatch);
  return batches;
}

export async function registerHouseCreatorIx(admin: TransactionSigner, house: TransactionSigner, feedKey: Address): Promise<Instruction> {
  return coreIx.getRegisterHouseCreatorInstruction({ admin, config: await pda.core.config(), houseAuthority: house, creator: await pda.core.creator(house.address), authorityExcluded: await pda.core.excluded(house.address), feedExcluded: await pda.core.excluded(feedKey), feedKeyClaim: await pda.core.feedKeyClaim(feedKey), feedKey }, { programAddress: ids().core });
}

export async function issuePassIx(admin: TransactionSigner, wallet: Address): Promise<Instruction> {
  const passMint = await pda.core.passMint();
  return coreIx.getIssuePassInstruction({ admin, config: await pda.core.config(), wallet, profile: await pda.core.profile(wallet), excluded: await pda.core.excluded(wallet), passMint, mintAuth: await pda.core.mintAuth(), walletPass: await pda.ata(wallet, passMint, TOKEN_2022_PROGRAM), token2022Program: TOKEN_2022_PROGRAM, associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM }, { programAddress: ids().core });
}

/** Admin moves a wallet's rep by `delta` (onair_core update_reputation; Silver, 500 rep, may stake as a resolver). */
export async function updateReputationIx(admin: TransactionSigner, wallet: Address, delta: number): Promise<Instruction> {
  return coreIx.getUpdateReputationInstruction({ authority: admin, config: await pda.core.config(), profile: await pda.core.profile(wallet), delta }, { programAddress: ids().core });
}

export async function setExcludedIx(admin: TransactionSigner, wallet: Address, reason: number): Promise<Instruction> {
  return coreIx.getSetExcludedInstruction({ admin, config: await pda.core.config(), excluded: await pda.core.excluded(wallet), wallet, reason }, { programAddress: ids().core });
}

// ------------------------------------------------------------------ quorum vaults

export async function initVaultRegistryIx(admin: TransactionSigner): Promise<Instruction> {
  return vaultsIx.getInitRegistryInstruction({ registry: await pda.vaults.registry(), admin, program: ids().vaults, programData: await pda.programData(ids().vaults) }, { programAddress: ids().vaults });
}

/** Owner takes back a pending withdraw request (its shares return from the escrow) before it is processed. */
export async function cancelWithdrawIx(i: { owner: TransactionSigner; kind: number; mode: ModeCode; request: Address }): Promise<Instruction> {
  const vault = await pda.vaults.vault(i.kind, i.mode);
  const shareMint = await pda.vaults.shares(vault);
  return vaultsIx.getCancelWithdrawInstruction({ vault, owner: i.owner, shareMint, shareAccount: await pda.ata(i.owner.address, shareMint), escrow: await pda.vaults.escrow(vault), request: i.request }, { programAddress: ids().vaults });
}

/** Queue `shares` of the owner's vault shares for withdrawal (priced at NAV once the epoch's delay is over and a keeper processes the queue). */
export async function requestWithdrawIx(read: Reader, i: { owner: TransactionSigner; kind: number; mode: ModeCode; shares: bigint }): Promise<Instruction> {
  const vault = await pda.vaults.vault(i.kind, i.mode);
  const v = await read.vault(vault);
  if (!v) throw new Error("vault not found");
  const shareMint = await pda.vaults.shares(vault);
  return vaultsIx.getRequestWithdrawInstruction({
    vault, owner: i.owner, shareMint, shareAccount: await pda.ata(i.owner.address, shareMint), escrow: await pda.vaults.escrow(vault), request: await pda.vaults.withdraw(vault, v.queueTail), shares: i.shares,
  }, { programAddress: ids().vaults });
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

/**
 * Real-mode opens (onair_calls open_call, onair_markets create_market) take the onair_proof ResolverRegistry as the
 * first trailing account (wave 1f, not in the IDL); the program refuses with TooFewResolvers unless it holds
 * REAL_MIN_RESOLVERS staked resolvers (see realOpenReady). Play mode passes nothing.
 */
export async function realOpenAccounts(mode: number): Promise<Address[]> {
  // P1-01: the Real gate reads the wSOL-staked Real registry (not the Play one)
  return mode === MODE.REAL ? [await pda.proof.registryReal()] : [];
}

/** A registered creator opens a pm-AMM market through onair_markets (Real mode appends the resolver registry). */
export async function createMarketIx(i: { creator: TransactionSigner; marketId: bigint; endTs: bigint; name: string; initialPriceBps: number; kind: number; mode: ModeCode; stream: Address; segment: number }): Promise<Instruction> {
  const k = await marketKeys(i.marketId);
  return withRemaining(marketsIx.getCreateMarketInstruction({
    creator: i.creator, coreCreator: await pda.core.creator(i.creator.address), coreConfig: await pda.core.config(), link: k.link, authority: k.authority, pmMarket: k.pmMarket,
    collateralMint: await modeMint(i.mode), yesMint: k.yesMint, noMint: k.noMint, pmVault: k.pmVault, yesMetadata: k.yesMeta, noMetadata: k.noMeta, feeAccount: k.fees, stage: k.stage,
    tokenMetadataProgram: ids().tokenMetadata, pmAmmProgram: ids().pmAmm, tokenProgram: TOKEN_PROGRAM, rent: RENT_SYSVAR,
    marketId: i.marketId, endTs: i.endTs, name: i.name, initialPriceBps: i.initialPriceBps, kind: i.kind, mode: i.mode, stream: i.stream, segment: i.segment,
  }, { programAddress: ids().markets }), await realOpenAccounts(i.mode));
}

/**
 * create_market must be followed, as the NEXT top-level instruction of the same transaction, by the Oracle
 * deposit_liquidity for the same link (else FundingMissing). P2-09: the creator signs both alone (no admin
 * co-sign); the Oracle draw stays bounded by the allowance, MAX_CREATOR_SEED and the creator's bond. Pass `admin`
 * (the onair_core admin) to fund through the admin path instead (not capped by MAX_CREATOR_SEED). P2-08: a
 * non-house creator seeding away from 50% also passes `payerToken` (the funder's collateral token account) for the skew fee.
 */
export async function createFundedMarketIxs(i: Parameters<typeof createMarketIx>[0] & { admin?: TransactionSigner; amount: bigint; payerToken?: Address }): Promise<Instruction[]> {
  return [
    await createMarketIx(i),
    await depositLiquidityIx({ admin: i.admin ?? i.creator, marketId: i.marketId, mode: i.mode, amount: i.amount, creator: i.creator.address, payerToken: i.payerToken }),
  ];
}

/**
 * Opens a funded market end to end: builds create_market + deposit_liquidity, puts their non-signer accounts in a fresh
 * lookup table (paid by the admin; the pair is about 1.8 KB without one, over the 1232-byte limit) and sends both in one
 * transaction paid by the creator, signed by the creator (and the admin when `admin` is given).
 */
export async function openFundedMarket(client: OnairClient, i: Parameters<typeof createFundedMarketIxs>[0], opts: { computeUnits?: number; /** who creates and pays the lookup table (default: the admin; a browser creator passes itself, the admin being a remote co-signer) */ lookupAuthority?: TransactionSigner } = {}): Promise<SendResult> {
  const ixs = await createFundedMarketIxs(i);
  const lookupTables = await ensureLookupTable(client, opts.lookupAuthority ?? i.admin ?? i.creator, lookupAddressesFor(ixs));
  return client.send(ixs, i.creator, { computeUnits: opts.computeUnits ?? 800_000, lookupTables });
}

/**
 * Moves Oracle vault liquidity into a market (draws through the Oracle allowance). The funder (`admin`, the account
 * keeps that name in the IDL) is the market's creator wallet or the Onair admin (P2-09). Wave 1g: the amount is
 * added to the market creator's onair_core exposure, so `creator` (the MarketLink's creator wallet) needs a bond
 * covering it (125% at the default 80% cap; see creatorBondCheck), else ExposureCapExceeded. A creator funder is
 * limited to MAX_CREATOR_SEED per market (SeedOverCap); `payerToken` pays the P2-08 skew fee on a first deposit.
 */
export async function depositLiquidityIx(i: { admin: TransactionSigner; marketId: bigint; mode: ModeCode; amount: bigint; creator: Address; payerToken?: Address }): Promise<Instruction> {
  const k = await marketKeys(i.marketId);
  const oracleVault = await pda.vaults.vault(VAULT_KIND.ORACLE, i.mode);
  return marketsIx.getDepositLiquidityInstruction({
    admin: i.admin, coreConfig: await pda.core.config(), link: k.link, authority: k.authority, pmMarket: k.pmMarket, collateralMint: await modeMint(i.mode), pmVault: k.pmVault, stage: k.stage,
    lpPosition: k.lpPosition, oracleVault, allowance: await pda.vaults.allowance(oracleVault, ids().markets), oracleTreasury: await pda.vaults.treasury(oracleVault),
    granteeAuth: await pda.markets.granteeAuth(), quorumVaultsProgram: ids().vaults, pmAmmProgram: ids().pmAmm, tokenProgram: TOKEN_PROGRAM,
    coreCreator: await pda.core.creator(i.creator), callerAuth: await pda.markets.callerAuth(), onairCoreProgram: ids().core, payerToken: i.payerToken, amount: i.amount,
  }, { programAddress: ids().markets });
}

/**
 * Permissionless: sends a resolved (or, once its refund window has run, a void) market's liquidity back to the Oracle
 * vault and releases the creator's exposure (wave 1g accounts: core config, the creator's Creator PDA, caller auth).
 */
export async function collectLiquidityIx(i: { cranker: TransactionSigner; marketId: bigint; mode: ModeCode; creator: Address }): Promise<Instruction> {
  const k = await marketKeys(i.marketId);
  const oracleVault = await pda.vaults.vault(VAULT_KIND.ORACLE, i.mode);
  return marketsIx.getCollectLiquidityInstruction({
    cranker: i.cranker, link: k.link, authority: k.authority, pmMarket: k.pmMarket, collateralMint: await modeMint(i.mode), yesMint: k.yesMint, noMint: k.noMint, pmVault: k.pmVault,
    stage: k.stage, lpYes: await pda.markets.lpYes(k.link), lpNo: await pda.markets.lpNo(k.link), ret: await pda.markets.ret(k.link), lpPosition: k.lpPosition,
    oracleVault, allowance: await pda.vaults.allowance(oracleVault, ids().markets), oracleTreasury: await pda.vaults.treasury(oracleVault), granteeAuth: await pda.markets.granteeAuth(),
    quorumVaultsProgram: ids().vaults, pmAmmProgram: ids().pmAmm, tokenProgram: TOKEN_PROGRAM,
    coreConfig: await pda.core.config(), coreCreator: await pda.core.creator(i.creator), callerAuth: await pda.markets.callerAuth(), onairCoreProgram: ids().core,
  }, { programAddress: ids().markets });
}

/** Permissionless: resolves a market from its creator's final (or overturned) verdict; a VOID verdict voids it (holders then refund). */
export async function resolveMarketIx(i: { cranker: TransactionSigner; marketId: bigint; creator: Address }): Promise<Instruction> {
  const k = await marketKeys(i.marketId);
  return marketsIx.getResolveInstruction({
    cranker: i.cranker, link: k.link, authority: k.authority, pmMarket: k.pmMarket, verdict: await pda.proof.verdict(await pda.core.creator(i.creator), k.link), pmAmmProgram: ids().pmAmm,
  }, { programAddress: ids().markets });
}

/**
 * Permissionless (wave 1g): voids an OPEN market that has no verdict account at all MARKET_STALE_SECS after its end
 * (NotStale before, VerdictInFlight when any verdict exists). `creator` is the MarketLink's creator wallet.
 */
export async function voidStaleIx(i: { cranker: TransactionSigner; link: Address; creator: Address }): Promise<Instruction> {
  return marketsIx.getVoidStaleInstruction({ cranker: i.cranker, link: i.link, verdict: await pda.proof.verdict(await pda.core.creator(i.creator), i.link) }, { programAddress: ids().markets });
}

export const symBytes = (s: string) => { const b = new Uint8Array(16); b.set(new TextEncoder().encode(s).slice(0, 16)); return b; };

/**
 * `pmMarket` is `market_link.pm_market` (marketKeys(id).pmMarket); it seeds the first mark sample. Opens wait for the TWAP warmup.
 * Wave 1h: `cutTs` must be at or before latestCut(now, market end) (BadCut otherwise; see cutCheck), and the program sets
 * the perp's open interest cap (oi_cap) from the pool depth at the cut.
 */
export async function createPerpMarketIx(i: { admin: TransactionSigner; marketLink: Address; pmMarket: Address; /** the market's authority PDA (marketKeys(id).authority): the Oracle's pm-AMM LP owner, whose share sizes the cap (RT-B-3) */ marketAuthority: Address; mode: ModeCode; sym: string; kind: number; cutTs: bigint; keeper: Address; isHouse: boolean; borrowBpsHour: number }): Promise<{ ix: Instruction; perpMarket: Address }> {
  const perpMarket = await pda.perps.market(i.marketLink);
  const ix = perpsIx.getCreateMarketInstruction({
    admin: i.admin, coreConfig: await pda.core.config(), perpMarket, marketLink: i.marketLink, mint: await modeMint(i.mode), escrow: await pda.perps.escrow(perpMarket),
    tempoVault: await pda.vaults.vault(VAULT_KIND.TEMPO, i.mode), granteeAuth: await pda.perps.granteeAuth(), tokenProgram: TOKEN_PROGRAM, pmMarket: i.pmMarket, oracleLp: await pda.pmAmm.lp(i.pmMarket, i.marketAuthority), delistMarker: await pda.perps.delistMarker(i.marketLink),
    sym: symBytes(i.sym), kind: i.kind, mode: i.mode, cutTs: i.cutTs, keeper: i.keeper, isHouse: i.isHouse, borrowBpsHour: i.borrowBpsHour,
  }, { programAddress: ids().perps });
  return { ix, perpMarket };
}

/**
 * R4 (NF-F): the Onair admin delists a perp nobody has traded (never opened, no collateral, reserve, fees or open interest, not settled), so
 * a squatted creator listing can be replaced. The perp and its escrow close; the rent goes to `marketCreator` (the MarketLink's creator
 * wallet). ZR5 (M1): any tokens somebody sent to the escrow are swept to `dustTo` first (default: the admin's token account of the market's
 * mint; it must exist, so create the admin's wSOL account first for a Real-mode market). ZR5 (L1): the delist leaves a marker, so only the
 * admin can list that market again (send the admin's `createPerpMarketIx` next).
 */
export async function delistPerpMarketIx(i: { admin: TransactionSigner; marketLink: Address; marketCreator: Address; mode?: ModeCode; dustTo?: Address }): Promise<Instruction> {
  const perpMarket = await pda.perps.market(i.marketLink);
  const dustTo = i.dustTo ?? (await pda.ata(i.admin.address, await modeMint(i.mode ?? 0)));
  return perpsIx.getDelistMarketInstruction({
    admin: i.admin, coreConfig: await pda.core.config(), perpMarket, marketLink: i.marketLink, escrow: await pda.perps.escrow(perpMarket),
    granteeAuth: await pda.perps.granteeAuth(), rentTo: i.marketCreator, tokenProgram: TOKEN_PROGRAM, dustTo, delistMarker: await pda.perps.delistMarker(i.marketLink),
  }, { programAddress: ids().perps });
}

/** onair_math DEFAULT_BORROW_BPS_PER_HOUR: the only borrow fee a creator-listed perp takes (0.01% of notional per hour). */
export const CREATOR_PERP_BORROW_BPS_HOUR = 1;

/**
 * fin-chain: the market's own creator lists a perp on a market it funded itself, no Onair signature. Standard terms only (the default borrow
 * fee, the creator as keeper; R4: the symbol is the market's own name whatever `sym` says, and a house operator's market lists as a house perp): the program refuses anything else (CreatorPerpTerms) and a market the creator did
 * not fund (CreatorNotFunded), and keeps every Tempo bound: the per-market 25% reserve cap, the allowance's max_per_draw, the open interest
 * cap sized from the Oracle LP's depth, and the cut gap (`cutTs` at most latestCut). The creator pays the perp and escrow rent.
 */
export async function createCreatorPerpMarketIx(i: { creator: TransactionSigner; marketLink: Address; pmMarket: Address; marketAuthority: Address; mode: ModeCode; sym: string; kind: number; cutTs: bigint }): Promise<{ ix: Instruction; perpMarket: Address }> {
  return createPerpMarketIx({ admin: i.creator, marketLink: i.marketLink, pmMarket: i.pmMarket, marketAuthority: i.marketAuthority, mode: i.mode, sym: i.sym, kind: i.kind, cutTs: i.cutTs, keeper: i.creator.address, isHouse: false, borrowBpsHour: CREATOR_PERP_BORROW_BPS_HOUR });
}

// ------------------------------------------------------------------ streams (creator / runner / keeper)

/** `label` is the stream's catalog slug; its sha256 is stored on the Stream (`labelHash`, P1-16) so a catalog entry can be pinned to its stream. */
export async function createStreamIx(i: { authority: TransactionSigner; id: bigint; mode: ModeCode; coinMint?: Address; label?: string }): Promise<{ ix: Instruction; stream: Address }> {
  const stream = await pda.calls.stream(i.authority.address, i.id);
  const ix = callsIx.getCreateStreamInstruction({ authority: i.authority, config: await pda.calls.config(), creator: await pda.core.creator(i.authority.address), treasury: await pda.calls.treasury(i.mode), stream, id: i.id, mode: i.mode, coinMint: i.coinMint ?? null, label: i.label ?? "" }, { programAddress: ids().calls });
  return { ix, stream };
}

/** P1-03: house calls count exposure on the house bond too, so every stream needs the onair_core accounts. */
async function exposure(stream: { isHouse: boolean; creator: Address }) {
  return { coreConfig: await pda.core.config(), creator: stream.creator, callerAuth: await pda.calls.callerAuth(), coreProgram: ids().core };
}

/**
 * Runner opens the next call; `rideRung` puts the active ride's riders on the survive side. Gives the call address.
 * A Real-mode stream's call carries the resolver registry as its trailing account (realOpenAccounts).
 */
export async function openCallIx(read: Reader, i: { signer: TransactionSigner; stream: Address; questionHash: Uint8Array; secretHash?: Uint8Array; holderThreshold?: bigint; rideRung?: boolean }): Promise<{ ix: Instruction; call: Address }> {
  const s = await read.stream(i.stream);
  if (!s) throw new Error("stream not found");
  const call = await pda.calls.call(i.stream, s.nextCall);
  const ix = callsIx.getOpenCallInstruction({
    signer: i.signer, config: await pda.calls.config(), stream: i.stream, call, ride: i.rideRung ? s.activeRide : undefined, ...(i.rideRung || s.isHouse ? await exposure(s) : {}),
    questionHash: i.questionHash, holderThreshold: i.holderThreshold ?? 0n, secretHash: i.secretHash ?? new Uint8Array(32), seedEach: 0n, rideRung: !!i.rideRung,
  }, { programAddress: ids().calls });
  return { ix: withRemaining(ix, await realOpenAccounts(s.mode)), call };
}

export async function lockCallIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  if (!c) throw new Error("call not found");
  return callsIx.getLockCallInstruction({ stream: c.stream, call }, { programAddress: ids().calls });
}

/**
 * Permissionless settle from the call's verdict (records the pot on the proof verdict, steps the ride, releases exposure).
 * House streams always pass the window Commitment PDA (WindowRequired otherwise); a missing commitment at that
 * address is read on chain as "nothing sealed". A verdict written under the wrong mode voids the call (BAD_VERDICT).
 */
export async function settleCallIx(read: Reader, call: Address): Promise<Instruction> {
  const c = await read.call(call);
  if (!c) throw new Error("call not found");
  const s = await read.stream(c.stream);
  if (!s) throw new Error("stream not found");
  const isRung = c.ride !== DEFAULT;
  const window = s.isHouse ? await pda.proof.commit(s.creator, call, COMMIT_KIND.WINDOW) : undefined;
  return callsIx.getSettleCallInstruction({
    stream: c.stream, call, verdict: await pda.proof.verdict(s.creator, call), window, proofProgram: ids().proof, ride: isRung ? c.ride : undefined,
    coreConfig: await pda.core.config(), callerAuth: await pda.calls.callerAuth(), creator: s.creator, coreProgram: ids().core,
    // N2: a house call that voids for no reveal slashes the house bond inside this instruction (the pool accounts; token program for the CPI).
    ...(s.isHouse ? { coreVaultAuth: await pda.core.vaultAuth(), bondVault: await pda.core.bondVault(s.mode as ModeCode), disputePool: await pda.core.disputePool(s.mode as ModeCode), tokenProgram: TOKEN_PROGRAM } : {}),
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
// Proof settlement lives in ./settle so it can be regenerated alone when onair_proof's IDL changes.
export { ED25519_PROGRAM, settleMessage, ed25519Ix, settleFeedIxs, finalizeIx, postAiVerdictIx, drawPanelIx, recommitPanelSlotIx, lapseReviewIx, lapseDisputeIx } from "./settle";
