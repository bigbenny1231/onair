/**
 * Local view seed (full stack only): after bootstrapLocalChain, puts one of each thing the app's list
 * pages show on chain, in Play mode, so VITE_DATA=solana renders real accounts instead of empty states:
 *   vaults   registry and the four Play quorum vaults (Sentinel, Oracle, Tempo, Herald) with PTS in them;
 *            Oracle's allowance goes to onair_markets, Tempo's to onair_perps
 *   market   a house pm-AMM market on the botball stream ("Blue leads the Botball match when this market closes", app id s8), seeded from the
 *            Oracle vault; the house posts a Play bond of 125% of that liquidity first (wave 1g)
 *   perp     BOTS-SWEEP on that market (house, keeper = the bootstrap keeper), one mark sample
 *   coin     Meteora DBC pool configs for both modes, onair_coins config, and the house's BOTS coin
 *            (screened by the keeper key, which is the screening key here)
 * Every extra key (PTS funders, vault signers, DBC configs, the coin mint) lives in memory only.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { AccountRole, address, generateKeyPairSigner, type Address, type Instruction, type KeyPairSigner, type TransactionSigner } from "@solana/kit";
import { IdlCodec, type Idl } from "../chain/idl-codec.ts";
import { ASSOCIATED_TOKEN_PROGRAM, base58Decode, NATIVE_MINT, OnairClient, SYSTEM_PROGRAM, TOKEN_PROGRAM, u64le } from "../chain/onair-client.ts";
import type { LocalChain } from "./bootstrap.ts";
import { DEFAULT_BLOCKING_MASK, latestCut, OnairIx } from "../chain/onair-ix.ts";
import { airdrop, claimDaily, PTS } from "./local.ts";

export const SEED_PROGRAMS = {
  pmAmm: address("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
  tokenMetadata: address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"),
  dbc: address("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN"),
} as const;

/** Vault kinds and their quorums (t of n), as the SDK's admin.VAULT_QUORUM. */
export const VAULTS = [
  { id: "sentinel", kind: 0, quorum: [3, 5] },
  { id: "oracle", kind: 1, quorum: [4, 7] },
  { id: "tempo", kind: 2, quorum: [3, 4] },
  { id: "herald", kind: 3, quorum: [2, 3] },
] as const;

export const SEED = {
  marketId: 8001n,
  marketSlug: "s8",
  /** The pm-AMM market's on-chain name (kept short: pm-AMM names the market's YES / NO tokens after it). */
  marketName: "Blue leads at end",
  /** The question the app shows (operator meta, POST /v1/admin/meta): it says what the market's rule decides. seedQuestion() adds the closing day. */
  question: "Blue leads the Botball match when this market closes",
  /**
   * The rule the house runner decides the market's verdict by (services/house-runner/src/market-resolver.ts, HOUSE_MARKET_RULES): stored with
   * the market's meta so anyone can audit it. The id and text must stay identical to the runner's MARKET_RULES entry.
   */
  rule: {
    id: "botball.blue-leads-at-end.v1",
    text: "YES if Blue's score is higher than Red's in the Botball match state at the house runner's first signed Botball checkpoint at or after the market's end time; NO if lower; VOID on a tie.",
  },
  segment: 8,
  liquidity: 1_000n * PTS,
  /**
   * 5,000 PTS: exposure may reach 80% of it (4,000). The market's 1,000 PTS of liquidity takes a quarter of that, the Sentinel seeds of house calls and the
   * players' stakes (per wallet 5%, per call 25% of the cap, a 10% reserve for the next seed) fit in the rest.
   */
  houseBond: 5_000n * PTS,
  deposits: { sentinel: 750n * PTS, oracle: 2_000n * PTS, tempo: 1_500n * PTS, herald: 750n * PTS } as Record<string, bigint>,
  perpSym: "BOTS-SWEEP",
  coin: { name: "Onair Studio 02", symbol: "BOTS", uri: "" },
} as const;

/** A seeded market's question with the day it closes (UTC), e.g. "Blue leads the Botball match when this market closes (Dec 9)". */
export function seedQuestion(endTs: number, question: string = SEED.question): string {
  const day = new Date(endTs * 1000).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return `${question} (${day})`;
}

/**
 * The house markets' rules for the Engine Room and Higher or Lower (Botball's is SEED.rule). Id and text stay identical to the house runner's
 * MARKET_RULES entries (services/house-runner/src/market-resolver.ts), which decide the verdicts.
 */
export const HOUSE_RULES = {
  botball: SEED.rule,
  "engine-room": {
    id: "engine-room.white-better-at-end.v1",
    text: "YES if, at the house runner's first signed Engine Room checkpoint at or after the market's end time, the chess game in progress (or the one that just ended) was won by White or the judge engine's evaluation favours White; NO if it favours Black or Black won; VOID on a draw or a level evaluation.",
  },
  hilo: {
    id: "hilo.last-question-yes-at-end.v1",
    text: "YES if the last Higher or Lower question the house played to a verdict before its first signed checkpoint at or after the market's end time resolved YES; NO if it resolved NO; VOID if it played none since it last started fresh.",
  },
} as const;

export interface SeededViews {
  vaults: Record<string, string>;
  market: { id: string; slug: string; link: string; pmMarket: string; pmVault: string; yesMint: string; noMint: string; endTs: number };
  perp: { sym: string; address: string };
  coin: { sym: string; mint: string; coin: string; pool: string; dbcConfig: [string, string] };
}

const bytes = (a: string) => base58Decode(a);
const cmp = (a: Uint8Array, b: Uint8Array) => { for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! - b[i]!; return 0; };
const sym16 = (s: string) => { const b = new Uint8Array(16); b.set(new TextEncoder().encode(s).slice(0, 16)); return [...b]; };
const sha256 = (b: Uint8Array | string) => new Uint8Array(createHash("sha256").update(b).digest());

/** SPL Token transfer (instruction 3). */
export function transferIx(source: string, dest: string, owner: TransactionSigner, amount: bigint): Instruction {
  return { programAddress: TOKEN_PROGRAM, accounts: [{ address: address(source), role: AccountRole.WRITABLE }, { address: address(dest), role: AccountRole.WRITABLE }, { address: owner.address, role: AccountRole.READONLY_SIGNER, signer: owner }], data: Uint8Array.from([3, ...u64le(amount)]) } as Instruction;
}

/** Associated token account, created if missing (CreateIdempotent). */
export async function ensureAtaIx(client: OnairClient, payer: TransactionSigner, owner: string, mint: string): Promise<{ ix: Instruction; ata: Address }> {
  const ata = await client.ata(owner, mint);
  const ix = {
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    accounts: [
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer }, { address: ata, role: AccountRole.WRITABLE }, { address: address(owner), role: AccountRole.READONLY },
      { address: address(mint), role: AccountRole.READONLY }, { address: SYSTEM_PROGRAM, role: AccountRole.READONLY }, { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
    ],
    data: Uint8Array.from([1]),
  } as Instruction;
  return { ix, ata };
}

/** Meteora DBC create_config from scripts/chain/dbc-config.json (the Show Coin curve) for one mode. */
export function dbcConfigParams(file: { pool: Record<string, unknown>; modes: Record<string, { migration_quote_threshold: number | string; sqrt_start_price: string; curve: { sqrt_price: string; liquidity: string }[] }> }, mode: "play" | "real") {
  const p = file.pool as Record<string, number> & { migration_fee: { fee_percentage: number; creator_fee_percentage: number } };
  const m = file.modes[mode]!;
  const vesting = { vesting_percentage: 0, bps_per_period: 0, number_of_periods: 0, cliff_duration_from_migration_time: 0, frequency: 0 };
  return {
    pool_fees: { base_fee: { cliff_fee_numerator: BigInt(p.base_fee_bps!) * 100_000n, first_factor: 0, second_factor: 0n, third_factor: 0n, base_fee_mode: p.base_fee_mode }, dynamic_fee: null },
    collect_fee_mode: p.collect_fee_mode, migration_option: p.migration_option, activation_type: p.activation_type, token_type: p.token_type, token_decimal: p.token_decimal,
    partner_liquidity_percentage: p.partner_liquidity_percentage, partner_permanent_locked_liquidity_percentage: p.partner_permanent_locked_liquidity_percentage,
    creator_liquidity_percentage: p.creator_liquidity_percentage, creator_permanent_locked_liquidity_percentage: p.creator_permanent_locked_liquidity_percentage,
    migration_quote_threshold: BigInt(m.migration_quote_threshold), sqrt_start_price: BigInt(m.sqrt_start_price),
    locked_vesting: { amount_per_period: 0n, cliff_duration_from_migration_time: 0n, frequency: 0n, number_of_period: 0n, cliff_unlock_amount: 0n },
    migration_fee_option: p.migration_fee_option, token_supply: null, creator_trading_fee_percentage: p.creator_trading_fee_percentage, token_update_authority: p.token_update_authority,
    migration_fee: p.migration_fee, migrated_pool_fee: { collect_fee_mode: 0, dynamic_fee: 0, pool_fee_bps: 0 }, pool_creation_fee: 0n,
    partner_liquidity_vesting_info: vesting, creator_liquidity_vesting_info: vesting, migrated_pool_base_fee_mode: 0,
    migrated_pool_market_cap_fee_scheduler_params: { number_of_period: 0, sqrt_price_step_bps: 0, scheduler_expiration_duration: 0, reduction_factor: 0n },
    enable_first_swap_with_min_fee: false, compounding_fee_bps: 0, padding: [0, 0],
    curve: m.curve.map((c) => ({ sqrt_price: BigInt(c.sqrt_price), liquidity: BigInt(c.liquidity) })),
  };
}

/** Meteora DBC create_config for one mode (Play quoted in PTS, Real in wrapped SOL); `config` signs its own creation. */
export async function createDbcConfig(client: OnairClient, o: {
  dbc: IdlCodec; config: KeyPairSigner; quote: string; admin: TransactionSigner; feeClaimer: string; eventAuthority: string;
  curveFile: Parameters<typeof dbcConfigParams>[0]; mode: "play" | "real"; computeUnits?: number;
}): Promise<void> {
  const { dbc, config, quote, admin, feeClaimer, eventAuthority, curveFile, mode } = o;
  const def = dbc.instruction("create_config");
  const given: Record<string, { address: Address; signer?: TransactionSigner }> = {
    config: { address: config.address, signer: config }, fee_claimer: { address: address(feeClaimer) }, leftover_receiver: { address: admin.address }, quote_mint: { address: address(quote) },
    payer: { address: admin.address, signer: admin }, system_program: { address: SYSTEM_PROGRAM }, event_authority: { address: address(eventAuthority) }, program: { address: SEED_PROGRAMS.dbc },
  };
  const accounts = def.accounts.map((a) => {
    const g = given[a.name];
    if (!g) throw new Error(`dbc.create_config: no account for ${a.name}`);
    const acc = a as { signer?: boolean; writable?: boolean };
    const role = acc.signer ? (acc.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : acc.writable ? AccountRole.WRITABLE : AccountRole.READONLY;
    return g.signer ? { address: g.address, role, signer: g.signer } : { address: g.address, role };
  });
  await client.send([{ programAddress: SEED_PROGRAMS.dbc, accounts, data: dbc.encodeInstruction("create_config", { config_parameters: dbcConfigParams(curveFile, mode) }) } as Instruction], { payer: admin, computeUnits: o.computeUnits ?? 600_000 });
}

export async function seedViews(client: OnairClient, chain: LocalChain, o: { repoRoot: string; log?: (s: string) => void }): Promise<SeededViews> {
  const log = o.log ?? (() => {});
  const p = client.pdas;
  const { admin, house, keeper } = chain;
  const ptsMint = await p.core.ptsMint();
  const cu = { computeUnits: 600_000 };

  // ---- PTS: claim_daily is 1,000 a wallet a day, so throwaway funders claim and pass theirs on.
  // The house wallet is on the excluded list (it may not claim), so five funders pass theirs to it (its 5,000 PTS bond).
  const funders = await Promise.all(Array.from({ length: 9 }, () => generateKeyPairSigner()));
  for (const f of funders) await airdrop(client, f.address, 1_000_000_000n);
  const adminPts = await claimDaily(client, admin);
  const houseAta = await ensureAtaIx(client, admin, house.address, ptsMint);
  await client.send([houseAta.ix]);
  const housePts = houseAta.ata;
  for (const [i, f] of funders.entries()) {
    const from = await claimDaily(client, f);
    await client.send([transferIx(from, i < 5 ? housePts : adminPts, f, 1_000n * PTS)]);
  }
  log("funded admin and house with PTS");

  // ---- quorum vaults (Play): registry, four vaults, deposits, Oracle and Tempo allowances.
  await client.send([await client.ix("quorum_vaults", "init_registry", {}, { admin })]);
  const vaults: Record<string, string> = {};
  for (const v of VAULTS) {
    const vault = await p.vaults.vault(v.kind, 0);
    vaults[v.id] = vault;
    const signers = await Promise.all(Array.from({ length: v.quorum[1] }, () => generateKeyPairSigner()));
    await client.send([await client.ix("quorum_vaults", "initialize_vault", {
      vault_kind: v.kind, mode: 0, signers: signers.map((s) => s.address), policy: { withdraw_delay: 3600n, deposit_cap: 0n, max_mark_step_bps: 200, proposal_ttl: 3600n },
    }, { admin, vault, mint: ptsMint, token_program: TOKEN_PROGRAM })]);
    const shareMint = await client.pda("quorum_vaults", ["shares", bytes(vault)]);
    const share = await ensureAtaIx(client, admin, admin.address, shareMint);
    await client.send([share.ix, await client.ix("quorum_vaults", "deposit", { amount: SEED.deposits[v.id]! }, {
      vault, owner: admin, mint: ptsMint, source: adminPts, treasury: await client.pda("quorum_vaults", ["treasury", bytes(vault)]), share_mint: shareMint, share_account: share.ata, token_program: TOKEN_PROGRAM,
    })]);
    const grantee = v.id === "oracle" ? client.ids.onair_markets : v.id === "tempo" ? client.ids.onair_perps : null;
    if (grantee) await airdrop(client, signers[0]!.address, 1_000_000_000n); // the proposer pays the proposal and allowance rent
    if (grantee) await setAllowance(client, admin, vault, signers, v.quorum[0], grantee, SEED.deposits[v.id]!);
  }
  log("vaults ready");

  // ---- house bond, then the house market on the botball stream, seeded from the Oracle vault.
  await client.send([await client.ix("onair_core", "post_bond", { mode: 0, amount: SEED.houseBond }, { authority: house, from: housePts, bond_vault: await p.core.bondVault(0) })]);
  const now = await client.now();
  const endTs = now + 5 * 86_400;
  const pmMarket = await client.pda(SEED_PROGRAMS.pmAmm, ["market", u64le(SEED.marketId)]);
  const yesMint = await client.pda(SEED_PROGRAMS.pmAmm, ["yes_mint", bytes(pmMarket)]);
  const noMint = await client.pda(SEED_PROGRAMS.pmAmm, ["no_mint", bytes(pmMarket)]);
  const meta = (mint: string) => client.pda(SEED_PROGRAMS.tokenMetadata, ["metadata", bytes(SEED_PROGRAMS.tokenMetadata), bytes(mint)]);
  const pmVault = await client.pda(SEED_PROGRAMS.pmAmm, ["vault", bytes(pmMarket)]);
  const link = await client.pda("onair_markets", ["link", bytes(pmMarket)]);
  const oracle = vaults.oracle!;
  // Audit fix: create_market must be followed, as the NEXT top-level instruction of the same transaction, by the Oracle
  // deposit_liquidity for the same link (FundingMissing otherwise), signed by the admin as well as the creator.
  const fundedMarket = [
    await client.ix("onair_markets", "create_market", {
      market_id: SEED.marketId, end_ts: BigInt(endTs), name: SEED.marketName, initial_price_bps: 5000, kind: 0, mode: 0, stream: chain.houseStreams.botball, segment: SEED.segment,
    }, { creator: house, pm_market: pmMarket, collateral_mint: ptsMint, yes_mint: yesMint, no_mint: noMint, pm_vault: pmVault, yes_metadata: await meta(yesMint), no_metadata: await meta(noMint), token_metadata_program: SEED_PROGRAMS.tokenMetadata }),
    await client.ix("onair_markets", "deposit_liquidity", { amount: SEED.liquidity }, {
      admin, link, authority: await client.pda("onair_markets", ["pm_auth", bytes(pmMarket)]), pm_market: pmMarket, collateral_mint: ptsMint, pm_vault: pmVault,
      core_creator: chain.houseCreator, // not derivable yet: it is seeded by link.creator, and the link does not exist before this transaction
      stage: await client.pda("onair_markets", ["stage", bytes(link)]), oracle_vault: oracle, oracle_treasury: await client.pda("quorum_vaults", ["treasury", bytes(oracle)]),
    }),
  ];
  // The pair is over 1232 bytes as it stands (about 30 distinct accounts): compress it with a lookup table.
  await client.send(fundedMarket, { payer: admin, computeUnits: 1_000_000, lookupTables: await client.ensureLookupTable(admin, OnairClient.lookupAddressesFor(fundedMarket)) });
  log(`market ${link} with ${SEED.liquidity / PTS} PTS of liquidity`);

  // ---- the BOTS-SWEEP perp on that market (wave 1h: cut at the latest the program allows), first mark sample.
  await client.send([await client.ix("onair_perps", "create_market", {
    args: { sym: sym16(SEED.perpSym), kind: 0, mode: 0, cut_ts: BigInt(latestCut(await client.now(), endTs)), keeper: keeper.address, is_house: true, borrow_bps_hour: 2 },
  }, { admin, market_link: link, mint: ptsMint, tempo_vault: vaults.tempo!, pm_market: pmMarket,
    // RT-B-3: the perp's cap is sized from the Oracle's own LP position (owner = the market authority)
    oracle_lp: await client.pda(SEED_PROGRAMS.pmAmm, ["lp", bytes(pmMarket), bytes(await client.pda("onair_markets", ["pm_auth", bytes(pmMarket)]))]) })]);
  const perp = await client.pda("onair_perps", ["perp", bytes(link)]);
  await client.send([await client.ix("onair_perps", "poke_mark", {}, { perp_market: perp, pm_market: pmMarket })], { payer: keeper });
  log(`perp ${SEED.perpSym} ${perp}`);

  // ---- coins: DBC configs (Play quoted in PTS, Real in wrapped SOL), onair_coins config, the house coin.
  const dbcIdl = JSON.parse(readFileSync(`${o.repoRoot}/idls/dbc.json`, "utf8")) as Idl;
  const dbc = new IdlCodec({ ...dbcIdl, address: SEED_PROGRAMS.dbc });
  const curveFile = JSON.parse(readFileSync(`${o.repoRoot}/scripts/chain/dbc-config.json`, "utf8"));
  const feeClaimer = await client.pda("onair_coins", ["fee_claimer"]);
  const eventAuthority = await client.pda(SEED_PROGRAMS.dbc, ["__event_authority"]);
  const dbcConfigs: KeyPairSigner[] = [];
  for (const [mode, quote] of [["play", ptsMint], ["real", NATIVE_MINT]] as const) {
    const config = await generateKeyPairSigner();
    dbcConfigs.push(config);
    await createDbcConfig(client, { dbc, config, quote, admin, feeClaimer, eventAuthority, curveFile, mode, computeUnits: cu.computeUnits });
  }
  await client.send([OnairIx.withRemaining(await client.ix("onair_coins", "init_config", {
    params: {
      screening_key: keeper.address, keeper: keeper.address, dbc_config: dbcConfigs.map((c) => c.address), quote_mint: [ptsMint, NATIVE_MINT],
      ladder: [1_000_000_000n, 10_000_000_000n, 50_000_000_000n, 150_000_000_000n, 500_000_000_000n], voter_level: 2, proposer_level: 4,
      min_vote_quorum: 20_000n * 1_000_000n, min_vote_secs: 60n, max_vote_secs: 7n * 86_400n, max_screening_ttl: 86_400n, blocking_risk_mask: DEFAULT_BLOCKING_MASK,
    },
  }, { admin }), dbcConfigs.map((c) => c.address))]);
  const baseMint = await generateKeyPairSigner();
  const { name, symbol, uri } = SEED.coin;
  const metaHash = sha256(Buffer.concat([Buffer.from(name), Buffer.from([0]), Buffer.from(symbol), Buffer.from([0]), Buffer.from(uri)]));
  const contentHash = sha256("local seed: house coin content");
  await client.send([await client.ix("onair_coins", "attest_screening", {
    base_mint: baseMint.address, creator: house.address, approved: true, risk_flags: 0, meta_hash: [...metaHash], rationale_hash: [...sha256("local seed: house coin")], ttl_secs: 3600n, content_hash: [...contentHash],
  }, { screener: keeper })]);
  const playConfig = dbcConfigs[0]!.address;
  const [hi, lo] = cmp(bytes(baseMint.address), bytes(ptsMint)) > 0 ? [baseMint.address, ptsMint] : [ptsMint, baseMint.address];
  const pool = await client.pda(SEED_PROGRAMS.dbc, ["pool", bytes(playConfig), bytes(hi), bytes(lo)]);
  await client.send([await client.ix("onair_coins", "register_coin", { mode: 0, name, symbol, uri, content_hash: [...contentHash] }, {
    creator: house, base_mint: baseMint, quote_mint: ptsMint, dbc_config: playConfig, pool,
    base_vault: await client.pda(SEED_PROGRAMS.dbc, ["token_vault", bytes(baseMint.address), bytes(pool)]),
    quote_vault: await client.pda(SEED_PROGRAMS.dbc, ["token_vault", bytes(ptsMint), bytes(pool)]), quote_token_program: TOKEN_PROGRAM,
  })], cu);
  const coin = await client.pda("onair_coins", ["coin", bytes(baseMint.address)]);
  log(`coin ${symbol} ${baseMint.address}`);

  return {
    vaults,
    market: { id: String(SEED.marketId), slug: SEED.marketSlug, link, pmMarket, pmVault, yesMint, noMint, endTs },
    perp: { sym: SEED.perpSym, address: perp },
    coin: { sym: symbol, mint: baseMint.address, coin, pool, dbcConfig: [dbcConfigs[0]!.address, dbcConfigs[1]!.address] },
  };
}

/** SET_ALLOWANCE through the quorum: signer 0 proposes, signers 1..t-1 approve, signer 0 executes (the admin pays). */
export async function setAllowance(client: OnairClient, payer: TransactionSigner, vault: string, signers: KeyPairSigner[], threshold: number, grantee: string, cap: bigint): Promise<void> {
  const v = await client.account<{ next_proposal: bigint }>("quorum_vaults", vault, "Vault");
  if (!v) throw new Error(`vault ${vault} missing`);
  const proposal = await client.pda("quorum_vaults", ["proposal", bytes(vault), u64le(v.next_proposal)]);
  const rationale = new Uint8Array(32);
  rationale.set(new TextEncoder().encode("allowance for grantee"));
  await client.send([await client.ix("quorum_vaults", "propose", { action_kind: 3, amount: cap, target: grantee, param: cap, adjust: 0n, rationale_hash: [...rationale] }, { vault, proposer: signers[0]!, proposal })], { payer });
  for (const s of signers.slice(1, threshold)) await client.send([await client.ix("quorum_vaults", "approve", {}, { vault, signer: s, proposal })], { payer });
  await client.send([await client.ix("quorum_vaults", "set_allowance", {}, { vault, signer: signers[0]!, proposal, grantee_program: grantee })], { payer });
}
