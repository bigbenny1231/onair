// Rehearsal only (room-rehearse branch), READ ONLY against REAL public devnet: what this branch's bootstrap --seed-markets would find there and what
// it would cost. Sends nothing. node services/indexer/src/devnet/rehearse-preflight.ts [out.json]
import { readFileSync, writeFileSync } from "node:fs";
import { address } from "@solana/kit";
import { base58Decode, OnairClient, type ProgramIds } from "../chain/onair-client.ts";
import {
  DEFAULT_ALLOWANCE_PTS, HOUSE_BOND_PTS, houseMarketKeys, marketIdFor, MIN_ORACLE_ALLOWANCE_PTS, MIN_TEMPO_ALLOWANCE_PTS, perpDelistable, PROFILE_SPACE, CLAIMS_PER_TX,
  SEED_HOUSE_MARKETS, vaultTopUp, wideCut, wideRoomPts, wideTimes, type SeedHouseMarket,
} from "./bootstrap-devnet.ts";
const b = JSON.parse(readFileSync(new URL("../../../../devnet/bootstrap.json", import.meta.url), "utf8"));
const pk = JSON.parse(readFileSync(new URL("../../../../devnet/pubkeys.json", import.meta.url), "utf8"));
const names = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"];
const client = new OnairClient({ rpcUrl: process.env.DEVNET_RPC ?? "https://api.devnet.solana.com", programIds: Object.fromEntries(names.map((n) => [n, pk[n]])) as ProgramIds, pollMs: 1000, rpcRetry: true });
const P = 1_000_000n;
const pts = (v: unknown) => Number(BigInt((v ?? 0) as string)) / 1e6;
const sol = async (a: string) => Number((await client.rpc.getBalance(address(a)).send()).value) / 1e9;
const has = async (a: string) => !!(await client.rpc.getAccountInfo(address(a), { encoding: "base64" }).send()).value;
const genesis = String(await client.rpc.getGenesisHash().send());
if (genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") throw new Error(`not devnet: ${genesis}`);
const now = await client.now();
const out: Record<string, unknown> = { at: new Date(now * 1000).toISOString(), deployer: await sol(pk.deployer), keeper: await sol(b.keeper), house: await sol(b.house) };
// the repo variable DEVNET_ALLOWANCE_PTS (if any) as the workflow passes it, with the floors the bootstrap applies
const override = process.env.DEVNET_ALLOWANCE_PTS ? Object.fromEntries(Object.entries(JSON.parse(process.env.DEVNET_ALLOWANCE_PTS) as Record<string, number>).map(([k, v]) => [k, BigInt(v)])) : {};
const caps = { ...DEFAULT_ALLOWANCE_PTS, ...override };
if (caps.oracle! < MIN_ORACLE_ALLOWANCE_PTS) caps.oracle = MIN_ORACLE_ALLOWANCE_PTS;
if (caps.tempo! < MIN_TEMPO_ALLOWANCE_PTS) caps.tempo = MIN_TEMPO_ALLOWANCE_PTS;
out.allowanceVariable = process.env.DEVNET_ALLOWANCE_PTS || "(unset)";
let claimPts = 0n;
const proposals: string[] = [];
for (const vid of ["oracle", "tempo"] as const) {
  const a = await client.account<any>("quorum_vaults", b.allowances[vid].address, "Allowance");
  const v = await client.account<any>("quorum_vaults", b.vaults[vid], "Vault");
  const nav = ["free", "reserved", "outstanding", "deployed"].reduce((n, k) => n + BigInt(v[k] ?? 0), 0n);
  const add = vaultTopUp(b.seeded, vid, b.vaults[vid], nav, caps[vid]! * P);
  claimPts += add;
  if (BigInt(a.max_per_draw) < caps[vid]! * P || BigInt(a.max_outstanding) < caps[vid]! * P) proposals.push(vid);
  out[vid] = { allowanceNow: { max_per_draw: pts(a.max_per_draw), max_outstanding: pts(a.max_outstanding), outstanding: pts(a.outstanding) }, vaultNow: { free: pts(v.free), nav: Number(nav) / 1e6 }, capAfter: Number(caps[vid]), depositPts: Number(add) / 1e6 };
}
const c = await client.account<any>("onair_core", b.houseCreator, "Creator");
const bond = BigInt(c.bond[0]);
const bondAdd = HOUSE_BOND_PTS * P > bond ? HOUSE_BOND_PTS * P - bond : 0n;
claimPts += bondAdd;
out.houseBond = { now: pts(bond), exposureNow: pts(c.exposure[0]), after: Number(HOUSE_BOND_PTS), addPts: Number(bondAdd) / 1e6 };
const markets: unknown[] = [];
const traded: string[] = [];
let newMarkets = 0, newPerps = 0, delists = 0;
for (const m of SEED_HOUSE_MARKETS as readonly SeedHouseMarket[]) {
  const id = marketIdFor(b.house, m.salt);
  const k = await houseMarketKeys(client, id);
  const [pmTaken, linked] = [await has(k.pmMarket), await has(k.link)];
  if (pmTaken && !linked) throw new Error(`pm-AMM market id ${id} for ${m.slug} is already used on devnet by something else`);
  const perp = await client.pda("onair_perps", ["perp", base58Decode(k.link)]);
  const pm = await client.account<any>("onair_perps", perp, "PerpMarket");
  const row: Record<string, unknown> = { slug: m.slug, room: m.room, id: String(id), marketOnChain: linked, perp: m.perpSym, perpOnChain: !!pm, streamOk: !!b.houseStreams[m.room] };
  if (pm) Object.assign(row, { perpPositionsEver: Number(pm.next_position_id), perpOpen: Number(pm.open_positions), perpFeesPts: pts(pm.fees_collected), oiCapPts: pts(pm.oi_cap), oiPts: pts(BigInt(pm.oi_long) + BigInt(pm.oi_short)), cut: new Date(Number(pm.cut_ts) * 1000).toISOString(), delistable: perpDelistable(pm) });
  if (m.retired) {
    if (pm && !perpDelistable(pm)) { traded.push(m.perpSym); row.plan = "keep on chain, hide from the catalog (traded: delist_market refuses it)"; }
    else if (pm) { delists++; row.plan = "delist (never traded)"; }
    else row.plan = linked ? "perp already gone" : "not on devnet: nothing";
  } else if (m.wide) {
    if (!linked) newMarkets++;
    if (!pm) newPerps++;
    const t = linked ? { endTs: Number((await client.account<any>("onair_markets", k.link, "MarketLink")).end_ts), cutTs: 0 } : wideTimes(now);
    const cut = wideCut(now, t.endTs);
    row.plan = linked ? (pm ? "exists" : "list the perp") : "open the market and list the perp";
    row.closes = new Date(t.endTs * 1000).toISOString();
    row.perpCut = new Date(cut * 1000).toISOString();
    row.roomPerSidePtsEstimate = pm ? pts(pm.oi_cap) : wideRoomPts(Number(m.liquidity / P), now, t.endTs, cut);
  } else row.plan = linked ? "exists" : "open (s8)";
  markets.push(row);
}
out.markets = markets;
out.tradedRetiredPerps = traded;
// SOL: each daily claim leaves the claimer's Profile rent and a share of the fees; the claimer's token account is closed back. A new market and perp:
// the rent of pm-AMM's market, mints, metadata, vault and LP position, the MarketLink, its stage and authority, the perp and its escrow (measured on the
// rehearsal's local copy: see its "run 2 cost" line). A delist returns the perp's and escrow's rent to the house wallet. Proposals: two signatures each.
const rent = async (n: number) => Number(await client.rpc.getMinimumBalanceForRentExemption(BigInt(n)).send()) / 1e9;
const claims = Number((claimPts + 1000n * P - 1n) / (1000n * P));
const perClaim = (await rent(PROFILE_SPACE)) + (5_000 * (1 + CLAIMS_PER_TX) / CLAIMS_PER_TX) / 1e9;
const perMarket = Number(process.env.MARKET_AND_PERP_SOL ?? "0.2");
out.estimate = {
  dailyClaims: claims, claimPts: Number(claimPts) / 1e6, perClaimSol: Math.round(perClaim * 1e6) / 1e6, allowanceProposals: proposals,
  newMarkets, newPerps, delists, perMarketAndPerpSol: perMarket,
  deployerSol: Math.round((claims * perClaim + newMarkets * perMarket + proposals.length * 0.01) * 1000) / 1000,
};
console.log(JSON.stringify(out, null, 2));
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(out, null, 2));
