/**
 * Every PDA of the seven Onair programs plus the partner accounts Onair touches, with the exact seeds
 * from programs/<name>/src (seeds modules) and docs/build/INTERFACES.md "Cross-program contracts".
 * All functions resolve to the address only (bumps are read back from the accounts when needed).
 */
import { getAddressEncoder, getProgramDerivedAddress, getU64Encoder, type Address } from "@solana/kit";
import { ASSOCIATED_TOKEN_PROGRAM, BPF_LOADER_UPGRADEABLE, PROGRAM_IDS, TOKEN_PROGRAM, type ModeCode, type ProgramIds } from "./constants";

const ae = getAddressEncoder();
const u64 = getU64Encoder();
const te = new TextEncoder();
type Seed = string | Address | Uint8Array | { u64: bigint | number } | { u8: number };
const enc = (s: Seed): Uint8Array => {
  if (typeof s === "string") return isAddr(s) ? new Uint8Array(ae.encode(s as Address)) : te.encode(s);
  if (s instanceof Uint8Array) return s;
  if ("u64" in s) return new Uint8Array(u64.encode(BigInt(s.u64)));
  return new Uint8Array([s.u8]);
};
// Seed literals are short ASCII words; addresses are 32-44 base58 chars.
const isAddr = (s: string) => s.length >= 32 && /^[1-9A-HJ-NP-Za-km-z]+$/.test(s);
const lit = (s: string) => te.encode(s);

export async function pda(program: Address, seeds: Seed[]): Promise<Address> {
  const [a] = await getProgramDerivedAddress({ programAddress: program, seeds: seeds.map((s) => (typeof s === "string" && !isAddr(s) ? lit(s) : enc(s))) });
  return a;
}

let ids: ProgramIds = { ...PROGRAM_IDS };
/** Point the PDA helpers at other program addresses (tests, a redeploy). */
export function setProgramIds(over: Partial<ProgramIds>) { ids = { ...ids, ...over }; }
export function programIds(): ProgramIds { return ids; }

/** ProgramData account of an upgradeable program: the init gates read the upgrade authority from it. */
export const programData = async (program: Address): Promise<Address> => {
  const [a] = await getProgramDerivedAddress({ programAddress: BPF_LOADER_UPGRADEABLE, seeds: [new Uint8Array(ae.encode(program))] });
  return a;
};

const m = (mode: ModeCode) => ({ u8: mode });

/** onair_proof params::FLOOR_SHARDS. */
export const FLOOR_SHARDS = 16;
/** Which dispute-floor shard a subject writes (onair_proof floor_shard_index: first byte of the subject key mod 16). */
export const floorIndex = (subject: Address): number => ae.encode(subject)[0] % FLOOR_SHARDS;

// ------------------------------------------------------------------ onair_core
export const core = {
  config: () => pda(ids.core, ["config"]),
  creator: (authority: Address) => pda(ids.core, ["creator", authority]),
  excluded: (wallet: Address) => pda(ids.core, ["excluded", wallet]),
  /** One creator per feed key (RT-C-8): created by register_creator / set_feed_key, closed when the key is rotated away. */
  feedKeyClaim: (feedKey: Address) => pda(ids.core, ["feed_key", feedKey]),
  profile: (wallet: Address) => pda(ids.core, ["profile", wallet]),
  mintAuth: () => pda(ids.core, ["mint_auth"]),
  vaultAuth: () => pda(ids.core, ["vault_auth"]),
  ptsMint: () => pda(ids.core, ["pts_mint"]),
  passMint: () => pda(ids.core, ["pass_mint"]),
  bondVault: (mode: ModeCode) => pda(ids.core, ["bond_vault", m(mode)]),
  disputePool: (mode: ModeCode) => pda(ids.core, ["dispute_pool", m(mode)]),
};

/** [b"onair_caller"] under a program: signs core add/release_exposure (calls) and dispute_payout (proof). */
export const callerAuth = (program: Address) => pda(program, ["onair_caller"]);
/** [b"onair_grantee"] under a program: signs quorum_vaults draw / repay / book_gain. */
export const granteeAuth = (program: Address) => pda(program, ["onair_grantee"]);

// ------------------------------------------------------------------ onair_calls
export const calls = {
  config: () => pda(ids.calls, ["calls_config"]),
  treasury: (mode: ModeCode) => pda(ids.calls, ["treasury", m(mode)]),
  escrow: (mode: ModeCode) => pda(ids.calls, ["escrow", m(mode)]),
  wallet: (owner: Address, mode: ModeCode) => pda(ids.calls, ["wallet", owner, m(mode)]),
  stream: (authority: Address, id: bigint | number) => pda(ids.calls, ["stream", authority, { u64: id }]),
  call: (stream: Address, index: bigint | number) => pda(ids.calls, ["call", stream, { u64: index }]),
  position: (call: Address, owner: Address) => pda(ids.calls, ["position", call, owner]),
  ride: (stream: Address, id: bigint | number) => pda(ids.calls, ["ride", stream, { u64: id }]),
  rider: (ride: Address, owner: Address) => pda(ids.calls, ["rider", ride, owner]),
  session: (owner: Address, signer: Address) => pda(ids.calls, ["session", owner, signer]),
  callerAuth: () => callerAuth(ids.calls),
  granteeAuth: () => granteeAuth(ids.calls),
};

// ------------------------------------------------------------------ onair_proof
export const proof = {
  config: () => pda(ids.proof, ["proof_config"]),
  auth: () => pda(ids.proof, ["proof_auth"]),
  registry: () => pda(ids.proof, ["resolvers"]),
  stakeVault: () => pda(ids.proof, ["stake_vault"]),
  /** P1-01: the Real-mode resolver pool (wSOL stake) is a second registry / stake vault; resolvers have a PDA in each. */
  registryReal: () => pda(ids.proof, ["resolvers_real"]),
  stakeVaultReal: () => pda(ids.proof, ["stake_vault_real"]),
  resolverReal: (wallet: Address) => pda(ids.proof, ["resolver_real", wallet]),
  /** Registry / resolver / stake vault of `mode`'s pool (0 Play PTS, 1 Real wSOL). */
  registryOf: (mode: number) => (mode === 1 ? pda(ids.proof, ["resolvers_real"]) : pda(ids.proof, ["resolvers"])),
  resolverOf: (mode: number, wallet: Address) => (mode === 1 ? pda(ids.proof, ["resolver_real", wallet]) : pda(ids.proof, ["resolver", wallet])),
  stakeVaultOf: (mode: number) => (mode === 1 ? pda(ids.proof, ["stake_vault_real"]) : pda(ids.proof, ["stake_vault"])),
  /** P1-09: the dispute floor lives in FLOOR_SHARDS shards; a subject writes shard `subject[0] % 16`. */
  floor: (index: number) => pda(ids.proof, ["floor", { u8: index }]),
  floorFor: (subject: Address) => pda(ids.proof, ["floor", { u8: floorIndex(subject) }]),
  /** All 16 shards in index order (the trailing accounts of unstake_resolver). */
  floors: () => Promise.all(Array.from({ length: FLOOR_SHARDS }, (_, i) => pda(ids.proof, ["floor", { u8: i }]))),
  escrow: (mode: ModeCode) => pda(ids.proof, ["escrow", m(mode)]),
  /** `creator` is the subject owner's Creator PDA: stream.creator for a call, core.creator(link.creator) for a market or perp. */
  verdict: (creator: Address, subject: Address) => pda(ids.proof, ["verdict", creator, subject]),
  frames: (creator: Address, subject: Address) => pda(ids.proof, ["frames", creator, subject]),
  commit: (creator: Address, subject: Address, kind: number) => pda(ids.proof, ["commit", creator, subject, { u8: kind }]),
  resolver: (wallet: Address) => pda(ids.proof, ["resolver", wallet]),
  panel: (verdict: Address, kind: number) => pda(ids.proof, ["panel", verdict, { u8: kind }]),
  dispute: (verdict: Address) => pda(ids.proof, ["dispute", verdict]),
  /** One open dispute per wallet at a time (DisputerBusy): created by open_dispute, released by rule/lapse. */
  disputerLock: (disputer: Address) => pda(ids.proof, ["disputer", disputer]),
  /** DrawSnapshot: registry weights frozen when a panel slot is committed (closed by draw_panel or a lapse). */
  snapshot: (verdict: Address) => pda(ids.proof, ["snapshot", verdict]),
  callerAuth: () => callerAuth(ids.proof),
};

// ------------------------------------------------------------------ quorum_vaults
export const vaults = {
  registry: () => pda(ids.vaults, ["registry"]),
  vault: (kind: number, mode: ModeCode) => pda(ids.vaults, ["vault", { u8: kind }, m(mode)]),
  treasury: (vault: Address) => pda(ids.vaults, ["treasury", vault]),
  shares: (vault: Address) => pda(ids.vaults, ["shares", vault]),
  escrow: (vault: Address) => pda(ids.vaults, ["escrow", vault]),
  allowance: (vault: Address, grantee: Address) => pda(ids.vaults, ["allowance", vault, grantee]),
  proposal: (vault: Address, id: bigint | number) => pda(ids.vaults, ["proposal", vault, { u64: id }]),
  withdraw: (vault: Address, n: bigint | number) => pda(ids.vaults, ["withdraw", vault, { u64: n }]),
};

// ------------------------------------------------------------------ pm-AMM + onair_markets
export const pmAmm = {
  market: (marketId: bigint | number) => pda(ids.pmAmm, ["market", { u64: marketId }]),
  yesMint: (market: Address) => pda(ids.pmAmm, ["yes_mint", market]),
  noMint: (market: Address) => pda(ids.pmAmm, ["no_mint", market]),
  vault: (market: Address) => pda(ids.pmAmm, ["vault", market]),
  lp: (market: Address, owner: Address) => pda(ids.pmAmm, ["lp", market, owner]),
};
export const markets = {
  link: (pmMarket: Address) => pda(ids.markets, ["link", pmMarket]),
  authority: (pmMarket: Address) => pda(ids.markets, ["pm_auth", pmMarket]),
  fees: (link: Address) => pda(ids.markets, ["fees", link]),
  stage: (link: Address) => pda(ids.markets, ["stage", link]),
  lpYes: (link: Address) => pda(ids.markets, ["lp_yes", link]),
  lpNo: (link: Address) => pda(ids.markets, ["lp_no", link]),
  ret: (link: Address) => pda(ids.markets, ["ret", link]),
  granteeAuth: () => granteeAuth(ids.markets),
  /** Signs onair_core add/release exposure for market creators (wave 1g). */
  callerAuth: () => callerAuth(ids.markets),
};
export const tokenMetadata = (mint: Address) => pda(ids.tokenMetadata, ["metadata", ids.tokenMetadata, mint]);

// ------------------------------------------------------------------ onair_perps
export const perps = {
  market: (marketLink: Address) => pda(ids.perps, ["perp", marketLink]),
  escrow: (perpMarket: Address) => pda(ids.perps, ["escrow", perpMarket]),
  /** ZR5 (L1): the relist-lock marker `delist_market` leaves for a market (empty = a creator may list it). */
  delistMarker: (marketLink: Address) => pda(ids.perps, ["delisted", marketLink]),
  position: (perpMarket: Address, owner: Address, id: bigint | number) => pda(ids.perps, ["position", perpMarket, owner, { u64: id }]),
  granteeAuth: () => granteeAuth(ids.perps),
};

// ------------------------------------------------------------------ onair_coins + DBC
export const coins = {
  config: () => pda(ids.coins, ["coins_config"]),
  feeClaimer: () => pda(ids.coins, ["fee_claimer"]),
  screening: (baseMint: Address) => pda(ids.coins, ["screening", baseMint]),
  coin: (baseMint: Address) => pda(ids.coins, ["coin", baseMint]),
  holderFund: (coin: Address) => pda(ids.coins, ["holder_fund", coin]),
  holderBase: (coin: Address) => pda(ids.coins, ["holder_base", coin]),
  vote: (coin: Address, n: bigint | number) => pda(ids.coins, ["vote", coin, { u64: n }]),
  voteEscrow: (vote: Address) => pda(ids.coins, ["vote_escrow", vote]),
  lock: (vote: Address, voter: Address) => pda(ids.coins, ["lock", vote, voter]),
  /** A vetoer's staked tokens on one spend vote (NF-2). */
  vetoStake: (vote: Address, vetoer: Address) => pda(ids.coins, ["veto", vote, vetoer]),
  fund: (coin: Address, n: bigint | number) => pda(ids.coins, ["fund", coin, { u64: n }]),
  fundVault: (fund: Address) => pda(ids.coins, ["fund_vault", fund]),
  contribution: (fund: Address, backer: Address) => pda(ids.coins, ["contrib", fund, backer]),
  /** A wallet a passed spend vote has paid before (skips the payee bar and timelock next time). */
  payeeApproval: (coin: Address, owner: Address) => pda(ids.coins, ["payee", coin, owner]),
};
export const dbc = {
  eventAuthority: () => pda(ids.dbc, ["__event_authority"]),
  baseVault: (baseMint: Address, pool: Address) => pda(ids.dbc, ["token_vault", baseMint, pool]),
  quoteVault: (quoteMint: Address, pool: Address) => pda(ids.dbc, ["token_vault", quoteMint, pool]),
};

// ------------------------------------------------------------------ SPL
/** Associated token account (classic Token program unless `tokenProgram` is given, e.g. Token-2022 coins). */
export const ata = (owner: Address, mint: Address, tokenProgram: Address = TOKEN_PROGRAM) => pda(ASSOCIATED_TOKEN_PROGRAM, [owner, tokenProgram, mint]);
