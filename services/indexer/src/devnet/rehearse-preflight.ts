// Rehearsal only, read only: what the new bootstrap would find and need on REAL public devnet. node services/indexer/src/devnet/rehearse-preflight.ts
import { readFileSync } from "node:fs";
import { address } from "@solana/kit";
import { OnairClient, type ProgramIds } from "../chain/onair-client.ts";
import { houseMarketKeys, marketIdFor, SEED_HOUSE_MARKETS, DEFAULT_ALLOWANCE_PTS, HOUSE_BOND_PTS, vaultTopUp } from "./bootstrap-devnet.ts";
const b = JSON.parse(readFileSync(new URL("../../../../devnet/bootstrap.json", import.meta.url), "utf8"));
const pk = JSON.parse(readFileSync(new URL("../../../../devnet/pubkeys.json", import.meta.url), "utf8"));
const names = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"];
const client = new OnairClient({ rpcUrl: process.env.DEVNET_RPC ?? "https://api.devnet.solana.com", programIds: Object.fromEntries(names.map((n) => [n, pk[n]])) as ProgramIds, pollMs: 1000, rpcRetry: true });
const P = 1_000_000n;
const sol = async (a: string) => Number((await client.rpc.getBalance(address(a)).send()).value) / 1e9;
const has = async (a: string) => !!(await client.rpc.getAccountInfo(address(a), { encoding: "base64" }).send()).value;
const out: Record<string, unknown> = { deployer: await sol(pk.deployer), keeper: await sol(b.keeper) };
let claims = 0;
const caps = DEFAULT_ALLOWANCE_PTS;
for (const vid of ["oracle", "tempo"] as const) {
  const a = await client.account<any>("quorum_vaults", b.allowances[vid].address, "Allowance");
  const v = await client.account<any>("quorum_vaults", b.vaults[vid], "Vault");
  const nav = ["free", "reserved", "outstanding", "deployed"].reduce((n, k) => n + BigInt(v[k] ?? 0), 0n);
  const add = vaultTopUp(b.seeded, vid, b.vaults[vid], nav, caps[vid] * P);
  claims += Number((add + 1000n * P - 1n) / (1000n * P));
  out[vid] = { allowanceNow: { max_per_draw: Number(a.max_per_draw) / 1e6, max_outstanding: Number(a.max_outstanding) / 1e6, outstanding: Number(a.outstanding) / 1e6 }, vaultNow: { free: Number(v.free) / 1e6, nav: Number(nav) / 1e6 }, cap: Number(caps[vid]), depositPts: Number(add) / 1e6 };
}
const c = await client.account<any>("onair_core", b.houseCreator, "Creator");
const bond = BigInt(c.bond[0]);
const bondAdd = HOUSE_BOND_PTS * P > bond ? HOUSE_BOND_PTS * P - bond : 0n;
claims += Number((bondAdd + 1000n * P - 1n) / (1000n * P));
out.houseBond = { now: Number(bond) / 1e6, exposureNow: Number(BigInt(c.exposure[0])) / 1e6, target: Number(HOUSE_BOND_PTS), addPts: Number(bondAdd) / 1e6 };
const markets = [];
let newMarkets = 0;
for (const m of SEED_HOUSE_MARKETS) {
  const id = marketIdFor(b.house, m.salt);
  const k = await houseMarketKeys(client, id);
  const [pmTaken, linked] = [await has(k.pmMarket), await has(k.link)];
  if (pmTaken && !linked) throw new Error(`pm-AMM market id ${id} for ${m.slug} is already used on devnet by something else`);
  if (!linked) newMarkets++;
  markets.push({ slug: m.slug, room: m.room, id: String(id), exists: linked, streamOk: !!b.houseStreams[m.room] });
}
out.markets = markets;
out.estimate = { dailyClaims: claims, deployerSol: Math.round((claims * 0.03 + newMarkets * 0.4) * 100) / 100 };
console.log(JSON.stringify(out, null, 2));
