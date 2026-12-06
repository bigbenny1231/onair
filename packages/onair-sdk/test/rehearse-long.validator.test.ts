/** Rehearsal only (lm-rehearse branch): a fresh wallet trades the two-week market and perp the new bootstrap opened. REHEARSE_BOOT=<bootstrap.json>. */
import { generateKeyPairSigner, lamports, createSolanaRpc, type Address } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Onair, actions, oiRoom } from "../src/index";

const RPC = process.env.REHEARSE_RPC ?? "http://127.0.0.1:8899";
const boot = process.env.REHEARSE_BOOT ? JSON.parse(readFileSync(process.env.REHEARSE_BOOT, "utf8")) : undefined;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!boot)("three-week markets and perps in every room, traded by a fresh wallet", () => {
  it("opens and closes a position on each new perp and buys YES on each new market", async () => {
    const o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    const rpc = createSolanaRpc(RPC);
    const pairs = [["s9", "BOTS-3WK"], ["e1", "CHESS-3WK"], ["h1", "HILO-3WK"]].map(([slug, sym]) => ({
      m: boot.seeded.markets.find((m: { slug: string }) => m.slug === slug), p: boot.seeded.perps.find((p: { sym: string }) => p.sym === sym),
    }));
    for (const x of pairs) expect(x.m && x.p).toBeTruthy();
    const now = BigInt(await o.now());
    for (const { m, p } of pairs) {
      const pm = (await o.read.perpMarket(p.address as Address))!;
      const link = (await o.read.marketLink(m.link as Address))!;
      console.log(JSON.stringify({ [m.slug]: { perp: p.sym, endInDays: Number(link.endTs - now) / 86400, cutInDays: Number(pm.cutTs - now) / 86400, roomLongPts: Number(oiRoom(pm, 500_000n).long.cap) / 1e6, q: m.question } }));
      expect(Number(link.endTs - now)).toBeGreaterThan(20.9 * 86400);
      expect(Number(pm.cutTs - now)).toBeGreaterThan(15 * 86400);
    }

    const t = await generateKeyPairSigner();
    await rpc.requestAirdrop(t.address, lamports(2_000_000_000n)).send();
    for (let i = 0; i < 60 && (await rpc.getBalance(t.address).send()).value === 0n; i++) await sleep(500);
    await o.send([await actions.core.claimDailyIx(t)], t);

    // the keeper is not running here: poke all three through the 15 s warm-up in one transaction, as it now does
    const perps = pairs.map((x) => x.p.address as Address);
    const t0 = BigInt(await o.now());
    while (BigInt(await o.now()) < t0 + 18n) { await o.send(await Promise.all(perps.map((a) => actions.trade.pokeMarkIx(o.read, a))), t); await sleep(3000); }
    for (const { m, p } of pairs) {
      const perp = p.address as Address;
      const room = oiRoom((await o.read.perpMarket(perp))!, 500_000n);
      const coll = room.long.room / 6n;
      expect(coll).toBeGreaterThan(5_000_000n);
      const open = await actions.trade.openPerpIxs(o.read, { owner: t, perpMarket: perp, side: "LONG", collateral: coll, leverage: 3 });
      const ot = await o.send([...(await Promise.all(perps.map((a) => actions.trade.pokeMarkIx(o.read, a)))), ...open.ixs], t, { computeUnits: 800_000 });
      expect(ot.events.map((e: { name: string }) => e.name)).toContain("PositionOpened");
      const ct = await o.send([await actions.trade.pokeMarkIx(o.read, perp), ...(await actions.trade.closePerpIx(o.read, { owner: t, position: open.position }))], t, { computeUnits: 600_000 });
      expect(ct.events.map((e: { name: string }) => e.name)).toContain("PositionClosed");
      await o.send(await actions.trade.marketBuyIxs(o.read, { trader: t, link: m.link as Address, side: "YES", amount: 20_000_000n }), t, { computeUnits: 1_000_000 });
      console.log(JSON.stringify({ traded: { market: m.slug, perp: p.sym, perpCollateralPts: Number(coll) / 1e6, yesPts: 20 } }));
    }
  }, 400_000);
});
