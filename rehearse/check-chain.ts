// Rehearsal only: reads what the new bootstrap left on the local chain. node rehearse/check-chain.ts <bootstrap.json> <pubkeys.json>
import { readFileSync } from "node:fs";
import { OnairClient, type ProgramIds } from "../services/indexer/src/chain/onair-client.ts";
const b = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const pk = JSON.parse(readFileSync(process.argv[3]!, "utf8"));
const names = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"];
const client = new OnairClient({ rpcUrl: "http://127.0.0.1:8899", programIds: Object.fromEntries(names.map((n) => [n, pk[n]])) as ProgramIds });
const P = 1_000_000n;
const fails: string[] = [];
const must = (ok: unknown, what: string, got?: unknown) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}${got === undefined ? "" : `: ${JSON.stringify(got, (_, v) => typeof v === "bigint" ? v.toString() : v)}`}`); if (!ok) fails.push(what); };
const big = (v: unknown) => BigInt(v as string);
const s = b.seeded;
must(s.markets?.length === 4 && s.perps?.length === 4, "bootstrap.json lists four markets and four perps", { markets: s.markets?.map((m: any) => m.slug), perps: s.perps?.map((p: any) => p.sym) });
must(s.market?.link === s.markets?.[0]?.link && s.perp?.address === s.perps?.[0]?.address, "seeded.market / seeded.perp stay the first (s8) for older readers");
for (const [vid, cap, out] of [["oracle", 13_500n, 13_000n], ["tempo", 3_000n, undefined]] as const) {
  const a = await client.account<any>("quorum_vaults", b.allowances[vid].address, "Allowance");
  must(big(a.max_per_draw) === cap * P && big(a.max_outstanding) === cap * P, `${vid} allowance raised to ${cap} PTS`, { max_per_draw: a.max_per_draw, max_outstanding: a.max_outstanding, outstanding: a.outstanding });
  if (out !== undefined) must(big(a.outstanding) === out * P, `${vid} outstanding = both markets' liquidity (${out} PTS)`, a.outstanding);
  const v = await client.account<any>("quorum_vaults", b.vaults[vid], "Vault");
  const nav = ["free", "reserved", "outstanding", "deployed"].reduce((n, k) => n + big(v[k] ?? 0), 0n);
  must(nav === cap * P, `${vid} vault holds ${cap} PTS (topped up by the raise)`, { free: v.free, outstanding: v.outstanding, reserved: v.reserved, deployed: v.deployed });
}
const c = await client.account<any>("onair_core", b.houseCreator, "Creator");
must(big(c.bond[0]) === 32_000n * P, "house Play bond 32,000 PTS", { bond: c.bond, exposure: c.exposure });
for (const m of s.markets) {
  const l = await client.account<any>("onair_markets", m.link, "MarketLink");
  must(!!l && Number(l.status) === 0 && l.stream === m.stream && b.houseStreams[{ s8: "botball", s9: "botball", e1: "engine-room", h1: "hilo" }[m.slug as string]!] === m.stream, `market ${m.slug} open on chain, on its room's stream`, { end: new Date(Number(l?.end_ts) * 1000).toISOString(), lp: l?.lp_deposited, q: m.question });
}
for (const p of s.perps) {
  const pm = await client.account<any>("onair_perps", p.address, "PerpMarket");
  must(!!pm, `perp ${p.sym} on chain`, { cut: new Date(Number(pm?.cut_ts) * 1000).toISOString(), oi_cap: pm?.oi_cap, market: p.market });
}
must(JSON.stringify(s.markets.map((m: any) => m.rule.id)) === JSON.stringify(["botball.blue-leads-at-end.v1", "botball.blue-leads-at-end.v1", "engine-room.white-better-at-end.v1", "hilo.last-question-yes-at-end.v1"]), "each market carries its room's rule");
if (fails.length) { console.log(`${fails.length} FAILED`); process.exit(1); }
