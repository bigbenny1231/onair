/**
 * Trading actions on the other programs: capped turbo perps (onair_perps open / close, Tempo vault as the
 * counterparty), segment market trades (pm-AMM swap; markets are created by onair_markets, users trade on
 * the pm-AMM pool directly) and Show Coin buy / sell (Meteora DBC swap on the pool onair_coins registered).
 */
import { type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as perpsIx from "../generated/perps/instructions";
import * as pmIx from "../generated/pmAmm/instructions";
import * as marketsIx from "../generated/markets/instructions";
import { SwapDirection } from "../generated/pmAmm/types";
import * as dbcIx from "../generated/dbc/instructions";
import { DBC_POOL_AUTHORITY, MARKET_STATUS, PERP_SIDE, PM_AMM_DAO, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VOID_REFUND_SECS, VAULT_KIND, type ModeCode } from "../constants";
import * as pda from "../pda";
import { ensureAtaIx, wrapSolIxs } from "../mode";
import type { Reader } from "../accounts";

// ------------------------------------------------------------------ perps

async function tempoAccounts(mode: ModeCode) {
  const ids = pda.programIds();
  const tempoVault = await pda.vaults.vault(VAULT_KIND.TEMPO, mode);
  return {
    tempoVault, allowance: await pda.vaults.allowance(tempoVault, ids.perps), tempoTreasury: await pda.vaults.treasury(tempoVault),
    granteeAuth: await pda.perps.granteeAuth(), quorumVaultsProgram: ids.vaults,
  };
}

export interface OpenPerpInput {
  owner: TransactionSigner; perpMarket: Address; side: "LONG" | "SHORT"; collateral: bigint; leverage: number;
  /** Worst acceptable mark (YES ppm): LONG opens only at or below it, SHORT at or above. Defaults to no limit. */
  limitMark?: bigint;
  /** Real mode: wrap this many lamports into wSOL first (collateral + open fee). */
  wrapLamports?: bigint;
}

/**
 * Opens a position; gives the instructions and the new position address (id = next_position_id now).
 * The program refuses a mark older than 5 s (StaleMark): put `pokeMarkIx` for the same perp immediately before these
 * instructions in the same transaction (the app's sdkPort does).
 */
export async function openPerpIxs(read: Reader, i: OpenPerpInput): Promise<{ ixs: Instruction[]; position: Address }> {
  const m = await read.perpMarket(i.perpMarket);
  if (!m) throw new Error("perp market not found");
  const position = await pda.perps.position(i.perpMarket, i.owner.address, m.nextPositionId);
  const { ix: ata, ata: ownerToken } = await ensureAtaIx(i.owner, i.owner.address, m.mint);
  const pre = m.mode === 1 && i.wrapLamports ? await wrapSolIxs(i.owner, i.wrapLamports) : [ata];
  const side = i.side === "LONG" ? PERP_SIDE.LONG : PERP_SIDE.SHORT;
  const ixx = perpsIx.getOpenInstruction({
    owner: i.owner, coreConfig: await pda.core.config(), excluded: await pda.core.excluded(i.owner.address), perpMarket: i.perpMarket, position,
    ownerToken, escrow: m.escrow, ...(await tempoAccounts(m.mode as ModeCode)), tokenProgram: TOKEN_PROGRAM, pmMarket: m.pmMarket,
    side, collateral: i.collateral, leverage: i.leverage, limitMark: i.limitMark ?? (side === PERP_SIDE.LONG ? 1_000_000n : 0n),
  }, { programAddress: pda.programIds().perps });
  return { ixs: [...pre, ixx], position };
}

/**
 * Owner closes at the current 15 s average mark (gain capped, loss floored at the collateral). The last poke must be
 * at most 5 s old (StaleMark): send `pokeMarkIx` right before it in the same transaction. P2-03: pass `minPayout` (the
 * dry-run payout less the slippage you accept) and the program reverts with Slippage when the payout at send time is lower.
 */
export async function closePerpIx(read: Reader, i: { owner: TransactionSigner; position: Address; minPayout?: bigint }): Promise<Instruction[]> {
  const p = await read.perpPosition(i.position);
  if (!p) throw new Error("position not found");
  const m = await read.perpMarket(p.market);
  if (!m) throw new Error("perp market not found");
  // The program pays to the owner's token account and requires it to exist; the app closes the wSOL account after a
  // sale, so create it (idempotent, permissionless, the signer pays the rent) in front of the close.
  const { ix: ensureOwnerToken, ata: ownerToken } = await ensureAtaIx(i.owner, p.owner, m.mint);
  const accounts = {
    signer: i.owner, perpMarket: p.market, position: i.position, owner: p.owner, ownerToken, escrow: m.escrow,
    ...(await tempoAccounts(m.mode as ModeCode)), tokenProgram: TOKEN_PROGRAM,
  };
  const close = i.minPayout === undefined
    ? perpsIx.getCloseInstruction(accounts, { programAddress: pda.programIds().perps })
    : perpsIx.getCloseWithLimitInstruction({ ...accounts, minPayout: i.minPayout }, { programAddress: pda.programIds().perps });
  return [ensureOwnerToken, close];
}

/** Permissionless mark update (keeper crank; also useful right before a close). */
export async function pokeMarkIx(read: Reader, perpMarket: Address): Promise<Instruction> {
  const m = await read.perpMarket(perpMarket);
  if (!m) throw new Error("perp market not found");
  return perpsIx.getPokeMarkInstruction({ perpMarket, pmMarket: m.pmMarket }, { programAddress: pda.programIds().perps });
}

// ------------------------------------------------------------------ markets (pm-AMM)

export interface MarketTradeInput {
  trader: TransactionSigner;
  /** onair_markets MarketLink address. */
  link: Address;
  side: "YES" | "NO";
  /** buy: collateral in (base units); sell: outcome shares in (base units). */
  amount: bigint;
  minOut?: bigint;
  wrapLamports?: bigint;
}

async function marketAccounts(read: Reader, trader: TransactionSigner, link: Address) {
  const l = await read.marketLink(link);
  if (!l) throw new Error("market link not found");
  const pm = await read.pmMarket(l.pmMarket);
  if (!pm) throw new Error("pm-AMM market not found");
  const coll = await ensureAtaIx(trader, trader.address, pm.collateralMint);
  const yes = await ensureAtaIx(trader, trader.address, pm.yesMint);
  const no = await ensureAtaIx(trader, trader.address, pm.noMint);
  const dao = await ensureAtaIx(trader, PM_AMM_DAO, pm.collateralMint);
  return { l, pm, pre: [coll.ix, yes.ix, no.ix, dao.ix], userCollateral: coll.ata, userYes: yes.ata, userNo: no.ata, daoUsdc: dao.ata };
}

function swapIx(a: Awaited<ReturnType<typeof marketAccounts>>, trader: TransactionSigner, market: Address, direction: SwapDirection, amountIn: bigint, minOutput: bigint) {
  return pmIx.getSwapInstruction({
    signer: trader, market, collateralMint: a.pm.collateralMint, yesMint: a.pm.yesMint, noMint: a.pm.noMint, vault: a.pm.vault,
    userCollateral: a.userCollateral, userYes: a.userYes, userNo: a.userNo, daoUsdc: a.daoUsdc, creatorUsdc: a.l.feeAccount,
    direction, amountIn, minOutput,
  }, { programAddress: pda.programIds().pmAmm });
}

/** Buy outcome shares with collateral (PTS or wSOL). */
export async function marketBuyIxs(read: Reader, i: MarketTradeInput): Promise<Instruction[]> {
  const a = await marketAccounts(read, i.trader, i.link);
  const wrap = a.l.mode === 1 && i.wrapLamports ? await wrapSolIxs(i.trader, i.wrapLamports) : [];
  return [...a.pre, ...wrap, swapIx(a, i.trader, a.l.pmMarket, i.side === "YES" ? SwapDirection.UsdcToYes : SwapDirection.UsdcToNo, i.amount, i.minOut ?? 0n)];
}

/** Sell outcome shares back to the pool for collateral before the market resolves. */
export async function marketSellIxs(read: Reader, i: MarketTradeInput): Promise<Instruction[]> {
  const a = await marketAccounts(read, i.trader, i.link);
  return [...a.pre, swapIx(a, i.trader, a.l.pmMarket, i.side === "YES" ? SwapDirection.YesToUsdc : SwapDirection.NoToUsdc, i.amount, i.minOut ?? 0n)];
}

/** Whether a market is void and taking refunds, and until when its liquidity stays out (unix seconds). */
export function voidRefundState(l: { status: number; endTs: bigint; voidAt: bigint }): { void: boolean; refundEndsAt: number } {
  const from = l.endTs > l.voidAt ? l.endTs : l.voidAt;
  return { void: l.status === MARKET_STATUS.VOID, refundEndsAt: Number(from) + VOID_REFUND_SECS };
}

/**
 * Wave 1g: refund YES and NO of a void market at 0.5 collateral each (onair_markets refund_void). Defaults to every
 * YES and NO the holder has; `yes` / `no` take less (a refund the market escrow cannot cover yet fails with
 * RefundNotReady and moves nothing, so a smaller amount or a later try goes through). Gives the instructions and the
 * amounts it hands in; the payout is (yes + no) / 2 in collateral base units, paid to the holder's collateral ATA
 * (wSOL in Real mode).
 */
export async function refundVoidIxs(read: Reader, i: { holder: TransactionSigner; link: Address; yes?: bigint; no?: bigint }): Promise<{ ixs: Instruction[]; yes: bigint; no: bigint; payout: bigint }> {
  const l = await read.marketLink(i.link);
  if (!l) throw new Error("market link not found");
  const pm = await read.pmMarket(l.pmMarket);
  if (!pm) throw new Error("pm-AMM market not found");
  const holderYes = await pda.ata(i.holder.address, pm.yesMint);
  const holderNo = await pda.ata(i.holder.address, pm.noMint);
  const yes = i.yes ?? (await read.tokenAmount(holderYes));
  const no = i.no ?? (await read.tokenAmount(holderNo));
  const coll = await ensureAtaIx(i.holder, i.holder.address, pm.collateralMint);
  const ix = marketsIx.getRefundVoidInstruction({
    holder: i.holder, link: i.link, authority: l.authority, pmMarket: l.pmMarket, collateralMint: pm.collateralMint, yesMint: pm.yesMint, noMint: pm.noMint, pmVault: pm.vault,
    stage: l.stage, lpYes: await pda.markets.lpYes(i.link), lpNo: await pda.markets.lpNo(i.link), lpPosition: await pda.pmAmm.lp(l.pmMarket, l.authority),
    holderYes: yes > 0n ? holderYes : undefined, holderNo: no > 0n ? holderNo : undefined, holderCollateral: coll.ata, pmAmmProgram: pda.programIds().pmAmm, tokenProgram: TOKEN_PROGRAM,
    yes, no,
  }, { programAddress: pda.programIds().markets });
  return { ixs: [coll.ix, ix], yes, no, payout: (yes + no) / 2n };
}

// ------------------------------------------------------------------ Show Coins (DBC)

export interface CoinTradeInput {
  trader: TransactionSigner;
  /** Show Coin base mint (onair_coins Coin PDA is derived from it). */
  baseMint: Address;
  amountIn: bigint;
  minOut?: bigint;
  wrapLamports?: bigint;
  /** Token program of the base mint (onair_coins pools use Token-2022 base mints). */
  baseTokenProgram?: Address;
}

async function coinAccounts(read: Reader, trader: TransactionSigner, baseMint: Address, baseTokenProgram?: Address) {
  const coin = await read.coin(await pda.coins.coin(baseMint));
  if (!coin) throw new Error("coin not registered");
  const baseProg = baseTokenProgram ?? (await read.ownerOf(baseMint)) ?? TOKEN_2022_PROGRAM;
  const base = await ensureAtaIx(trader, trader.address, baseMint, baseProg);
  const quote = await ensureAtaIx(trader, trader.address, coin.quoteMint);
  return {
    coin, baseProg, pre: [base.ix, quote.ix], baseAta: base.ata, quoteAta: quote.ata,
    baseVault: await pda.dbc.baseVault(baseMint, coin.pool), quoteVault: await pda.dbc.quoteVault(coin.quoteMint, coin.pool),
  };
}

function dbcSwap(a: Awaited<ReturnType<typeof coinAccounts>>, trader: TransactionSigner, input: Address, output: Address, amountIn: bigint, minOut: bigint, eventAuthority: Address) {
  return dbcIx.getSwapInstruction({
    poolAuthority: DBC_POOL_AUTHORITY, config: a.coin.dbcConfig, pool: a.coin.pool, inputTokenAccount: input, outputTokenAccount: output,
    baseVault: a.baseVault, quoteVault: a.quoteVault, baseMint: a.coin.baseMint, quoteMint: a.coin.quoteMint, payer: trader,
    tokenBaseProgram: a.baseProg, tokenQuoteProgram: TOKEN_PROGRAM, eventAuthority, program: pda.programIds().dbc,
    amountIn, minimumAmountOut: minOut,
  }, { programAddress: pda.programIds().dbc });
}

export async function coinBuyIxs(read: Reader, i: CoinTradeInput): Promise<Instruction[]> {
  const a = await coinAccounts(read, i.trader, i.baseMint, i.baseTokenProgram);
  const wrap = a.coin.mode === 1 && i.wrapLamports ? await wrapSolIxs(i.trader, i.wrapLamports) : [];
  return [...a.pre, ...wrap, dbcSwap(a, i.trader, a.quoteAta, a.baseAta, i.amountIn, i.minOut ?? 0n, await pda.dbc.eventAuthority())];
}

export async function coinSellIxs(read: Reader, i: CoinTradeInput): Promise<Instruction[]> {
  const a = await coinAccounts(read, i.trader, i.baseMint, i.baseTokenProgram);
  return [...a.pre, dbcSwap(a, i.trader, a.baseAta, a.quoteAta, i.amountIn, i.minOut ?? 0n, await pda.dbc.eventAuthority())];
}
