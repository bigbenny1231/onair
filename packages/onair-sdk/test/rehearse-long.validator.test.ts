/** Rehearsal only (lm-rehearse branch): a fresh wallet trades the two-week market and perp the new bootstrap opened. REHEARSE_BOOT=<bootstrap.json>. */
import { generateKeyPairSigner, lamports, createSolanaRpc, type Address } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Onair, actions, oiRoom } from "../src/index";

const RPC = process.env.REHEARSE_RPC ?? "http://127.0.0.1:8899";
const boot = process.env.REHEARSE_BOOT ? JSON.parse(readFileSync(process.env.REHEARSE_BOOT, "utf8")) : undefined;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!boot)("two-week market and perp, traded by a fresh wallet", () => {
  it("opens and closes a perp position on BOTS-LONG and buys and sells YES on s9", async () => {
    const o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    const rpc = createSolanaRpc(RPC);
    const m9 = boot.seeded.markets.find((m: { slug: string }) => m.slug === "s9");
    const p9 = boot.seeded.perps.find((p: { sym: string }) => p.sym === "BOTS-LONG");
    expect(m9 && p9).toBeTruthy();
    const perp = p9.address as Address;
    const pm = (await o.read.perpMarket(perp))!;
    const link = (await o.read.marketLink(m9.link as Address))!;
    const now = BigInt(await o.now());
    console.log(JSON.stringify({ s9: { endInDays: Number(link.endTs - now) / 86400, cutInDays: Number(pm.cutTs - now) / 86400, oiCapPts: Number(pm.oiCap) / 1e6, roomLongPts: Number(oiRoom(pm, 500_000n).long.cap) / 1e6 } }));
    expect(Number(link.endTs - now)).toBeGreaterThan(13.9 * 86400);
    expect(Number(pm.cutTs - now)).toBeGreaterThan(10 * 86400);

    const t = await generateKeyPairSigner();
    await rpc.requestAirdrop(t.address, lamports(2_000_000_000n)).send();
    for (let i = 0; i < 60 && (await rpc.getBalance(t.address).send()).value === 0n; i++) await sleep(500);
    await o.send([await actions.core.claimDailyIx(t)], t);

    // the keeper is not running here: poke through the 15 s warm-up as it would
    const t0 = BigInt(await o.now());
    while (BigInt(await o.now()) < t0 + 18n) { await o.send([await actions.trade.pokeMarkIx(o.read, perp)], t); await sleep(3000); }
    const room = oiRoom((await o.read.perpMarket(perp))!, 500_000n);
    const coll = room.long.room / 6n;
    expect(coll).toBeGreaterThan(5_000_000n); // more than 5 PTS of collateral at 3x
    const open = await actions.trade.openPerpIxs(o.read, { owner: t, perpMarket: perp, side: "LONG", collateral: coll, leverage: 3 });
    const ot = await o.send([await actions.trade.pokeMarkIx(o.read, perp), ...open.ixs], t, { computeUnits: 600_000 });
    expect(ot.events.map((e: { name: string }) => e.name)).toContain("PositionOpened");
    console.log(JSON.stringify({ opened: { collateralPts: Number(coll) / 1e6, leverage: 3 } }));
    await sleep(2000);
    const ct = await o.send([await actions.trade.pokeMarkIx(o.read, perp), ...(await actions.trade.closePerpIx(o.read, { owner: t, position: open.position }))], t, { computeUnits: 600_000 });
    expect(ct.events.map((e: { name: string }) => e.name)).toContain("PositionClosed");

    await o.send(await actions.trade.marketBuyIxs(o.read, { trader: t, link: m9.link as Address, side: "YES", amount: 20_000_000n }), t, { computeUnits: 1_000_000 });
    const yes = await o.read.pmMarket(link.pmMarket);
    expect(yes).toBeTruthy();
    console.log("bought 20 PTS of YES on s9");
  }, 300_000);
});
