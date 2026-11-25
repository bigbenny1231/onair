/**
 * onair_coins creator actions. A Show Coin opens in two steps: the screening swarm attests the exact name,
 * symbol and uri for a fresh base mint (attest_screening, signed by the screening key), then the creator signs
 * register_coin with that mint keypair, which opens the Meteora DBC pool on Onair's config for the mode.
 */
import { getAddressDecoder, getAddressEncoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/coins/instructions";
import { FUND_STATUS, VOTE_ACTION, VOTE_STATUS, DBC_POOL_AUTHORITY, SYSTEM_PROGRAM as SYSTEM_PROGRAM_ADDR, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, modeCode, type ModeCode, type ModeName } from "../constants";
import * as pda from "../pda";
import type { Reader } from "../accounts";

const prog = () => ({ programAddress: pda.programIds().coins });
const te = new TextEncoder();

/** onair_coins meta_hash: sha256(name | 0 | symbol | 0 | uri). */
export async function metaHash(name: string, symbol: string, uri: string): Promise<Uint8Array> {
  const parts = [te.encode(name), new Uint8Array([0]), te.encode(symbol), new Uint8Array([0]), te.encode(uri)];
  const buf = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

const ae = getAddressEncoder();
const addrBytes = (a: Address) => new Uint8Array(ae.encode(a));
const cmp = (a: Uint8Array, b: Uint8Array) => { for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! - b[i]!; return 0; };

/** DBC pool PDA: ["pool", config, max(base, quote), min(base, quote)]. */
export async function dbcPool(config: Address, baseMint: Address, quoteMint: Address): Promise<Address> {
  const [hi, lo] = cmp(addrBytes(baseMint), addrBytes(quoteMint)) > 0 ? [baseMint, quoteMint] : [quoteMint, baseMint];
  return pda.pda(pda.programIds().dbc, ["pool", config, hi, lo]);
}

/**
 * onair_coins content_hash: sha256(metadataSha256 | imageSha256), the digest of the coin's metadata JSON bytes and its
 * image bytes. The screening agent attests it (attest_screening), register_coin must repeat it and Coin.contentHash
 * stores it, so a client that fetches the uri compares the bytes it got with the chain.
 */
export async function contentHash(metadataSha256: Uint8Array, imageSha256: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(metadataSha256.length + imageSha256.length);
  buf.set(metadataSha256, 0); buf.set(imageSha256, metadataSha256.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

/** register_coin for a screened mint. `baseMint` is the fresh keypair the screening attested; both it and the creator sign. `contentHash` is the digest the screening attested (see contentHash()). */
export async function registerCoinIx(read: Reader, i: { creator: TransactionSigner; baseMint: TransactionSigner; mode: ModeName | ModeCode; name: string; symbol: string; uri: string; contentHash: Uint8Array }): Promise<{ ix: Instruction; coin: Address; pool: Address }> {
  const m = modeCode(i.mode);
  const config = await pda.coins.config();
  const cfg = await read.coinsConfig(config);
  if (!cfg) throw new Error("onair_coins is not configured on this cluster");
  const quoteMint = cfg.quoteMint[m]!;
  const dbcConfig = cfg.dbcConfig[m]!;
  const quoteTokenProgram = (await read.ownerOf(quoteMint)) === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
  const coin = await pda.coins.coin(i.baseMint.address);
  const pool = await dbcPool(dbcConfig, i.baseMint.address, quoteMint);
  return {
    coin, pool,
    ix: ix.getRegisterCoinInstruction({
      config, screening: await pda.coins.screening(i.baseMint.address), creator: i.creator, creatorProfile: await pda.core.creator(i.creator.address), baseMint: i.baseMint, quoteMint,
      coin, holderFund: await pda.coins.holderFund(coin), dbcConfig, poolAuthority: DBC_POOL_AUTHORITY, pool, baseVault: await pda.dbc.baseVault(i.baseMint.address, pool),
      quoteVault: await pda.dbc.quoteVault(quoteMint, pool), quoteTokenProgram, baseTokenProgram: TOKEN_2022_PROGRAM, dbcEventAuthority: await pda.dbc.eventAuthority(), dbcProgram: pda.programIds().dbc,
      mode: m, name: i.name, symbol: i.symbol, uri: i.uri, contentHash: i.contentHash,
    }, prog()),
  };
}

/** Meteora DAMM v2 (cp-amm): where a graduated DBC pool lives. The fee-claimer PDA owns the partner's position NFT there. */
export const DAMM_V2_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG" as Address;

/** The coin's bound DAMM base vault, if the admin or keeper bound it (NF-7): then it must be passed wherever circulating supply is counted. */
async function dammVaultOf(read: Pick<Reader, "coin">, coin: Address): Promise<{ c: NonNullable<Awaited<ReturnType<Reader["coin"]>>>; dammVault: Address | undefined }> {
  const c = await coinOrThrow(read, coin);
  const v = (c as unknown as { dammBaseVault?: Address }).dammBaseVault;
  return { c, dammVault: v && v !== (SYSTEM_PROGRAM_ADDR as Address) ? v : undefined };
}

/**
 * NF-2 / R3-5: stakes `amount` (>= 1% of the live circulating supply, not the creator wallet) of the vetoer's base tokens against a spend
 * vote: while it is still open (the stake counts twice and decides at execute_vote) or after it passed, inside its timelock (counts once:
 * the late veto weight must exceed the whole yes tally). The tokens are locked in the vote's escrow (see releaseVetoIx).
 */
export async function vetoVoteIx(read: Pick<Reader, "coin">, i: { vetoer: TransactionSigner; coin: Address; vote: Address; amount: bigint }): Promise<Instruction> {
  const { c, dammVault } = await dammVaultOf(read, i.coin);
  return ix.getVetoVoteInstruction({
    config: await pda.coins.config(), coin: i.coin, vote: i.vote, escrow: await pda.coins.voteEscrow(i.vote), stake: await pda.coins.vetoStake(i.vote, i.vetoer.address),
    vetoerToken: await pda.ata(i.vetoer.address, c.baseMint, TOKEN_2022_PROGRAM), baseMint: c.baseMint, baseVault: await pda.dbc.baseVault(c.baseMint, c.pool), dammVault,
    vetoer: i.vetoer, baseTokenProgram: TOKEN_2022_PROGRAM, amount: i.amount,
  }, prog());
}

/** Returns a vetoer's staked tokens once the lock ran out (max(48 h, the config's max vote length) after the last stake) and closes the stake. */
export async function releaseVetoIx(read: Pick<Reader, "coin">, i: { vetoer: TransactionSigner; coin: Address; vote: Address }): Promise<Instruction> {
  const c = await coinOrThrow(read, i.coin);
  return ix.getReleaseVetoInstruction({
    vote: i.vote, escrow: await pda.coins.voteEscrow(i.vote), stake: await pda.coins.vetoStake(i.vote, i.vetoer.address),
    vetoerToken: await pda.ata(i.vetoer.address, c.baseMint, TOKEN_2022_PROGRAM), baseMint: c.baseMint, vetoer: i.vetoer, baseTokenProgram: TOKEN_2022_PROGRAM,
  }, prog());
}

/**
 * Permissionless (R3-6): binds the graduated coin's DAMM pool base-token vault (excluded from circulating supply, NF-7). `dammVault` must be
 * the base-token vault of the DAMM v2 pool derived from the coin's DBC config (its `migration_fee_option` picks the DAMM config) and mints:
 * pool `["pool", config, max(base, quote), min(base, quote)]`, vault `["token_vault", base_mint, pool]` under the DAMM v2 program; the
 * program refuses any other account. The coin's DBC config account is read from the coin.
 */
export async function bindDammVaultIx(read: Pick<Reader, "coin">, i: { signer: TransactionSigner; coin: Address; dammVault: Address }): Promise<Instruction> {
  const c = await coinOrThrow(read, i.coin);
  return ix.getBindDammVaultInstruction({
    coin: i.coin, dbcConfig: c.dbcConfig, dammVault: i.dammVault, dammPoolAuthority: await pda.pda(DAMM_V2_PROGRAM as Address, ["pool_authority"]), signer: i.signer,
  }, prog());
}

/**
 * Permissionless (R4, NF-C): the fallback for `bindDammVaultIx` when DBC migrated the coin with a DAMM v2 config that is not in the program's table.
 * The program verifies the migrated pool itself: `dammConfig` must be a DAMM-owned Config whose pool_creator_authority is DBC's pool authority,
 * `dammPool` the pool derived from it and the coin's mints (owner DAMM, naming the coin's base and quote mint) and `dammVault` that pool's
 * base-token vault. Never re-points a bound coin.
 */
export async function bindDammVaultFromPoolIx(i: { signer: TransactionSigner; coin: Address; dammConfig: Address; dammPool: Address; dammVault: Address }): Promise<Instruction> {
  return ix.getBindDammVaultFromPoolInstruction({
    coin: i.coin, dammConfig: i.dammConfig, dammPool: i.dammPool, dammVault: i.dammVault, dammPoolAuthority: await pda.pda(DAMM_V2_PROGRAM as Address, ["pool_authority"]), signer: i.signer,
  }, prog());
}

/** Permissionless: books base tokens that reached holder_base outside the claim paths so the 25% spend cap sees them (NF-8). */
export async function syncHolderBaseIx(i: { coin: Address }): Promise<Instruction> {
  return ix.getSyncHolderBaseInstruction({ coin: i.coin, holderBase: await pda.coins.holderBase(i.coin) }, prog());
}

/** A backer votes on the fund's next milestone, weighted by their contribution (P3-01). The coin creator's wallet cannot. */
export async function voteMilestoneIx(i: { backer: TransactionSigner; fund: Address; approve: boolean }): Promise<Instruction> {
  return ix.getVoteMilestoneInstructionAsync({ fund: i.fund, backer: i.backer, approve: i.approve }, prog());
}

/** Claims the partner's pool-creation fee from the DBC pool: Real coins into the holder fund, Play coins to the creator wallet. Anyone may send it (P3-02). */
export async function claimPartnerPoolCreationFeeIx(i: { coin: Address; creatorWallet: Address; dbcConfig: Address; pool: Address; quoteTokenProgram?: Address }): Promise<Instruction> {
  return ix.getClaimPartnerPoolCreationFeeInstruction({
    config: await pda.coins.config(), coin: i.coin, feeClaimer: await pda.coins.feeClaimer(), dbcConfig: i.dbcConfig, pool: i.pool,
    holderFund: await pda.coins.holderFund(i.coin), creatorWallet: i.creatorWallet, quoteTokenProgram: i.quoteTokenProgram ?? TOKEN_PROGRAM,
    dbcEventAuthority: await pda.dbc.eventAuthority(),
  }, prog());
}

/** Claims the swap fees of the fee-claimer's DAMM v2 position into holder_base / holder_fund. Anyone may send it (P3-02). */
export async function claimPositionFeeIx(i: {
  payer: TransactionSigner; coin: Address; baseMint: Address; dammPool: Address; position: Address; positionNftAccount: Address;
  tokenAMint: Address; tokenBMint: Address; tokenAVault: Address; tokenBVault: Address; quoteTokenProgram?: Address;
}): Promise<Instruction> {
  const dammAuth = await pda.pda(DAMM_V2_PROGRAM, ["pool_authority"]);
  const dammEvents = await pda.pda(DAMM_V2_PROGRAM, ["__event_authority"]);
  return ix.getClaimPositionFeeInstruction({
    config: await pda.coins.config(), coin: i.coin, feeClaimer: await pda.coins.feeClaimer(), holderBase: await pda.coins.holderBase(i.coin),
    holderFund: await pda.coins.holderFund(i.coin), baseMint: i.baseMint, quoteTokenProgram: i.quoteTokenProgram ?? TOKEN_PROGRAM,
    dammPoolAuthority: dammAuth, dammPool: i.dammPool, position: i.position, tokenAVault: i.tokenAVault, tokenBVault: i.tokenBVault,
    tokenAMint: i.tokenAMint, tokenBMint: i.tokenBMint, positionNftAccount: i.positionNftAccount, dammEventAuthority: dammEvents, payer: i.payer,
  }, prog());
}
// ------------------------------------------------------------------ holder votes and creator funds (P6-02 / P6-03)

import { ensureAtaIx } from "../mode";

export { VOTE_ACTION, VOTE_STATUS, FUND_STATUS };

/** sha256 of a UTF-8 title or question (what the program stores as title_hash / question_hash). */
export async function textHash(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(text)));
}

async function quoteProgram(read: Pick<Reader, "ownerOf">, quoteMint: Address): Promise<Address> {
  return (await read.ownerOf(quoteMint)) === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
}
async function coinOrThrow(read: Pick<Reader, "coin">, coin: Address) {
  const c = await read.coin(coin);
  if (!c) throw new Error("coin not found");
  return c;
}

/**
 * Opens a holder vote on `coin`. The creator (or keeper) may open any action; a holder at the proposer level may open Signal and
 * SpawnMarket votes (then `proposerToken` is the holder's own base-mint token account, attached automatically). Gives the vote address.
 */
export async function createVoteIx(read: Pick<Reader, "coin">, i: { proposer: TransactionSigner; coin: Address; action: number; target?: Address; amount?: bigint; param?: bigint; questionHash: Uint8Array; durationSecs: number | bigint; fund?: Address }): Promise<{ ix: Instruction; vote: Address; id: bigint }> {
  const c = await coinOrThrow(read, i.coin);
  const vote = await pda.coins.vote(i.coin, c.nextVote);
  const privileged = c.creator === i.proposer.address;
  // P3-03: a RELEASE_MILESTONE vote names its creator fund as the target (and passes the fund account, which records the one pending vote);
  // `param` is the milestone index (the fund's next one). Any other action takes no fund.
  const release = i.action === VOTE_ACTION.RELEASE_MILESTONE;
  const fund = release ? (i.fund ?? i.target) : undefined;
  if (release && !fund) throw new Error("a release-milestone vote needs the fund (target)");
  const instruction = ix.getCreateVoteInstruction({
    config: await pda.coins.config(), coin: i.coin, vote, escrow: await pda.coins.voteEscrow(vote), baseMint: c.baseMint,
    // P3-04: quorum, payee bar and veto floors read the circulating supply: mint supply minus what the DBC pool's base vault still holds
    baseVault: await pda.dbc.baseVault(c.baseMint, c.pool), dammVault: (c as unknown as { dammBaseVault?: Address }).dammBaseVault !== (SYSTEM_PROGRAM_ADDR as Address) ? (c as unknown as { dammBaseVault?: Address }).dammBaseVault : undefined, fund,
    // the creator needs no holder token account; the keeper is told apart on chain by its address, so a non-creator passes its own
    proposerToken: privileged ? undefined : await pda.ata(i.proposer.address, c.baseMint, TOKEN_2022_PROGRAM),
    proposer: i.proposer, baseTokenProgram: TOKEN_2022_PROGRAM,
    voteAction: i.action, target: (release ? fund : i.target) ?? (SYSTEM_PROGRAM_ADDR as Address), amount: i.amount ?? 0n, param: i.param ?? 0n, questionHash: i.questionHash, durationSecs: i.durationSecs,
  }, prog());
  return { ix: instruction, vote, id: c.nextVote };
}

/** Locks `amount` base tokens on `option` (0 = yes for fund and milestone votes) until the vote ends. */
export async function castVoteIx(read: Pick<Reader, "coin">, i: { voter: TransactionSigner; coin: Address; vote: Address; option: 0 | 1; amount: bigint }): Promise<Instruction> {
  const c = await coinOrThrow(read, i.coin);
  return ix.getCastVoteInstruction({
    config: await pda.coins.config(), coin: i.coin, vote: i.vote, escrow: await pda.coins.voteEscrow(i.vote), lock: await pda.coins.lock(i.vote, i.voter.address),
    voterToken: await pda.ata(i.voter.address, c.baseMint, TOKEN_2022_PROGRAM), baseMint: c.baseMint, voter: i.voter, baseTokenProgram: TOKEN_2022_PROGRAM, option: i.option, amount: i.amount,
  }, prog());
}

/** After the vote ended: the voter's locked tokens go back and the lock closes (rent to the voter). */
export async function unlockVoteIx(read: Pick<Reader, "coin">, i: { voter: TransactionSigner; coin: Address; vote: Address }): Promise<Instruction> {
  const c = await coinOrThrow(read, i.coin);
  return ix.getUnlockInstruction({
    vote: i.vote, escrow: await pda.coins.voteEscrow(i.vote), lock: await pda.coins.lock(i.vote, i.voter.address), voterToken: await pda.ata(i.voter.address, c.baseMint, TOKEN_2022_PROGRAM),
    baseMint: c.baseMint, voter: i.voter, baseTokenProgram: TOKEN_2022_PROGRAM,
  }, prog());
}

/** Permissionless: settles an ended vote (passed / failed). */
export async function executeVoteIx(read: Pick<Reader, "coin">, i: { coin: Address; vote: Address }): Promise<Instruction> {
  const { c, dammVault } = await dammVaultOf(read, i.coin);
  return ix.getExecuteVoteInstruction({
    config: await pda.coins.config(), coin: i.coin, vote: i.vote, baseMint: c.baseMint, baseVault: await pda.dbc.baseVault(c.baseMint, c.pool), dammVault,
  }, prog());
}

/** The coin's creator opens a fund: `goal` quote base units by `deadline` (unix s), released in 1 to 4 milestones whose bps sum to 10,000. Gives the fund address. */
export async function createFundIx(read: Pick<Reader, "coin" | "ownerOf">, i: { creator: TransactionSigner; coin: Address; goal: bigint; deadline: bigint | number; milestonesBps: number[]; titleHash: Uint8Array }): Promise<{ ix: Instruction; fund: Address; id: bigint }> {
  const c = await coinOrThrow(read, i.coin);
  const fund = await pda.coins.fund(i.coin, c.nextFund);
  const instruction = ix.getCreateFundInstruction({
    coin: i.coin, fund, vault: await pda.coins.fundVault(fund), quoteMint: c.quoteMint, creator: i.creator, quoteTokenProgram: await quoteProgram(read, c.quoteMint),
    goal: i.goal, deadline: i.deadline, milestonesBps: i.milestonesBps, titleHash: i.titleHash,
  }, prog());
  return { ix: instruction, fund, id: c.nextFund };
}

/** Back a fund with `amount` of its quote token from the backer's own token account (Real: wrap first with wrapSolIxs). */
export async function contributeIx(read: Pick<Reader, "ownerOf">, i: { backer: TransactionSigner; fund: Address; quoteMint: Address; amount: bigint }): Promise<Instruction> {
  const tp = await quoteProgram(read, i.quoteMint);
  return ix.getContributeInstruction({
    fund: i.fund, vault: await pda.coins.fundVault(i.fund), contribution: await pda.coins.contribution(i.fund, i.backer.address),
    source: await pda.ata(i.backer.address, i.quoteMint, tp), quoteMint: i.quoteMint, backer: i.backer, quoteTokenProgram: tp, amount: i.amount,
  }, prog());
}

/** Settles the fund's next milestone with its executed RELEASE_MILESTONE vote (permissionless; pays the creator's own token account). */
export async function releaseMilestoneIx(read: Pick<Reader, "ownerOf">, i: { fund: Address; vote: Address; creator: Address; quoteMint: Address }): Promise<Instruction> {
  const tp = await quoteProgram(read, i.quoteMint);
  return ix.getReleaseMilestoneInstruction({
    fund: i.fund, vault: await pda.coins.fundVault(i.fund), vote: i.vote, creatorToken: await pda.ata(i.creator, i.quoteMint, tp), quoteMint: i.quoteMint, quoteTokenProgram: tp,
  }, prog());
}

/** A backer's pro-rata refund once the fund failed or missed its goal; creates the backer's token account first when missing. */
export async function refundFundIxs(read: Pick<Reader, "ownerOf">, i: { backer: TransactionSigner; fund: Address; quoteMint: Address }): Promise<Instruction[]> {
  const tp = await quoteProgram(read, i.quoteMint);
  const { ix: ata, ata: backerToken } = await ensureAtaIx(i.backer, i.backer.address, i.quoteMint, tp);
  return [ata, ix.getRefundInstruction({
    fund: i.fund, vault: await pda.coins.fundVault(i.fund), contribution: await pda.coins.contribution(i.fund, i.backer.address), backerToken, quoteMint: i.quoteMint, backer: i.backer, quoteTokenProgram: tp,
  }, prog())];
}

async function partnerClaimAccounts(read: Pick<Reader, "coin" | "ownerOf">, coin: Address) {
  const c = await coinOrThrow(read, coin);
  return {
    config: await pda.coins.config(), coin, feeClaimer: await pda.coins.feeClaimer(), dbcConfig: c.dbcConfig, pool: c.pool, holderFund: c.holderFund,
    quoteVault: await pda.dbc.quoteVault(c.quoteMint, c.pool), quoteMint: c.quoteMint, quoteTokenProgram: await quoteProgram(read, c.quoteMint), dbcEventAuthority: await pda.dbc.eventAuthority(),
  };
}
/** Permissionless: the DBC pool's partner surplus (quote left after the curve) goes into the coin's holder fund. */
export async function claimPartnerSurplusIx(read: Pick<Reader, "coin" | "ownerOf">, coin: Address): Promise<Instruction> {
  return ix.getClaimPartnerSurplusInstruction(await partnerClaimAccounts(read, coin), prog());
}
/** Permissionless: the pool's migration fee share goes into the coin's holder fund. */
export async function claimMigrationFeeIx(read: Pick<Reader, "coin" | "ownerOf">, coin: Address): Promise<Instruction> {
  return ix.getClaimMigrationFeeInstruction(await partnerClaimAccounts(read, coin), prog());
}

/** Owner wallet of an SPL token account (the payee a spend vote pays): bytes 32..64 of the account. */
async function tokenOwner(read: Pick<Reader, "raw">, tokenAccount: Address): Promise<Address> {
  const r = await read.raw(tokenAccount);
  if (!r || r.data.length < 64) throw new Error("destination token account not found");
  return getAddressDecoder().decode(r.data.slice(32, 64));
}

/**
 * Pays an executed HOLDER_BASE_SPEND vote: `amount` base tokens from the coin's holder base account to the vote's target token account.
 * P3-01: the payee (the destination's owner wallet) is recorded in a PayeeApproval PDA after the spend; `payer` pays that rent. A payee nobody
 * paid before (and always the coin creator or the vote's proposer) needs the payee bar and the 48 h timelock after the vote passed.
 */
export async function holderBaseSpendIx(read: Pick<Reader, "coin" | "raw">, i: { coin: Address; vote: Address; destination: Address; payer: TransactionSigner }): Promise<Instruction> {
  const c = await coinOrThrow(read, i.coin);
  const owner = await tokenOwner(read, i.destination);
  return ix.getHolderBaseSpendInstruction({
    coin: i.coin, vote: i.vote, holderBase: await pda.coins.holderBase(i.coin), destination: i.destination, baseMint: c.baseMint, baseTokenProgram: TOKEN_2022_PROGRAM,
    payeeApproval: await pda.coins.payeeApproval(i.coin, owner), payer: i.payer,
  }, prog());
}
/** Pays an executed HOLDER_FUND_SPEND vote from the holder fund to the vote's target token account (same payee rules as holderBaseSpendIx). */
export async function fundSpendIx(read: Pick<Reader, "coin" | "ownerOf" | "raw">, i: { coin: Address; vote: Address; destination: Address; payer: TransactionSigner }): Promise<Instruction> {
  const c = await coinOrThrow(read, i.coin);
  const owner = await tokenOwner(read, i.destination);
  return ix.getFundSpendInstruction({
    coin: i.coin, vote: i.vote, holderFund: c.holderFund, destination: i.destination, quoteMint: c.quoteMint, quoteTokenProgram: await quoteProgram(read, c.quoteMint),
    payeeApproval: await pda.coins.payeeApproval(i.coin, owner), payer: i.payer,
  }, prog());
}
