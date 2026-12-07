/**
 * Devnet bootstrap: initializes the protocol accounts after the seven Onair programs are deployed.
 *
 * It runs the same init sequence as the local bootstrap (src/dev/bootstrap.ts) and the protocol part of the
 * local seed (src/dev/seed.ts: quorum registry and the four Play vaults with the Oracle and Tempo allowances,
 * the Meteora DBC configs and onair_coins init_config), and skips what is demo data (PTS deposits into the
 * vaults, the house market, perp and coin, the demo creator unless --demo-creator).
 *
 *   - Refuses unless the RPC is devnet (genesis hash). `--allow-local-test` lifts that, only for a 127.0.0.1 RPC.
 *   - The deployer keypair (the programs' upgrade authority) is the admin; it is read from a file and never printed.
 *     It pays for everything and funds the operational keys by SOL transfer (no airdrop).
 *   - Operational keys (keeper, verdict key, house authority, house feed key, settler, three fee recipients unless
 *     DEVNET_FEE_RECIPIENTS gives addresses, the quorum vault signers, the DBC config accounts) are generated in
 *     memory and written to the key dir (mode 600) BEFORE any transaction, so a re-run after a partial failure
 *     reuses them. Existing key files are never overwritten.
 *   - Idempotent: a step whose account already exists is skipped.
 *   - Only public addresses are printed or written to the JSON output.
 *
 * Environment:
 *   DEVNET_RPC_URL             default https://api.devnet.solana.com
 *   DEVNET_DEPLOYER_KEYPAIR    path to the deployer keypair JSON (required)
 *   DEVNET_PUBKEYS             devnet/pubkeys.json (program ids and the expected deployer address); default the repo's
 *   BOOTSTRAP_KEYS_DIR         directory for the private operational keys (required, created with mode 700)
 *   BOOTSTRAP_OUT_JSON         path of the public output JSON (default <repo>/devnet/bootstrap.json)
 *   DEVNET_FEE_RECIPIENTS      three comma-separated addresses (default: generated)
 *   DEVNET_FUND_SOL            JSON {role: SOL} overriding the funding targets, e.g. {"keeper":2}
 *   DEVNET_ALLOWANCE_PTS       JSON {oracle, tempo}: allowance caps in PTS (defaults DEFAULT_ALLOWANCE_PTS, never below what the seeded markets need;
 *                              the workflow reads the repo variable of the same name); the caps are one-off at init, raise them later
 *                              with a quorum proposal, not by re-running

 *
 * Options:
 *   --demo-creator             a creator with a feed key, a Play bond and one stream
 *   --real-pool                the Real resolver pool and the house's Real bond (about 8.1 SOL, see realPoolCostSol)
 *   --seed-markets             the demo liquidity devnet otherwise lacks (see SEED_MARKETS and seedMarketsCost): Play points in the Oracle and
 *                              Tempo vaults up to their allowance caps (creator markets and perp opens draw on them), the house markets of
 *                              SEED_HOUSE_MARKETS seeded from the Oracle vault with a house perp on each (retired ones hidden, their untraded
 *                              perps delisted), and the --seed-resolvers step. Idempotent:
 *                              a second run creates nothing. The market and perp need pm-AMM (and Metaplex token metadata) on the cluster; when
 *                              they are missing that part is skipped and said so, the rest still runs.
 *   --seed-resolvers           SEED_MARKETS.resolvers (3) throwaway Play resolvers, staked with points, so review and dispute panels can be drawn
 *                              (keys resolver-play-<i>.json in BOOTSTRAP_KEYS_DIR, encrypted with the other ops keys, never printed)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { address, createKeyPairSignerFromBytes, generateKeyPairSigner, AccountRole, type Instruction, type KeyPairSigner } from "@solana/kit";
import { IdlCodec, type Idl } from "../chain/idl-codec.ts";
import { base58Decode, base58Encode, BPF_LOADER_UPGRADEABLE, NATIVE_MINT, OnairClient, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, u64le, type ProgramIds } from "../chain/onair-client.ts";
import { DEFAULT_BLOCKING_MASK, latestCut, OnairIx } from "../chain/onair-ix.ts";
import { claimDaily, PTS } from "../dev/local.ts";
import { HOUSE_CHANNELS, keypairJson } from "../dev/bootstrap.ts";
import { createHash } from "node:crypto";
import { createDbcConfig, ensureAtaIx, HOUSE_RULES, SEED, SEED_PROGRAMS, seedQuestion, setAllowance, transferIx, VAULTS } from "../dev/seed.ts";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const LAMPORTS = 1_000_000_000;
/**
 * onair_calls set_house_params for a demo room: about 20 people join one house call. One call may hold the whole exposure cap of the house bond (100%; the
 * program allows up to 10 000 bps), one wallet 25% of it, and the top 10% stays free for the next seed (set_house_params needs reserve < 10 000). The three
 * channels share one bond's exposure, so HOUSE_BOND_PTS below is sized for three calls open at once. Real wallet cap 25%, reveal grace 120 s. Applied again by
 * every run whose on-chain values differ (a no-op otherwise).
 */
export const HOUSE_PARAMS = { house_call_cap_bps: 10_000, house_wallet_cap_bps: 2500, house_reserve_bps: 1000, real_wallet_cap_bps: 2500, reveal_grace_secs: 120n };
/**
 * The house's Play bond in points. Every seeded house market's Oracle liquidity sits on it as exposure until collected (SEED_HOUSE_MARKETS, 103 000 PTS
 * with the three retired three-week markets still open) and three concurrent calls (20 players x up to 200 PTS each = 4 000 per call, plus seeds) must fit
 * under the exposure cap (80% of the bond) less the house's 10% reserve: (103 000 + 12 000) / 0.72 = 159 722, so 160 000. Raised from 32 000 with the
 * wide-room markets: a run on a chain with a smaller bond tops it up (one throwaway daily claim per 1 000 PTS, claimPointsInto).
 */
export const HOUSE_BOND_PTS = 160_000n;
/** The house's Play bond on a chain bootstrapped without --seed-markets: three concurrent calls and no market liquidity (a larger bond is never lowered). */
export const HOUSE_BOND_BASE_PTS = 32_000n;
/** Whether a CallsConfig already holds `want` (a zero field means the program default, so it never counts as set). */
export function houseParamsMatch(cfg: Record<string, unknown> | null | undefined, want = HOUSE_PARAMS): boolean {
  if (!cfg) return false;
  return (Object.keys(want) as (keyof typeof want)[]).every((k) => cfg[k] !== undefined && BigInt(cfg[k] as string | number | bigint) === BigInt(want[k]));
}

/** onair_proof params::MARKET_VERDICT_LATEST_SECS (3 h), the default bound for a market verdict; set_market_verdict_secs accepts 0 or 1 h up to EXIT_DELAY - dispute window - 15 min. */
export const MARKET_VERDICT_SECS = 3 * 3600;
const ONAIR_PROGRAMS = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"] as const;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

/** SOL each operational key is topped up to (a re-run tops up what was spent, never above). */
export const DEFAULT_FUND_SOL: Record<string, number> = { keeper: 0.5, settler: 0.5, house: 0.5, verdict: 0.2, houseFeed: 0.2, screening: 0.2, vaultProposer: 0.05, demoCreator: 0.5 };
/**
 * Allowance caps (and the --seed-markets vault deposits). Oracle: the seeded markets' liquidity (SEED_HOUSE_MARKETS, 103 000 PTS) plus 500 PTS of room
 * for the e2e run's short market. Tempo: each perp may reserve PER_MARKET_DRAW_BPS (25%) of it, 1 500 PTS: a perp full on both sides reserves up to twice
 * its room per side (about 1 050 PTS for the wide rooms), so 6 000 fits that with some to spare. A chain set up with smaller caps is raised by the next
 * run (one approved set_allowance proposal each) and its vaults topped up by the raise only.
 */
export const DEFAULT_ALLOWANCE_PTS = { oracle: 103_500n, tempo: 6_000n };

/** When the wide-room markets close: 27 Dec 2026 16:00 UTC (the three-week markets close the same afternoon). */
export const WIDE_END_TS = 1_798_387_200;
/** When their perps stop trading: 18 Dec 2026 00:00 UTC, three days after judging ends (15 Dec). An earlier cut than the latest the program allows widens the room. */
export const WIDE_CUT_TS = 1_797_552_000;

/**
 * The house markets --seed-markets opens, each with Oracle liquidity, a perp and the rule its room's verdict is decided by (HOUSE_RULES, the house runner's
 * MARKET_RULES). The first is the original 5-day Botball market (s8, unsalted id, so a chain that has it skips it).
 *
 * `retired`: the three-week markets s9 / e1 / h1 (4 000 PTS each, perps BOTS-3WK / CHESS-3WK / HILO-3WK with about 50 PTS of room per side). A perp's open
 * interest cap is fixed when it is listed, from the Oracle's own share of the pool (onair_perps create_market, oi_cap = 1% of that depth at the cut) and
 * only ratchets down, and a market link holds one perp, so their room cannot grow. A run never opens them on a chain that lacks them; where they are on
 * chain it keeps them (their markets still close and are decided by their rules) but marks them hidden (seed-meta.mjs keeps them out of the app's
 * catalog), and delists each perp nobody ever traded (onair_perps delist_market: never opened, no fees); a traded one stays on chain, hidden.
 *
 * The wide-room markets s10 / e2 / h2 replace them, one per room, with 30 000 PTS each, closing WIDE_END_TS, their perps (BOTS-DEC, CHESS-DEC, HILO-DEC)
 * cut at WIDE_CUT_TS: wideRoomPts says about 525 PTS of open interest per side at a 50% price (ten times the old room). On a chain where those times are too
 * close (a test run later on), they close 21 days after the run with the latest cut the program allows instead (wideTimes). The rooms still run only while
 * someone watches (the house runner's viewer gate); a market is decided from the room's signed checkpoints, which keep coming while it is paused.
 */
export const SEED_HOUSE_MARKETS = [
  { room: "botball", slug: SEED.marketSlug, name: SEED.marketName, question: SEED.question, segment: SEED.segment, days: 5, liquidity: SEED.liquidity, perpSym: SEED.perpSym, salt: "" },
  { room: "botball", slug: "s9", name: "Blue leads (3 wk)", question: SEED.question, segment: 9, days: 21, liquidity: 4_000n * PTS, perpSym: "BOTS-3WK", salt: "s9", retired: true },
  { room: "engine-room", slug: "e1", name: "White better", question: "White is better in the Engine Room game when this market closes", segment: 1, days: 21, liquidity: 4_000n * PTS, perpSym: "CHESS-3WK", salt: "e1", retired: true },
  { room: "hilo", slug: "h1", name: "Last question YES", question: "The last Higher or Lower question before this market closes resolves YES", segment: 1, days: 21, liquidity: 4_000n * PTS, perpSym: "HILO-3WK", salt: "h1", retired: true },
  { room: "botball", slug: "s10", name: "Blue leads (big)", question: SEED.question, segment: 10, days: 21, liquidity: 30_000n * PTS, perpSym: "BOTS-DEC", salt: "s10", wide: true },
  { room: "engine-room", slug: "e2", name: "White better big", question: "White is better in the Engine Room game when this market closes", segment: 2, days: 21, liquidity: 30_000n * PTS, perpSym: "CHESS-DEC", salt: "e2", wide: true },
  { room: "hilo", slug: "h2", name: "Last YES (big)", question: "The last Higher or Lower question before this market closes resolves YES", segment: 2, days: 21, liquidity: 30_000n * PTS, perpSym: "HILO-DEC", salt: "h2", wide: true },
] as const satisfies readonly SeedHouseMarket[];

export interface SeedHouseMarket {
  room: string; slug: string; name: string; question: string; segment: number; days: number; liquidity: bigint; perpSym: string; salt: string;
  /** Kept where on chain, never opened, hidden from the catalog; its perp delisted when never traded. */
  retired?: boolean;
  /** Closes WIDE_END_TS with its perp cut at WIDE_CUT_TS (wideTimes). */
  wide?: boolean;
}

/**
 * End and cut of a wide-room market listed at `now`: WIDE_END_TS and WIDE_CUT_TS while the cut is at least two days away and allowed (at or before
 * onair_perps latest_cut); otherwise (a run long after this was written) 21 days from now with the latest cut allowed.
 */
export function wideTimes(now: number): { endTs: number; cutTs: number } {
  if (wideCut(now, WIDE_END_TS) === WIDE_CUT_TS) return { endTs: WIDE_END_TS, cutTs: WIDE_CUT_TS };
  const endTs = now + 21 * 86_400;
  return { endTs, cutTs: latestCut(now, endTs) };
}

/** The cut a wide-room perp listed at `now` on a market closing `endTs` takes: WIDE_CUT_TS on a WIDE_END_TS market while it is at least two days away and allowed, else the latest allowed. */
export function wideCut(now: number, endTs: number): number {
  const latest = latestCut(now, endTs);
  return endTs === WIDE_END_TS && WIDE_CUT_TS - now >= 2 * 86_400 && WIDE_CUT_TS <= latest ? WIDE_CUT_TS : latest;
}

/**
 * Open interest room per side, in PTS at a 50% price, of a perp listed at `now` on a market opened at `now` with `liquidityPts` of Oracle liquidity,
 * closing `endTs`, cut at `cutTs`. onair_perps oi_cap_for: 1% of l_zero x sqrt(end - cut); a pm-AMM pool seeded at 50% holds reserves of
 * l_zero x sqrt(end - now) x phi(0) per side, so l_zero = liquidity / (0.39894 x sqrt(end - now)). An estimate (the pool's price at listing moves it a little).
 */
export function wideRoomPts(liquidityPts: number, now: number, endTs: number, cutTs: number): number {
  return Math.floor(0.01 * (liquidityPts / 0.3989423) * Math.sqrt((endTs - cutTs) / (endTs - now)));
}

/** The Oracle cap the seeded markets need: their liquidity plus 500 PTS. A smaller DEVNET_ALLOWANCE_PTS.oracle is raised to it. */
export const MIN_ORACLE_ALLOWANCE_PTS = SEED_HOUSE_MARKETS.reduce((n, m) => n + m.liquidity / PTS, 0n) + 500n;
/**
 * The Tempo cap the wide rooms need: one perp full on both sides reserves up to twice its room per side, and one perp may hold only PER_MARKET_DRAW_BPS (25%)
 * of the cap, so 4 x 2 x the widest room, rounded up to 1 000 PTS. A smaller DEVNET_ALLOWANCE_PTS.tempo is raised to it.
 */
export const MIN_TEMPO_ALLOWANCE_PTS = (() => {
  const room = Math.max(...SEED_HOUSE_MARKETS.filter((m) => "wide" in m && m.wide).map((m) => wideRoomPts(Number(m.liquidity / PTS), WIDE_CUT_TS - 10 * 86_400, WIDE_END_TS, WIDE_CUT_TS)));
  return BigInt(Math.ceil((8 * room) / 1_000) * 1_000);
})();

/**
 * What --real-pool costs the deployer in SOL: each resolver wallet gets its stake plus 0.1 SOL for rent and fees, the house's Real bond is posted in wSOL, and 0.1 SOL is
 * left for the deployer's own fees. 10 resolvers x (0.5 + 0.1) + 2 + 0.1 = 8.1 SOL with the defaults. An underfunded run stops at the first step it cannot fund; the next run resumes.
 */
export function realPoolCostSol(o: { resolvers?: number; stakeSol?: number; houseBondSol?: number } = {}): number {
  return Math.round(((o.resolvers ?? 10) * ((o.stakeSol ?? 0.5) + 0.1) + (o.houseBondSol ?? 2) + 0.1) * 1e6) / 1e6;
}

/**
 * --seed-markets / --seed-resolvers (demo data on devnet, from src/dev/seed.ts). Points come from throwaway wallets' daily claims (1,000 PTS each,
 * claimPointsInto): the deployer pays each claimer's Profile rent (left behind) and the fees, the claimer's token account is closed back to the
 * deployer in the same transaction, so every 1,000 points cost the deployer about SEED_MARKETS.funderSol (0.0014 SOL).
 *   vaults     Oracle and Tempo topped up (free + reserved + outstanding + deployed) to their allowance caps (DEFAULT_ALLOWANCE_PTS: 103,500 and 6,000 PTS);
 *              the deployer holds the shares. A vault an earlier run filled gets only the raise of its cap (vaultTopUp), never a refill after a loss
 *   markets    SEED_HOUSE_MARKETS: "Blue leads the Botball match when this market closes" (s8, 5 days, 1,000 PTS), then one wide-room market in each
 *              house room (Botball s10, Engine Room e2, Higher or Lower h2, 30,000 PTS each, closing 27 Dec), liquidity from the Oracle vault (it
 *              sits on the house's 160,000 PTS Play bond); pm-AMM market ids derived from the house authority (marketIdFor). Each market's rule
 *              (HOUSE_RULES) goes into devnet/bootstrap.json: the house runner writes the verdict by it, the indexer shows it. The retired three-week
 *              markets (s9, e1, h1) are recorded, hidden, where a chain has them
 *   perps      BOTS-SWEEP, BOTS-DEC, CHESS-DEC and HILO-DEC on those markets (keeper = the bootstrap keeper, one mark sample each); the retired
 *              BOTS-3WK, CHESS-3WK and HILO-3WK delisted where never traded, else hidden
 *   resolvers  3 Play resolvers: a profile (their own claim), the eligibility pass and Silver reputation from the core admin, then
 *              proof_config.resolver_stake (10,000 PTS by default) each
 */
export const SEED_MARKETS = { resolvers: 3, funderSol: 0.0014, resolverSol: 0.06, marketAndPerpSol: 0.2 } as const;
// (marketAndPerpSol is per market SEED_HOUSE_MARKETS opens: the retired ones are never opened)

/** What --seed-markets costs the deployer in SOL with the defaults (or only --seed-resolvers) on a fresh chain, the house bond's claims not included. */
export function seedMarketsCost(o: { markets?: boolean; resolvers?: number; vaultPts?: number; resolverStakePts?: number } = {}): { sol: number; pts: number; funders: number } {
  const n = o.resolvers ?? SEED_MARKETS.resolvers;
  const vaultPts = o.markets === false ? 0 : (o.vaultPts ?? Number(DEFAULT_ALLOWANCE_PTS.oracle + DEFAULT_ALLOWANCE_PTS.tempo));
  const stake = o.resolverStakePts ?? 10_000;
  // each resolver claims its own first 1,000 points
  const funders = Math.ceil(vaultPts / 1_000) + n * Math.ceil(Math.max(0, stake - 1_000) / 1_000);
  const opened = SEED_HOUSE_MARKETS.filter((m) => !("retired" in m && m.retired)).length;
  const sol = funders * SEED_MARKETS.funderSol + n * SEED_MARKETS.resolverSol + (o.markets === false ? 0 : SEED_MARKETS.marketAndPerpSol * opened);
  return { sol: Math.round(sol * 1000) / 1000, pts: vaultPts + n * stake, funders };
}

/** Bytes of an onair_core Profile account (8-byte discriminator + wallet, last_claim, rep, tier, eligible, bump): the rent a claimer leaves behind. */
export const PROFILE_SPACE = 8 + 32 + 8 + 4 + 1 + 1 + 1;
/** Throwaway claimers per transaction (each signs; two keep the transaction well under 1,232 bytes). */
export const CLAIMS_PER_TX = 2;

/**
 * Brings the PTS token account `dest` up by `missing` points: one throwaway wallet's daily claim (1,000 PTS) per started 1,000, CLAIMS_PER_TX to a
 * transaction paid by `admin`. Each claimer gets exactly the rent of its Profile and its PTS token account from the admin, claims, passes the points on
 * and closes its token account back to the admin, so it ends with nothing and the admin's cost is the Profile's rent and the fees. The claimers are
 * never stored. Returns the number of claims.
 */
export async function claimPointsInto(client: OnairClient, admin: KeyPairSigner, dest: string, missing: bigint, log: (s: string) => void = () => {}): Promise<number> {
  const n = fundersFor(missing);
  if (!n) return 0;
  const ptsMint = await client.pdas.core.ptsMint();
  const rent = async (bytes: number) => BigInt(await client.rpc.getMinimumBalanceForRentExemption(BigInt(bytes)).send());
  const each = (await rent(PROFILE_SPACE)) + (await rent(165));
  const have = BigInt((await client.rpc.getBalance(admin.address).send()).value);
  const cost = BigInt(n) * (each + 10_000n);
  if (have < cost + BigInt(LAMPORTS / 10)) throw new Error(`deployer has ${Number(have) / LAMPORTS} SOL, the ${n} daily claims for ${Number(missing) / 1e6} PTS need about ${Number(cost) / LAMPORTS} (rent returned but for the claimers' profiles) plus 0.1: fund it at https://faucet.solana.com and run again`);
  const sysTransfer = (to: string, amount: bigint) => {
    const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(amount), 4);
    return { programAddress: SYSTEM_PROGRAM, accounts: [{ address: admin.address, role: AccountRole.WRITABLE_SIGNER, signer: admin }, { address: address(to), role: AccountRole.WRITABLE }], data } as Instruction;
  };
  const closeIx = (acct: string, owner: KeyPairSigner) => ({ programAddress: TOKEN_PROGRAM, accounts: [{ address: address(acct), role: AccountRole.WRITABLE }, { address: admin.address, role: AccountRole.WRITABLE }, { address: owner.address, role: AccountRole.READONLY_SIGNER, signer: owner }], data: Uint8Array.of(9) } as Instruction);
  for (let done = 0; done < n;) {
    const k = Math.min(CLAIMS_PER_TX, n - done);
    const ixs: Instruction[] = [];
    for (let i = 0; i < k; i++) {
      const c = await generateKeyPairSigner(true);
      const from = await client.ata(c.address, ptsMint);
      ixs.push(sysTransfer(c.address, each), await client.ix("onair_core", "claim_daily", {}, { wallet: c, pts_mint: ptsMint }), transferIx(from, dest, c, 1_000n * PTS), closeIx(from, c));
    }
    await client.send(ixs, { payer: admin, computeUnits: 120_000 * k });
    done += k;
    if (done === n || done % 40 === 0) log(`daily claims: ${done} of ${n}`);
  }
  return n;
}

type Seeded = NonNullable<DevnetBootstrapResult["seeded"]>;

/**
 * Points the seeding deposits into `vault` now (0n: nothing is due). A vault that already holds `target` gets nothing. A vault an earlier run filled
 * (vaultDepositDone names this very vault) gets only the raise of its cap since that run (`target` minus the cap recorded in vaultDeposits, and never more
 * than tops it up to `target`), so a loss is never refilled; with no readable record of that cap it gets nothing. Any other vault is filled up to `target`.
 */
export function vaultTopUp(prev: Seeded | undefined, vid: string, vault: string, nav: bigint, target: bigint): bigint {
  if (nav >= target) return 0n;
  if (prev?.vaultDepositDone?.[vid] !== vault) return target - nav;
  const m = /^(\d+) PTS$/.exec(prev.vaultDeposits?.[vid] ?? "");
  const was = m ? BigInt(m[1]!) * PTS : target;
  const raise = target > was ? target - was : 0n;
  return raise < target - nav ? raise : target - nav;
}

/** The seeding deposit into `vault` is settled (vaultTopUp has nothing to add). */
export function vaultDepositSettled(prev: Seeded | undefined, vid: string, vault: string, nav: bigint, target: bigint): boolean {
  return vaultTopUp(prev, vid, vault, nav, target) === 0n;
}

/**
 * The `seeded` record to write after a run, field by field: a run that seeded the markets (--seed-markets) replaces their fields; a run that did not
 * (--seed-resolvers alone, or neither) keeps the earlier vault deposits, market and perp (the indexer reads the market's labels from them) and their
 * skip notes. Resolvers come from the run that staked them. The deposit-done flags accumulate.
 */
export function mergeSeeded(prev: Seeded | undefined, next: Seeded | undefined): Seeded | undefined {
  if (!prev) return next;
  if (!next) return prev;
  const ranMarkets = next.vaultDeposits !== undefined;
  const done = { ...(prev.vaultDepositDone ?? {}), ...(next.vaultDepositDone ?? {}) };
  const pick = <K extends keyof Seeded>(k: K): Seeded[K] => (ranMarkets ? next[k] : (next[k] ?? prev[k]));
  const out: Seeded = { skipped: ranMarkets ? [...next.skipped] : [...new Set([...(prev.skipped ?? []), ...next.skipped])] };
  for (const k of ["vaultDeposits", "market", "perp", "markets", "perps"] as const) { const v = pick(k); if (v !== undefined) (out as Record<string, unknown>)[k] = v; }
  const resolvers = next.resolvers ?? prev.resolvers;
  if (resolvers) out.resolvers = resolvers;
  if (Object.keys(done).length) out.vaultDepositDone = done;
  return out;
}

/** The pm-AMM market id of the seeded house market: pm-AMM's market PDA is global on a cluster, so the id is derived from this deployment's house authority. */
export function marketIdFor(houseAuthority: string, salt = ""): bigint {
  return 8_000_000n + BigInt(createHash("sha256").update(`onair-devnet-seed-market:${houseAuthority}${salt ? `:${salt}` : ""}`).digest().readUInt32BE(0) % 1_000_000);
}

/**
 * The pm-AMM market id of the end-to-end test's short house market (e2e-house-market.ts, local validator only): derived like marketIdFor but in its own
 * range (9,000,000 up), so it never takes the seeded market's id.
 */
export function e2eMarketIdFor(houseAuthority: string): bigint {
  return 9_000_000n + BigInt(createHash("sha256").update(`onair-e2e-house-market:${houseAuthority}`).digest().readUInt32BE(0) % 1_000_000);
}

/** The pm-AMM market with id `marketId` and the onair_markets accounts around it (its MarketLink and the per-market authority PDA). */
export async function houseMarketKeys(client: OnairClient, marketId: bigint): Promise<{ pmMarket: string; link: string; yesMint: string; noMint: string; pmVault: string; pmAuth: string }> {
  const pmMarket = await client.pda(SEED_PROGRAMS.pmAmm, ["market", u64le(marketId)]);
  return {
    pmMarket,
    link: await client.pda("onair_markets", ["link", base58Decode(pmMarket)]),
    yesMint: await client.pda(SEED_PROGRAMS.pmAmm, ["yes_mint", base58Decode(pmMarket)]),
    noMint: await client.pda(SEED_PROGRAMS.pmAmm, ["no_mint", base58Decode(pmMarket)]),
    pmVault: await client.pda(SEED_PROGRAMS.pmAmm, ["vault", base58Decode(pmMarket)]),
    pmAuth: await client.pda("onair_markets", ["pm_auth", base58Decode(pmMarket)]),
  };
}

/**
 * Opens a Play house market on `stream`: onair_markets create_market signed by the house authority, followed in the same transaction (the program
 * requires it) by the Oracle vault's deposit_liquidity of `liquidity` points for the same link, funded by the admin. --seed-markets opens the seeded
 * market with it; e2e-house-market.ts (local validator only) a short one for the end-to-end test of the house market resolver.
 */
export async function openHouseMarket(client: OnairClient, a: {
  admin: KeyPairSigner; house: KeyPairSigner; houseCreator: string; stream: string; oracle: string; ptsMint: string;
  marketId: bigint; endTs: number; name: string; segment: number; liquidity: bigint;
}): Promise<{ pmMarket: string; link: string }> {
  const { pmMarket, link, yesMint, noMint, pmVault, pmAuth } = await houseMarketKeys(client, a.marketId);
  const metaOf = (mint: string) => client.pda(SEED_PROGRAMS.tokenMetadata, ["metadata", base58Decode(SEED_PROGRAMS.tokenMetadata), base58Decode(mint)]);
  // create_market must be followed, in the same transaction, by the Oracle deposit_liquidity for the same link (as in src/dev/seed.ts)
  const ixs = [
    await client.ix("onair_markets", "create_market", {
      market_id: a.marketId, end_ts: BigInt(a.endTs), name: a.name, initial_price_bps: 5000, kind: 0, mode: 0, stream: a.stream, segment: a.segment,
    }, { creator: a.house, pm_market: pmMarket, collateral_mint: a.ptsMint, yes_mint: yesMint, no_mint: noMint, pm_vault: pmVault, yes_metadata: await metaOf(yesMint), no_metadata: await metaOf(noMint), token_metadata_program: SEED_PROGRAMS.tokenMetadata }),
    await client.ix("onair_markets", "deposit_liquidity", { amount: a.liquidity }, {
      admin: a.admin, link, authority: pmAuth, pm_market: pmMarket, collateral_mint: a.ptsMint, pm_vault: pmVault, core_creator: a.houseCreator,
      stage: await client.pda("onair_markets", ["stage", base58Decode(link)]), oracle_vault: a.oracle, oracle_treasury: await client.pda("quorum_vaults", ["treasury", base58Decode(a.oracle)]),
    }),
  ];
  await client.send(ixs, { payer: a.admin, computeUnits: 1_000_000, lookupTables: await client.ensureLookupTable(a.admin, OnairClient.lookupAddressesFor(ixs)) });
  return { pmMarket, link };
}

/** Throwaway funders (one 1,000-point daily claim each) a step needs to add `missing` points. */
export function fundersFor(missing: bigint): number {
  return missing > 0n ? Number((missing + 1_000n * PTS - 1n) / (1_000n * PTS)) : 0;
}

export interface DevnetBootstrapOptions {
  admin: KeyPairSigner;
  keysDir: string;
  /** Lets the run proceed on a non-devnet chain, only for a 127.0.0.1 / localhost RPC (tests). */
  allowLocalTest?: boolean;
  rpcUrl: string;
  feeRecipients?: string[];
  fundSol?: Partial<typeof DEFAULT_FUND_SOL>;
  allowancePts?: Partial<typeof DEFAULT_ALLOWANCE_PTS>;
  demoCreator?: boolean;
  /**
   * OFF by default (it spends real devnet SOL): stakes the Real resolver pool with `realPool.resolvers` (10) generated resolver keys at
   * `stakeSol` (0.5) each and posts the house's Real bond (`houseBondSol`, 2) in wSOL, so Real mode can be exercised without manual steps.
   * The resolver keys are written to the same ops key directory as every other key (mode 600, reused on a re-run, never printed).
   * Needs realPoolCostSol() on the deployer on top of the usual funding: resolvers x (stakeSol + 0.1) + houseBondSol + 0.1 = 10 x 0.6 + 2 + 0.1 = 8.1 SOL by default.
   * CLI: --real-pool. Each step is skipped once done, so a re-run only tops up what is missing.
   */
  realPool?: { resolvers?: number; stakeSol?: number; houseBondSol?: number };
  /** OFF by default (spends about seedMarketsCost().sol SOL): vault points, one house market and perp, and the Play resolvers. CLI: --seed-markets. */
  seedMarkets?: boolean;
  /** OFF by default: only the Play resolvers of --seed-markets. CLI: --seed-resolvers. */
  seedResolvers?: boolean;
  /** What an earlier run recorded under `seeded` (devnet/bootstrap.json): its vaultDepositDone flags keep a vault from being filled again after a loss. */
  prevSeeded?: DevnetBootstrapResult["seeded"];
  repoRoot?: string;
  log?: (s: string) => void;
}

/** `hidden`: a retired market (SEED_HOUSE_MARKETS) still open on chain: seed-meta.mjs keeps it out of the app's catalog; its rule still decides it. */
export type SeededMarket = { id: string; slug: string; question: string; rule?: { id: string; text: string }; link: string; pmMarket: string; stream: string; endTs: number; hidden?: boolean };
/** `hidden`: a retired perp, out of the app's catalog; `delisted`: gone from the chain too (delist_market). */
export type SeededPerp = { sym: string; address: string; market?: string; hidden?: boolean; delisted?: boolean };

/** onair_perps delist_market's condition: never opened, nothing held, no fees, not settled (the program refuses anything else with PerpInUse). */
export function perpDelistable(m: Record<string, unknown>): boolean {
  const z = (k: string) => BigInt((m[k] ?? 0) as string | number | bigint) === 0n;
  return ["next_position_id", "open_positions", "total_collateral", "total_reserved", "fees_collected", "oi_long", "oi_short", "settle_kind"].every(z);
}

export interface DevnetBootstrapResult {
  cluster: "devnet" | "local-test";
  programs: Record<string, string>;
  admin: string;
  keeper: string; verdictKey: string; house: string; houseFeed: string; settler: string; feeRecipients: string[];
  /** The coins screening key (P5-12d): its own key, not the keeper's. On a chain whose coins config already named another, that one. */
  screening: string;
  houseCreator: string;
  houseStreams: Record<string, string>;
  vaults: Record<string, string>;
  vaultSigners: Record<string, string[]>;
  allowances: Record<string, { grantee: string; address: string }>;
  dbcConfig: { play: string; real: string };
  accounts: { config: Record<string, string>; created: string[]; skipped: string[] };
  demoCreator?: { creator: string; stream: string };
  /** Public addresses of the generated Real resolver keys (--real-pool); the keys themselves stay in the ops key directory. */
  realPool?: Record<string, string>;
  /** What --seed-markets / --seed-resolvers put on chain (public addresses), and any part skipped with the reason. */
  seeded?: {
    vaultDeposits?: Record<string, string>;
    /**
     * Vault id -> the vault address the seeding deposit went into (or that was found at its cap). Once recorded, a re-run never deposits into that vault
     * again, even after its value fell below the cap (a loss is not demo liquidity to refill).
     */
    vaultDepositDone?: Record<string, string>;
    /** `rule`: what the house runner decides the market's verdict by (HOUSE_MARKET_RULES, written from this record by deploy/indexer/ship.sh). */
    market?: SeededMarket;
    perp?: SeededPerp;
    /** Every house market the seeding opened (SEED_HOUSE_MARKETS order); `market` above is the first, kept for older readers. */
    markets?: SeededMarket[];
    /** Their perps, `perp` above is the first. */
    perps?: SeededPerp[];
    resolvers?: Record<string, string>;
    skipped: string[];
  };
}

/** Writes keys under `dir` (mode 600), reusing a file that exists. Never overwrites. */
class KeyStore {
  readonly dir: string;
  constructor(dir: string) { this.dir = dir; mkdirSync(dir, { recursive: true, mode: 0o700 }); }
  path(name: string) { return join(this.dir, `${name}.json`); }
  has(name: string) { return existsSync(this.path(name)); }
  async get(name: string): Promise<KeyPairSigner> {
    if (this.has(name)) return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(this.path(name), "utf8")) as number[]), true);
    const k = await generateKeyPairSigner(true);
    writeFileSync(this.path(name), JSON.stringify(await keypairJson(k)), { mode: 0o600, flag: "wx" });
    return k;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The program account's upgrade authority, read from its ProgramData account; null if not an upgradeable program. */
export async function upgradeAuthority(client: OnairClient, programId: string): Promise<string | null> {
  const prog = await client.fetchRaw(programId);
  if (!prog || prog.owner !== BPF_LOADER_UPGRADEABLE || prog.data.length < 36 || prog.data[0] !== 2) return null;
  const pd = await client.pda(BPF_LOADER_UPGRADEABLE, [base58Decode(programId)]);
  const raw = await client.fetchRaw(pd);
  if (!raw || raw.data.length < 45 || raw.data[0] !== 3) return null;
  if (raw.data[12] !== 1) return "";
  return base58Encode(raw.data.slice(13, 45));
}

export async function bootstrapDevnet(client: OnairClient, o: DevnetBootstrapOptions): Promise<DevnetBootstrapResult> {
  const log = o.log ?? (() => {});
  const { admin } = o;
  const p = client.pdas;
  const repoRoot = o.repoRoot ?? REPO;

  // ---- guard: devnet only
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(o.rpcUrl);
  const genesis = String(await client.rpc.getGenesisHash().send());
  if (genesis === MAINNET_GENESIS) throw new Error("refusing: this RPC is Solana mainnet");
  if (genesis !== DEVNET_GENESIS) {
    if (!(o.allowLocalTest && local)) throw new Error(`refusing: RPC genesis ${genesis} is not devnet (the test override only works for a 127.0.0.1 RPC)`);
    log("TEST MODE: local validator, devnet guard bypassed by --allow-local-test");
  } else if (o.allowLocalTest) {
    throw new Error("--allow-local-test is for a local validator, not devnet");
  }
  const cluster = genesis === DEVNET_GENESIS ? "devnet" as const : "local-test" as const;

  // ---- programs exist and the deployer is their upgrade authority (the init gates require it)
  for (const name of ONAIR_PROGRAMS) {
    const auth = await upgradeAuthority(client, client.ids[name]);
    if (auth === null) throw new Error(`${name} (${client.ids[name]}) is not deployed as an upgradeable program on this cluster`);
    if (auth !== admin.address) throw new Error(`${name} upgrade authority is ${auth || "none"}, not the deployer ${admin.address}`);
  }
  if (!(await client.fetchRaw(SEED_PROGRAMS.dbc))) throw new Error(`Meteora DBC (${SEED_PROGRAMS.dbc}) is not on this cluster`);
  log("programs present, deployer is the upgrade authority");

  // ---- keys: all generated (or loaded) and persisted before any transaction
  const ks = new KeyStore(o.keysDir);
  const has = async (addr: string) => { const r = await client.fetchRaw(addr); return !!r && r.data.length > 0; };
  const roles = ["keeper", "verdict", "house", "houseFeed", "settler"] as const; // screening is separate: older key sets lack it
  if ((await has(await p.core.config())) && !roles.some((r) => ks.has(r))) {
    throw new Error(`core is already initialized but ${o.keysDir} holds no operational keys: restore devnet/ops-keys.enc into it first (a fresh key set would not match the on-chain config)`);
  }
  const [keeper, verdictKey, house, houseFeed, settler] = (await Promise.all(roles.map((r) => ks.get(r)))) as [KeyPairSigner, KeyPairSigner, KeyPairSigner, KeyPairSigner, KeyPairSigner];
  let feeRecipients: string[];
  if (o.feeRecipients?.length) {
    if (o.feeRecipients.length !== 3) throw new Error("feeRecipients needs exactly 3 addresses");
    feeRecipients = o.feeRecipients.map((a) => address(a));
  } else feeRecipients = (await Promise.all([0, 1, 2].map((i) => ks.get(`feeRecipient${i}`)))).map((k) => k.address);
  const vaultSigners: Record<string, KeyPairSigner[]> = {};
  for (const v of VAULTS) vaultSigners[v.id] = await Promise.all(Array.from({ length: v.quorum[1] }, (_, i) => ks.get(`vault_${v.id}_${i}`)));
  const dbcCfg = { play: await ks.get("dbcConfigPlay"), real: await ks.get("dbcConfigReal") };
  // P5-12d: the screening attestations are signed by their own key (the keeper's must not double as the screening authority).
  const screeningKey = await ks.get("screening");
  const demo = o.demoCreator ? { auth: await ks.get("demoCreator"), feed: await ks.get("demoCreatorFeed") } : null;
  log(`keys ready in ${o.keysDir}`);

  const created: string[] = [];
  const skipped: string[] = [];
  /** Runs `fn` unless `marker` already exists; retries a dropped or expired send (the marker is re-checked each time). */
  const step = async (label: string, marker: string | (() => Promise<boolean>), fn: () => Promise<unknown>) => {
    const done = typeof marker === "string" ? () => has(marker) : marker;
    for (let attempt = 1; ; attempt++) {
      if (await done()) { skipped.push(label); log(`exists, skipped: ${label}`); return; }
      try { await fn(); created.push(label); log(`done: ${label}`); return; }
      catch (e) {
        const permanent = (e as { permanent?: boolean }).permanent !== false && (e as { code?: number }).code !== undefined;
        if (permanent || attempt >= 4) {
          // the program's own log lines say which instruction refused and why (the message alone often does not)
          const logs = (e as { logs?: string[] }).logs ?? [];
          if (logs.length) log(`${label}: program logs:\n  ${logs.slice(-25).join("\n  ")}`);
          throw new Error(`${label}: ${(e as Error).message}`);
        }
        log(`retrying ${label} (${(e as Error).message.slice(0, 120)})`);
        await sleep(1500 * attempt);
      }
    }
  };

  // ---- fund the operational keys from the deployer (a top-up to the target, so a re-run sends nothing extra)
  const fund = { ...DEFAULT_FUND_SOL, ...o.fundSol };
  const targets: [string, string, number][] = [
    ["keeper", keeper.address, fund.keeper!], ["settler", settler.address, fund.settler!], ["house", house.address, fund.house!],
    ["verdict", verdictKey.address, fund.verdict!], ["houseFeed", houseFeed.address, fund.houseFeed!], ["screening", screeningKey.address, fund.screening!],
    ["vault oracle proposer", vaultSigners.oracle![0]!.address, fund.vaultProposer!], ["vault tempo proposer", vaultSigners.tempo![0]!.address, fund.vaultProposer!],
  ];
  if (demo) targets.push(["demo creator", demo.auth.address, fund.demoCreator!]);
  const balanceOf = async (a: string) => BigInt((await client.rpc.getBalance(address(a)).send()).value);
  const owed = [];
  for (const [label, a, sol] of targets) {
    const want = BigInt(Math.round(sol * LAMPORTS));
    const have = await balanceOf(a);
    if (have < want) owed.push({ label, a, amount: want - have });
  }
  const need = owed.reduce((n, x) => n + x.amount, 0n);
  const reserve = BigInt(2 * LAMPORTS); // account rent for the init sequence, DBC configs, fees
  const adminBal = await balanceOf(admin.address);
  if (adminBal < need + reserve) throw new Error(`deployer has ${Number(adminBal) / LAMPORTS} SOL, needs about ${Number(need + reserve) / LAMPORTS} (funding ${Number(need) / LAMPORTS} + ${Number(reserve) / LAMPORTS} reserve): fund it at https://faucet.solana.com`);
  for (const x of owed) {
    const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(x.amount), 4);
    await client.send([{ programAddress: SYSTEM_PROGRAM, accounts: [{ address: admin.address, role: AccountRole.WRITABLE_SIGNER, signer: admin }, { address: address(x.a), role: AccountRole.WRITABLE }], data } as Instruction], { payer: admin });
    log(`funded ${x.label} ${x.a} with ${Number(x.amount) / LAMPORTS} SOL`);
  }
  if (!owed.length) log("operational keys already funded");

  // ---- core
  const ids = client.ids;
  const ptsMint = await p.core.ptsMint();
  await step("core.initialize", await p.core.config(), async () =>
    client.send([await client.ix("onair_core", "initialize", { calls_program: ids.onair_calls, proof_program: ids.onair_proof, exposure_cap_bps: 8000 }, { admin })]));
  for (const mode of [0, 1]) {
    await step(`core.init_mode_vaults(${mode})`, await p.core.bondVault(mode), async () =>
      client.send([await client.ix("onair_core", "init_mode_vaults", { mode }, { admin, mint: mode === 0 ? ptsMint : NATIVE_MINT, bond_vault: await p.core.bondVault(mode), dispute_pool: await p.core.disputePool(mode) })]));
  }
  await step("core.init_pass_mint", await p.core.passMint(), async () =>
    client.send([await client.ix("onair_core", "init_pass_mint", {}, { admin, token_2022_program: TOKEN_2022_PROGRAM })]));

  // ---- proof
  await step("proof.initialize", await p.proof.config(), async () =>
    client.send([await client.ix("onair_proof", "initialize", { verdict_key: verdictKey.address }, { admin, pts_mint: ptsMint })]));
  for (const mode of [0, 1]) {
    await step(`proof.init_escrow(${mode})`, await p.proof.escrow(mode), async () =>
      client.send([await client.ix("onair_proof", "init_escrow", { mode }, { admin, mint: mode === 0 ? ptsMint : NATIVE_MINT, escrow: await p.proof.escrow(mode) })]));
  }

  await step("proof.init_real_pool", await p.proof.registryReal(), async () =>
    client.send([await client.ix("onair_proof", "init_real_pool", {}, { admin })]));
  // R3-9: how late after a market's end a non-VOID verdict may still be written. The default (3 h) is written explicitly so the value on chain is
  // the one the runbook states; a later admin change (a non-zero value) is never overwritten by a re-run.
  await step("proof.set_market_verdict_secs", async () => {
    const cfg = await client.account<{ market_verdict_secs: bigint | number | string }>("onair_proof", await p.proof.config(), "ProofConfig");
    return !!cfg && BigInt(cfg.market_verdict_secs) !== 0n;
  }, async () => client.send([await client.ix("onair_proof", "set_market_verdict_secs", { secs: MARKET_VERDICT_SECS }, { admin })]));

  // ---- calls
  await step("calls.init_config", await p.calls.config(), async () =>
    client.send([await client.ix("onair_calls", "init_config", { keeper: keeper.address, fee_recipients: feeRecipients }, { admin })]).then(async () => {
      // P1 round 2 (N3 / N4 / N8): the house exposure caps and the reveal grace, written explicitly in the same step (a fresh CallsConfig only; the
      // layout grew, so a config from the previous build is created again, never migrated).
      await client.send([await client.ix("onair_calls", "set_house_params", HOUSE_PARAMS, { admin })]);
    }));
  // Re-applied whenever the on-chain values differ from HOUSE_PARAMS (an earlier run wrote the old 25% / 5% limits); a no-op when they match.
  await step("calls.set_house_params", async () => houseParamsMatch(await client.account<Record<string, unknown>>("onair_calls", await p.calls.config(), "CallsConfig")),
    async () => client.send([await client.ix("onair_calls", "set_house_params", HOUSE_PARAMS, { admin })]));
  for (const mode of [0, 1]) {
    await step(`calls.init_treasury(${mode})`, await p.calls.treasury(mode), async () =>
      client.send([await client.ix("onair_calls", "init_treasury", { mode }, { admin, mint: mode === 0 ? ptsMint : NATIVE_MINT, treasury: await p.calls.treasury(mode), escrow: await p.calls.escrow(mode), token_program: TOKEN_PROGRAM })]));
  }

  // ---- house creator and its three streams (ids 0, 1, 2 under the house authority, Play mode)
  const houseCreator = await p.core.creator(house.address);
  await step("core.register_house_creator", houseCreator, async () =>
    client.send([await client.ix("onair_core", "register_house_creator", { feed_key: houseFeed.address }, { admin, house_authority: house })]));
  const houseStreams: Record<string, string> = {};
  for (const [i, ch] of HOUSE_CHANNELS.entries()) {
    houseStreams[ch] = await p.calls.stream(house.address, i);
    await step(`calls.create_stream(house ${ch})`, houseStreams[ch], async () =>
      client.send([await client.ix("onair_calls", "create_stream", { id: BigInt(i), mode: 0, coin_mint: null, label: "" }, { authority: house, treasury: await p.calls.treasury(0) })]));
  }

  // ---- N10: the house bond (house calls refuse to open without one, HouseBondRequired) and the Real resolver pool registry + wSOL
  // stake vault. The house bond here is throwaway funders' daily claims (HOUSE_BOND_PTS, 20,000 PTS: one funder per 1,000); the Real pool is
  // staked by 10+ resolvers at 0.5 SOL each (resolver wallets, not this script) and the house's Real bond is posted by the house
  // authority with wSOL: both need SOL the deployer does not hand out, so they are operator steps.
  // The house wallet is on the excluded list (it may not claim PTS itself), so throwaway funder wallets claim their daily 1,000 PTS and pass it on
  // (claimPointsInto): HOUSE_BOND_PTS / 1,000 of them make up the Play bond (exposure cap 80% of it: the seeds of three concurrent house calls and about 20 players each fit under HOUSE_PARAMS). The funders
  // are generated here and never stored: they hold PTS for one transaction. A re-run sees the bond and sends nothing.
  const housePts = await client.ata(house.address, ptsMint);
  const HOUSE_BOND = (o.seedMarkets ? HOUSE_BOND_PTS : HOUSE_BOND_BASE_PTS) * PTS;
  await step("core.post_bond(house)", async () => {
    const c = await client.account<{ bond: (string | bigint)[] }>("onair_core", houseCreator, "Creator");
    return !!c && BigInt(c.bond[0] ?? 0) >= HOUSE_BOND;
  }, async () => {
    const ata = await ensureAtaIx(client, admin, house.address, ptsMint);
    await client.send([ata.ix]);
    // Tops the bond up to the target (a run after an earlier 5 000 PTS bond adds the difference): points already sitting in the house token account
    // (a run that stopped half way) count first, then one throwaway funder per missing 1 000 PTS (each wallet's daily claim).
    const cur = await client.account<{ bond: (string | bigint)[] }>("onair_core", houseCreator, "Creator");
    const need = HOUSE_BOND - BigInt(cur?.bond[0] ?? 0);
    const held = BigInt((await client.rpc.getTokenAccountBalance(address(housePts)).send().catch(() => ({ value: { amount: "0" } }))).value.amount);
    const missing = need > held ? need - held : 0n;
    await claimPointsInto(client, admin, housePts, missing, log);
    await client.send([await client.ix("onair_core", "post_bond", { mode: 0, amount: need }, { authority: house, from: housePts, bond_vault: await p.core.bondVault(0) })]);
  });

  // ---- optional (--real-pool): the Real resolver pool and the house's Real bond (N10). Spends devnet SOL: off unless asked for.
  const realPoolKeys: Record<string, string> = {};
  if (o.realPool) {
    log(`--real-pool: needs about ${realPoolCostSol(o.realPool)} SOL on the deployer on top of the usual funding`);
    const n = o.realPool.resolvers ?? 10;
    const stake = BigInt(Math.round((o.realPool.stakeSol ?? 0.5) * LAMPORTS));
    const bondLamports = BigInt(Math.round((o.realPool.houseBondSol ?? 2) * LAMPORTS));
    const wsolIxs = async (wallet: KeyPairSigner, amount: bigint) => {
      const { ix: createAta, ata } = await ensureAtaIx(client, wallet, wallet.address, NATIVE_MINT);
      const tdata = new Uint8Array(12); tdata.set([2, 0, 0, 0]); tdata.set(u64le(amount), 4);
      const transfer = { programAddress: SYSTEM_PROGRAM, accounts: [{ address: wallet.address, role: AccountRole.WRITABLE_SIGNER, signer: wallet }, { address: ata, role: AccountRole.WRITABLE }], data: tdata } as Instruction;
      const sync = { programAddress: TOKEN_PROGRAM, accounts: [{ address: ata, role: AccountRole.WRITABLE }], data: Uint8Array.of(17) } as Instruction; // SyncNative
      return { ixs: [createAta, transfer, sync], ata };
    };
    const topUp = async (label: string, who: string, want: bigint) => {
      const have = BigInt((await client.rpc.getBalance(address(who)).send()).value);
      if (have >= want) return;
      const adminLeft = BigInt((await client.rpc.getBalance(admin.address).send()).value);
      if (adminLeft < want - have + BigInt(LAMPORTS / 10)) throw new Error(`deployer has ${Number(adminLeft) / LAMPORTS} SOL, cannot fund ${label} (--real-pool needs about ${realPoolCostSol(o.realPool)} SOL in all: ${n} x ${Number(stake) / LAMPORTS + 0.1} + ${Number(bondLamports) / LAMPORTS} + 0.1)`);
      const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(want - have), 4);
      await client.send([{ programAddress: SYSTEM_PROGRAM, accounts: [{ address: admin.address, role: AccountRole.WRITABLE_SIGNER, signer: admin }, { address: address(who), role: AccountRole.WRITABLE }], data } as Instruction]);
      log(`funded ${label} ${who} with ${Number(want - have) / LAMPORTS} SOL`);
    };
    for (let i = 0; i < n; i++) {
      const name = `resolver-real-${i}`;
      const wallet = await ks.get(name);
      realPoolKeys[name] = wallet.address;
      await step(`proof.stake_resolver_real[${i}]`, await p.proof.resolverReal(wallet.address), async () => {
        await topUp(name, wallet.address, stake + BigInt(LAMPORTS / 10)); // the stake plus rent for the profile, resolver and token accounts and fees
        // A resolver needs a Profile (claim_daily makes it), the eligibility pass and Silver reputation, both from the core admin (the deployer).
        if (!(await has(await p.core.profile(wallet.address)))) await claimDaily(client, wallet);
        await client.send([
          await client.ix("onair_core", "issue_pass", {}, { admin, wallet: wallet.address, pass_mint: await p.core.passMint() }),
          await client.ix("onair_core", "update_reputation", { delta: 500 }, { authority: admin, profile: await p.core.profile(wallet.address) }),
        ]);
        const { ixs } = await wsolIxs(wallet, stake);
        await client.send([...ixs, await client.ix("onair_proof", "stake_resolver_real", {}, { wallet, from: await client.ata(wallet.address, NATIVE_MINT), registry: await p.proof.registryReal(), stake_vault: await p.proof.stakeVaultReal() })], { payer: wallet });
      });
    }
    await step("core.post_bond(house, real)", async () => {
      const c = await client.account<{ bond: (string | bigint)[] }>("onair_core", houseCreator, "Creator");
      return !!c && BigInt(c.bond[1] ?? 0) >= bondLamports;
    }, async () => {
      await topUp("house (real bond)", house.address, bondLamports + BigInt(LAMPORTS / 10));
      const { ixs, ata } = await wsolIxs(house, bondLamports);
      await client.send([...ixs, await client.ix("onair_core", "post_bond", { mode: 1, amount: bondLamports }, { authority: house, from: ata, bond_vault: await p.core.bondVault(1) })], { payer: house });
    });
  }

  // ---- quorum vaults: registry, the four Play vaults, Oracle -> markets and Tempo -> perps allowances
  await step("vaults.init_registry", await p.vaults.registry(), async () =>
    client.send([await client.ix("quorum_vaults", "init_registry", {}, { admin })]));
  const vaults: Record<string, string> = {};
  for (const v of VAULTS) {
    vaults[v.id] = await p.vaults.vault(v.kind, 0);
    await step(`vaults.initialize_vault(${v.id})`, vaults[v.id]!, async () =>
      client.send([await client.ix("quorum_vaults", "initialize_vault", {
        vault_kind: v.kind, mode: 0, signers: vaultSigners[v.id]!.map((s) => s.address), policy: { withdraw_delay: 3600n, deposit_cap: 0n, max_mark_step_bps: 200, proposal_ttl: 3600n },
      }, { admin, vault: vaults[v.id]!, mint: ptsMint, token_program: TOKEN_PROGRAM })]));
  }
  const caps = { ...DEFAULT_ALLOWANCE_PTS, ...o.allowancePts };
  if (caps.oracle < MIN_ORACLE_ALLOWANCE_PTS) { log(`Oracle allowance ${caps.oracle} PTS is below the seeded markets' ${MIN_ORACLE_ALLOWANCE_PTS}: raised to it`); caps.oracle = MIN_ORACLE_ALLOWANCE_PTS; }
  if (caps.tempo < MIN_TEMPO_ALLOWANCE_PTS) { log(`Tempo allowance ${caps.tempo} PTS is below the wide rooms' ${MIN_TEMPO_ALLOWANCE_PTS}: raised to it`); caps.tempo = MIN_TEMPO_ALLOWANCE_PTS; }
  const allowances: DevnetBootstrapResult["allowances"] = {};
  for (const [vid, grantee, cap] of [["oracle", ids.onair_markets, caps.oracle], ["tempo", ids.onair_perps, caps.tempo]] as const) {
    const v = VAULTS.find((x) => x.id === vid)!;
    const allowance = await p.vaults.allowance(vaults[vid]!, grantee);
    allowances[vid] = { grantee, address: allowance };
    // Done when the allowance exists with at least this cap; one with a smaller cap (a chain set up with the earlier defaults) is raised by a new proposal.
    await step(`vaults.set_allowance(${vid} -> ${grantee === ids.onair_markets ? "onair_markets" : "onair_perps"}, ${cap} PTS)`, async () => {
      const a = await client.account<{ max_per_draw: string | number | bigint; max_outstanding: string | number | bigint }>("quorum_vaults", allowance, "Allowance");
      return !!a && BigInt(a.max_per_draw) >= cap * PTS && BigInt(a.max_outstanding) >= cap * PTS;
    }, () => setAllowance(client, admin, vaults[vid]!, vaultSigners[vid]!, v.quorum[0], grantee, cap * PTS));
  }

  // ---- coins: DBC configs (Play quoted in PTS, Real in wrapped SOL), then onair_coins init_config
  const dbcIdl = JSON.parse(readFileSync(`${repoRoot}/idls/dbc.json`, "utf8")) as Idl;
  const dbc = new IdlCodec({ ...dbcIdl, address: SEED_PROGRAMS.dbc });
  const curveFile = JSON.parse(readFileSync(`${repoRoot}/scripts/chain/dbc-config.json`, "utf8"));
  const feeClaimer = await client.pda("onair_coins", ["fee_claimer"]);
  const eventAuthority = await client.pda(SEED_PROGRAMS.dbc, ["__event_authority"]);
  for (const [mode, quote] of [["play", ptsMint], ["real", NATIVE_MINT]] as const) {
    await step(`dbc.create_config(${mode})`, dbcCfg[mode].address, () =>
      createDbcConfig(client, { dbc, config: dbcCfg[mode], quote, admin, feeClaimer, eventAuthority, curveFile, mode }));
  }
  await step("coins.init_config", await client.pda("onair_coins", ["coins_config"]), async () =>
    client.send([OnairIx.withRemaining(await client.ix("onair_coins", "init_config", {
      params: {
        screening_key: screeningKey.address, keeper: keeper.address, dbc_config: [dbcCfg.play.address, dbcCfg.real.address], quote_mint: [ptsMint, NATIVE_MINT],
        ladder: [1_000_000_000n, 10_000_000_000n, 50_000_000_000n, 150_000_000_000n, 500_000_000_000n], voter_level: 2, proposer_level: 4,
        min_vote_quorum: 20_000n * 1_000_000n, min_vote_secs: 60n, max_vote_secs: 7n * 86_400n, max_screening_ttl: 86_400n, blocking_risk_mask: DEFAULT_BLOCKING_MASK,
      },
    }, { admin }), [dbcCfg.play.address, dbcCfg.real.address])], { computeUnits: 400_000 }));

  // ---- optional demo creator (a creator with a feed key, 1,000 points of bond and one Play stream)
  let demoCreator: DevnetBootstrapResult["demoCreator"];
  if (demo) {
    const creator = await p.core.creator(demo.auth.address);
    const creatorStream = await p.calls.stream(demo.auth.address, 0);
    await step("core.register_creator(demo)", creator, async () =>
      client.send([await client.ix("onair_core", "register_creator", { feed_key: demo.feed.address }, { authority: demo.auth })]));
    // Three steps with their own markers, so a run that failed between two of them resumes where it stopped (claim_daily can be done
    // once a day: repeating it after a later failure would fail the whole re-run, P5-12g).
    const demoPts = await client.ata(demo.auth.address, ptsMint);
    await step("core.claim_daily(demo)", demoPts, () => claimDaily(client, demo.auth));
    await step("core.post_bond(demo)", async () => {
      const c = await client.account<{ bond: (string | bigint)[] }>("onair_core", creator, "Creator");
      return !!c && BigInt(c.bond[0] ?? 0) >= 1_000n * PTS;
    }, async () => client.send([await client.ix("onair_core", "post_bond", { mode: 0, amount: 1_000n * PTS }, { authority: demo.auth, from: demoPts, bond_vault: await p.core.bondVault(0) })]));
    await step("calls.create_stream(demo creator)", creatorStream, async () =>
      client.send([await client.ix("onair_calls", "create_stream", { id: 0n, mode: 0, coin_mint: null, label: "" }, { authority: demo.auth, treasury: await p.calls.treasury(0) })]));
    demoCreator = { creator, stream: creatorStream };
  }

  // ---- optional (--seed-markets / --seed-resolvers): demo liquidity, one house market and perp, Play resolvers. Spends devnet SOL: off unless asked for.
  let seeded: DevnetBootstrapResult["seeded"];
  if (o.seedMarkets || o.seedResolvers) {
    seeded = { skipped: [] };
    const est = seedMarketsCost({ markets: !!o.seedMarkets });
    log(`--seed-${o.seedMarkets ? "markets" : "resolvers"}: up to about ${est.sol} SOL and ${est.pts} PTS (${est.funders} daily claims) on a first run; a re-run only adds what is missing`);
    const lamportsOf = (sol: number) => BigInt(Math.round(sol * LAMPORTS));
    const sendSol = async (label: string, to: string, amount: bigint) => {
      const left = await balanceOf(admin.address);
      if (left < amount + BigInt(LAMPORTS / 10)) throw new Error(`deployer has ${Number(left) / LAMPORTS} SOL, cannot fund ${label} (the seeding needs about ${est.sol} SOL in all on a first run): fund it at https://faucet.solana.com and run again`);
      const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(amount), 4);
      await client.send([{ programAddress: SYSTEM_PROGRAM, accounts: [{ address: admin.address, role: AccountRole.WRITABLE_SIGNER, signer: admin }, { address: address(to), role: AccountRole.WRITABLE }], data } as Instruction]);
    };
    const tokenBalance = async (ata: string) => BigInt((await client.rpc.getTokenAccountBalance(address(ata)).send().catch(() => ({ value: { amount: "0" } }))).value.amount);
    /** Brings `ata` (an existing PTS token account) up by `missing` points: one throwaway wallet's daily claim per 1,000 (never stored). */
    const fundPts = (ata: string, missing: bigint) => claimPointsInto(client, admin, ata, missing, log);

    if (o.seedMarkets) {
      // vaults: deposit Play points up to each allowance cap; the deployer (vault admin) holds the shares
      const navOf = async (vault: string) => {
        const v = await client.account<Record<string, string | number | bigint>>("quorum_vaults", vault, "Vault");
        return v ? (["free", "reserved", "outstanding", "deployed"] as const).reduce((n, k) => n + BigInt(v[k] ?? 0), 0n) : 0n;
      };
      seeded.vaultDeposits = {};
      seeded.vaultDepositDone = {};
      for (const vid of ["oracle", "tempo"] as const) {
        const vault = vaults[vid]!;
        const target = caps[vid] * PTS;
        // Once recorded in devnet/bootstrap.json for this vault, only a raise of its cap is deposited: a vault whose value fell below its cap since (a loss) is not refilled.
        await step(`vaults.deposit(${vid}, up to ${caps[vid]} PTS)`, async () => vaultDepositSettled(o.prevSeeded, vid, vault, await navOf(vault), target), async () => {
          const need = vaultTopUp(o.prevSeeded, vid, vault, await navOf(vault), target);
          if (need <= 0n) return;
          const src = await ensureAtaIx(client, admin, admin.address, ptsMint);
          await client.send([src.ix]);
          const held = await tokenBalance(src.ata);
          if (held < need) await fundPts(src.ata, need - held);
          const shareMint = await client.pda("quorum_vaults", ["shares", base58Decode(vault)]);
          const share = await ensureAtaIx(client, admin, admin.address, shareMint);
          await client.send([share.ix, await client.ix("quorum_vaults", "deposit", { amount: need }, {
            vault, owner: admin, mint: ptsMint, source: src.ata, treasury: await client.pda("quorum_vaults", ["treasury", base58Decode(vault)]), share_mint: shareMint, share_account: share.ata, token_program: TOKEN_PROGRAM,
          })]);
        });
        seeded.vaultDeposits[vid] = `${caps[vid]} PTS`;
        seeded.vaultDepositDone[vid] = vault;
      }

      // the house market and its perp: only where pm-AMM and Metaplex token metadata are deployed (partner programs, not ours)
      const executable = async (id: string) => !!(await client.rpc.getAccountInfo(address(id), { encoding: "base64" }).send()).value?.executable;
      const partners = [["pm-AMM", SEED_PROGRAMS.pmAmm], ["Metaplex token metadata", SEED_PROGRAMS.tokenMetadata]] as const;
      const absent: string[] = [];
      for (const [n, id] of partners) if (!(await executable(id))) absent.push(`${n} (${id})`);
      if (absent.length) {
        const why = `house market and perp skipped: ${absent.join(", ")} not deployed on this cluster`;
        seeded.skipped.push(why);
        log(why);
      } else {
        seeded.markets = [];
        seeded.perps = [];
        const adminPts = await ensureAtaIx(client, admin, admin.address, ptsMint);
        for (const sm of SEED_HOUSE_MARKETS as readonly SeedHouseMarket[]) {
          const marketId = marketIdFor(house.address, sm.salt);
          const { pmMarket, link, pmAuth } = await houseMarketKeys(client, marketId);
          if ((await has(pmMarket)) && !(await has(link))) throw new Error(`pm-AMM market id ${marketId} (${pmMarket}) is already used on this cluster by something else; nothing was created`);
          const stream = houseStreams[sm.room];
          if (!stream) throw new Error(`no ${sm.room} house stream to open ${sm.slug} on`);
          const perp = await client.pda("onair_perps", ["perp", base58Decode(link)]);
          if (sm.retired) {
            // Never opened; where on chain, recorded hidden (its market still closes and is decided by its rule), its perp delisted if never traded.
            const linkData = await client.account<{ end_ts: string | number | bigint }>("onair_markets", link, "MarketLink");
            if (!linkData) { log(`retired ${sm.slug} is not on this chain: nothing to keep`); continue; }
            const endTs = Number(linkData.end_ts);
            seeded.markets.push({ id: String(marketId), slug: sm.slug, question: seedQuestion(endTs, sm.question), rule: { ...HOUSE_RULES[sm.room as keyof typeof HOUSE_RULES] }, link, pmMarket, stream, endTs, hidden: true });
            const pm = await client.account<Record<string, string | number | bigint>>("onair_perps", perp, "PerpMarket");
            if (pm && !perpDelistable(pm)) {
              log(`kept ${sm.perpSym} on chain (it was traded: ${pm.next_position_id} positions opened, delist_market refuses it); hidden from the catalog`);
              seeded.perps.push({ sym: sm.perpSym, address: perp, market: link, hidden: true });
              continue;
            }
            await step(`perps.delist_market(${sm.perpSym})`, async () => !(await has(perp)), async () => {
              const m = await client.account<{ escrow: string }>("onair_perps", perp, "PerpMarket");
              await client.send([adminPts.ix, await client.ix("onair_perps", "delist_market", {}, {
                admin, perp_market: perp, market_link: link, escrow: m!.escrow, rent_to: house.address, dust_to: adminPts.ata,
              })]);
            });
            seeded.perps.push({ sym: sm.perpSym, address: perp, market: link, hidden: true, delisted: true });
            continue;
          }
          const now = await client.now();
          const times = sm.wide ? wideTimes(now) : { endTs: now + sm.days * 86_400, cutTs: 0 };
          await step(`markets.create_market(house ${sm.room} ${sm.slug}, closes ${new Date(times.endTs * 1000).toISOString().slice(0, 16)}Z, ${sm.liquidity / PTS} PTS)`, link, async () => {
            await openHouseMarket(client, {
              admin, house, houseCreator, stream, oracle: vaults.oracle!, ptsMint, marketId, endTs: times.endTs, name: sm.name, segment: sm.segment, liquidity: sm.liquidity,
            });
          });
          const linkData = await client.account<{ end_ts: string | number | bigint }>("onair_markets", link, "MarketLink");
          const endTs = linkData ? Number(linkData.end_ts) : times.endTs;
          seeded.markets.push({ id: String(marketId), slug: sm.slug, question: seedQuestion(endTs, sm.question), rule: { ...HOUSE_RULES[sm.room as keyof typeof HOUSE_RULES] }, link, pmMarket, stream, endTs });
          await step(`perps.create_market(${sm.perpSym})`, perp, async () => {
            const at = await client.now();
            // a wide room's cut is fixed (WIDE_CUT_TS) unless the program would refuse it now; the others take the latest cut allowed
            const cut = sm.wide ? wideCut(at, endTs) : latestCut(at, endTs);
            const sym = new Uint8Array(16); sym.set(new TextEncoder().encode(sm.perpSym).slice(0, 16));
            await client.send([await client.ix("onair_perps", "create_market", {
              args: { sym: [...sym], kind: 0, mode: 0, cut_ts: BigInt(cut), keeper: keeper.address, is_house: true, borrow_bps_hour: 2 },
            }, { admin, market_link: link, mint: ptsMint, tempo_vault: vaults.tempo!, pm_market: pmMarket, oracle_lp: await client.pda(SEED_PROGRAMS.pmAmm, ["lp", base58Decode(pmMarket), base58Decode(pmAuth)]) })]);
            await client.send([await client.ix("onair_perps", "poke_mark", {}, { perp_market: perp, pm_market: pmMarket })], { payer: keeper });
          });
          const pm = await client.account<{ oi_cap: string | number | bigint; cut_ts: string | number | bigint }>("onair_perps", perp, "PerpMarket");
          if (pm) log(`${sm.perpSym}: room ${Number(BigInt(pm.oi_cap)) / 1e6} PTS per side at a 50% price, trading stops ${new Date(Number(pm.cut_ts) * 1000).toISOString().slice(0, 16)}Z`);
          seeded.perps.push({ sym: sm.perpSym, address: perp, market: link });
        }
        seeded.market = seeded.markets[0];
        seeded.perp = seeded.perps[0];
      }
    }

    // Play resolvers: throwaway keys (in the ops key dir), each with a profile, the eligibility pass, Silver reputation and the Play stake
    const proofCfg = await client.account<{ resolver_stake: string | number | bigint }>("onair_proof", await p.proof.config(), "ProofConfig");
    const stake = BigInt(proofCfg?.resolver_stake ?? 10_000n * PTS);
    seeded.resolvers = {};
    for (let i = 0; i < SEED_MARKETS.resolvers; i++) {
      const name = `resolver-play-${i}`;
      const wallet = await ks.get(name);
      seeded.resolvers[name] = wallet.address;
      await step(`proof.stake_resolver[${i}]`, await p.proof.resolver(wallet.address), async () => {
        const want = lamportsOf(SEED_MARKETS.resolverSol);
        const have = await balanceOf(wallet.address);
        if (have < want) await sendSol(name, wallet.address, want - have);
        const profileAddr = await p.core.profile(wallet.address);
        // claim_daily makes the profile and the points account (once a day: skipped when the profile exists)
        if (!(await has(profileAddr))) await claimDaily(client, wallet);
        const prof = await client.account<{ eligible: boolean; rep: string | number }>("onair_core", profileAddr, "Profile");
        const ixs = [];
        if (!prof?.eligible) ixs.push(await client.ix("onair_core", "issue_pass", {}, { admin, wallet: wallet.address, pass_mint: await p.core.passMint() }));
        const rep = Number(prof?.rep ?? 0);
        if (rep < 500) ixs.push(await client.ix("onair_core", "update_reputation", { delta: 500 - rep }, { authority: admin, profile: profileAddr }));
        if (ixs.length) await client.send(ixs);
        const ata = await client.ata(wallet.address, ptsMint);
        const held = await tokenBalance(ata);
        if (held < stake) await fundPts(ata, stake - held);
        await client.send([await client.ix("onair_proof", "stake_resolver", {}, { wallet, from: ata, registry: await p.proof.registry(), stake_vault: await p.proof.stakeVault(), token_program: TOKEN_PROGRAM })], { payer: wallet });
      });
    }
  }

  // A chain whose coins config exists already names the screening key it was initialized with: report that one, not a fresh file.
  const coinsCfg = await client.account<{ screening_key?: string }>("onair_coins", await client.pda("onair_coins", ["coins_config"]), "CoinsConfig").catch(() => null);
  const screening = coinsCfg?.screening_key && coinsCfg.screening_key !== screeningKey.address ? coinsCfg.screening_key : screeningKey.address;
  if (screening !== screeningKey.address) log(`coins config names the older screening key ${screening}; ${o.keysDir}/screening.json is not the one on chain`);
  return {
    cluster,
    screening,
    programs: Object.fromEntries(ONAIR_PROGRAMS.map((n) => [n, ids[n]])),
    admin: admin.address, keeper: keeper.address, verdictKey: verdictKey.address, house: house.address, houseFeed: houseFeed.address, settler: settler.address, feeRecipients,
    houseCreator, houseStreams, vaults,
    vaultSigners: Object.fromEntries(Object.entries(vaultSigners).map(([k, v]) => [k, v.map((s) => s.address)])),
    allowances, dbcConfig: { play: dbcCfg.play.address, real: dbcCfg.real.address },
    accounts: {
      config: { core: await p.core.config(), proof: await p.proof.config(), calls: await p.calls.config(), coins: await client.pda("onair_coins", ["coins_config"]), vaultRegistry: await p.vaults.registry(), ptsMint, passMint: await p.core.passMint() },
      created, skipped,
    },
    ...(demoCreator ? { demoCreator } : {}),
    ...(o.realPool ? { realPool: realPoolKeys } : {}),
    ...(seeded ? { seeded } : {}),
  };
}

/* ---------------- CLI ---------------- */

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const must = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const rpcUrl = process.env.DEVNET_RPC_URL ?? "https://api.devnet.solana.com";
  const allowLocalTest = args.includes("--allow-local-test");
  let programIds: ProgramIds | undefined;
  const pubkeysPath = process.env.DEVNET_PUBKEYS ?? (allowLocalTest ? undefined : join(REPO, "devnet/pubkeys.json"));
  const pubkeys = pubkeysPath ? (JSON.parse(readFileSync(pubkeysPath, "utf8")) as Record<string, string>) : undefined;
  if (pubkeys) programIds = Object.fromEntries(ONAIR_PROGRAMS.map((n) => [n, pubkeys[n]!]));
  const admin = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(must("DEVNET_DEPLOYER_KEYPAIR"), "utf8")) as number[]), true);
  if (pubkeys && admin.address !== pubkeys.deployer) throw new Error(`the deployer keypair is ${admin.address}, devnet/pubkeys.json says ${pubkeys.deployer}`);
  const outJson = process.env.BOOTSTRAP_OUT_JSON ?? join(REPO, "devnet/bootstrap.json");
  let prev: Partial<DevnetBootstrapResult> | undefined;
  if (existsSync(outJson)) { try { prev = JSON.parse(readFileSync(outJson, "utf8")) as Partial<DevnetBootstrapResult>; } catch { /* unreadable: written fresh */ } }
  // On a real cluster: a slower confirm poll keeps the run under the public devnet RPC's rate limit, and a 429 is retried, not fatal.
  const client = new OnairClient({ rpcUrl, ...(programIds ? { programIds } : {}), ...(allowLocalTest ? {} : { pollMs: 1000, rpcRetry: true }) });
  const result = await bootstrapDevnet(client, {
    admin, rpcUrl, allowLocalTest, keysDir: must("BOOTSTRAP_KEYS_DIR"), demoCreator: args.includes("--demo-creator"),
    realPool: args.includes("--real-pool") ? {} : undefined,
    seedMarkets: args.includes("--seed-markets"), seedResolvers: args.includes("--seed-resolvers"), prevSeeded: prev?.seeded,
    feeRecipients: process.env.DEVNET_FEE_RECIPIENTS?.split(",").map((s) => s.trim()).filter(Boolean),
    fundSol: process.env.DEVNET_FUND_SOL ? JSON.parse(process.env.DEVNET_FUND_SOL) : undefined,
    allowancePts: process.env.DEVNET_ALLOWANCE_PTS ? Object.fromEntries(Object.entries(JSON.parse(process.env.DEVNET_ALLOWANCE_PTS) as Record<string, number>).map(([k, v]) => [k, BigInt(v)])) : undefined,
    log: (s) => console.log(`bootstrap: ${s}`),
  });
  // A run without --seed-markets (none, or --seed-resolvers alone) keeps the record of what an earlier seeding run put on chain, field by field (the
  // indexer's market labels are read from it; the deposit-done flags keep the vaults from being refilled).
  const seeded = mergeSeeded(prev?.seeded, result.seeded);
  if (seeded) result.seeded = seeded;
  mkdirSync(dirname(outJson), { recursive: true });
  writeFileSync(outJson, JSON.stringify(result, null, 2) + "\n");
  console.log(`bootstrap: ${result.accounts.created.length} steps done, ${result.accounts.skipped.length} already existed; public addresses in ${outJson}`);
}
