/**
 * onair_coins creator actions. A Show Coin opens in two steps: the screening swarm attests the exact name,
 * symbol and uri for a fresh base mint (attest_screening, signed by the screening key), then the creator signs
 * register_coin with that mint keypair, which opens the Meteora DBC pool on Onair's config for the mode.
 */
import { getAddressEncoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/coins/instructions";
import { DBC_POOL_AUTHORITY, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, modeCode, type ModeCode, type ModeName } from "../constants";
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

/** A holder with >= 1% of the circulating supply cancels a passed spend vote inside its 48 h timelock (P3-01). */
export async function vetoVoteIx(i: { vetoer: TransactionSigner; coin: Address; vote: Address; vetoerToken: Address }): Promise<Instruction> {
  return ix.getVetoVoteInstruction({ coin: i.coin, vote: i.vote, vetoerToken: i.vetoerToken, vetoer: i.vetoer }, prog());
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
