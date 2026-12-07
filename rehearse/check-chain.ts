// Rehearsal only (room-rehearse): reads what this branch's bootstrap left on the local copy. TRADED=<syms> are the retired perps traded on real devnet
// (mirrored on the copy before the run): they must stay on chain, hidden; the others must be delisted. node rehearse/check-chain.ts <bootstrap.json> <pubkeys.json>
import { readFileSync } from "node:fs";
import { OnairClient, type ProgramIds } from "../services/indexer/src/chain/onair-client.ts";
import { WIDE_CUT_TS, WIDE_END_TS } from "../services/indexer/src/devnet/bootstrap-devnet.ts";
const b = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
const pk = JSON.parse(readFileSync(process.argv[3]!, "utf8"));
const traded = new Set((process.env.TRADED ?? "").split(",").filter(Boolean));
const names = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"];
const client = new OnairClient({ rpcUrl: "http://127.0.0.1:8899", programIds: Object.fromEntries(names.map((n) => [n, pk[n]])) as ProgramIds });
const P = 1_000_000n;
const fails: string[] = [];
const must = (ok: unknown, what: string, got?: unknown) => { console.log(`${ok ? "PASS" : "FAIL"} ${what}${got === undefined ? "" : `: ${JSON.stringify(got, (_, v) => typeof v === "bigint" ? v.toString() : v)}`}`); if (!ok) fails.push(what); };
const big = (v: unknown) => BigInt(v as string);
const s = b.seeded;
const room: Record<string, string> = { s8: "botball", s9: "botball", s10: "botball", e1: "engine-room", e2: "engine-room", h1: "hilo", h2: "hilo" };
must(JSON.stringify(s.markets?.map((m: any) => `${m.slug}${m.hidden ? "(hidden)" : ""}`)) === JSON.stringify(["s8", "s9(hidden)", "e1(hidden)", "h1(hidden)", "s10", "e2", "h2"]), "bootstrap.json: s8, the three retired markets hidden, the three wide rooms", s.markets?.map((m: any) => [m.slug, m.hidden]));
must(JSON.stringify(s.perps?.map((p: any) => p.sym)) === JSON.stringify(["BOTS-SWEEP", "BOTS-3WK", "CHESS-3WK", "HILO-3WK", "BOTS-DEC", "CHESS-DEC", "HILO-DEC"]), "bootstrap.json lists the seven perps", s.perps?.map((p: any) => [p.sym, p.hidden, p.delisted]));
must(s.market?.link === s.markets?.[0]?.link && s.perp?.address === s.perps?.[0]?.address, "seeded.market / seeded.perp stay the first (s8) for older readers");
for (const [vid, cap, out] of [["oracle", 103_500n, 103_000n], ["tempo", 6_000n, undefined]] as const) {
  const a = await client.account<any>("quorum_vaults", b.allowances[vid].address, "Allowance");
  must(big(a.max_per_draw) === cap * P && big(a.max_outstanding) === cap * P, `${vid} allowance raised to ${cap} PTS`, { max_per_draw: a.max_per_draw, max_outstanding: a.max_outstanding, outstanding: a.outstanding });
  if (out !== undefined) must(big(a.outstanding) === out * P, `${vid} outstanding = all seven markets' liquidity (${out} PTS)`, a.outstanding);
  const v = await client.account<any>("quorum_vaults", b.vaults[vid], "Vault");
  const nav = ["free", "reserved", "outstanding", "deployed"].reduce((n, k) => n + big(v[k] ?? 0), 0n);
  must(nav >= cap * P && nav < (cap + 100n) * P, `${vid} vault holds about ${cap} PTS (topped up by the raise)`, { free: v.free, outstanding: v.outstanding, reserved: v.reserved, deployed: v.deployed });
}
const c = await client.account<any>("onair_core", b.houseCreator, "Creator");
must(big(c.bond[0]) === 160_000n * P, "house Play bond 160,000 PTS", { bond: c.bond, exposure: c.exposure });
must(big(c.exposure[0]) <= 160_000n * P * 8n / 10n * 9n / 10n - 12_000n * P, "three calls of 4,000 PTS still fit under the house's exposure cap less its reserve", c.exposure);
for (const m of s.markets) {
  const l = await client.account<any>("onair_markets", m.link, "MarketLink");
  must(!!l && Number(l.status) === 0 && l.stream === m.stream && b.houseStreams[room[m.slug]!] === m.stream, `market ${m.slug} open on chain, on its room's stream`, { end: new Date(Number(l?.end_ts) * 1000).toISOString(), lp: l?.lp_deposited, q: m.question });
  if (["s10", "e2", "h2"].includes(m.slug)) must(Number(l.end_ts) === WIDE_END_TS && big(l.lp_deposited) === 30_000n * P && m.endTs === WIDE_END_TS, `wide market ${m.slug} closes 27 Dec 16:00 UTC with 30,000 PTS`, { end: l.end_ts, lp: l.lp_deposited });
}
for (const p of s.perps) {
  const pm = await client.account<any>("onair_perps", p.address, "PerpMarket");
  if (["BOTS-3WK", "CHESS-3WK", "HILO-3WK"].includes(p.sym)) {
    if (traded.has(p.sym)) must(!!pm && p.hidden === true && !p.delisted, `retired ${p.sym} was traded: kept on chain, hidden`, { positions: pm?.next_position_id, fees: pm?.fees_collected });
    else must(!pm && p.hidden === true && p.delisted === true, `retired ${p.sym} never traded: delisted`, { onChain: !!pm });
    continue;
  }
  must(!!pm, `perp ${p.sym} on chain`, { cut: new Date(Number(pm?.cut_ts) * 1000).toISOString(), oiCapPts: Number(big(pm?.oi_cap ?? 0)) / 1e6 });
  if (p.sym.endsWith("-DEC")) must(Number(pm.cut_ts) === WIDE_CUT_TS && big(pm.oi_cap) >= 480n * P, `${p.sym}: trading until 18 Dec 00:00 UTC, room at least 480 PTS per side (old: 50)`, { cut: pm.cut_ts, oiCapPts: Number(big(pm.oi_cap)) / 1e6 });
}
const rules = s.markets.map((m: any) => m.rule.id);
must(JSON.stringify(rules) === JSON.stringify(["botball.blue-leads-at-end.v1", "botball.blue-leads-at-end.v1", "engine-room.white-better-at-end.v1", "hilo.last-question-yes-at-end.v1", "botball.blue-leads-at-end.v1", "engine-room.white-better-at-end.v1", "hilo.last-question-yes-at-end.v1"]), "each market carries its room's rule (the retired ones keep theirs: they are still decided)", rules);
if (fails.length) { console.log(`${fails.length} FAILED`); process.exit(1); }
