/**
 * Rehearsal only (room-rehearse branch). REHEARSE_BOOT=<bootstrap.json>.
 *   MIRROR=<syms>: before this branch's bootstrap, a wallet opens and closes a small position on each named retired perp, so the local copy carries
 *                  the same trading history as real devnet (the read-only preflight names them): delist_market must then refuse those.
 *   otherwise:     a fresh wallet opens a long AND a short far larger than the old 50-point room on each wide-room perp, closes both, and buys YES on
 *                  each wide-room market.
 */
import { generateKeyPairSigner, lamports, createSolanaRpc, type Address, type KeyPairSigner } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Onair, actions, oiRoom } from "../src/index";

const RPC = process.env.REHEARSE_RPC ?? "http://127.0.0.1:8899";
const boot = process.env.REHEARSE_BOOT ? JSON.parse(readFileSync(process.env.REHEARSE_BOOT, "utf8")) : undefined;
const mirror = (process.env.MIRROR ?? "").split(",").filter(Boolean);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = 1_000_000n;

async function wallet(o: Onair): Promise<KeyPairSigner> {
  const rpc = createSolanaRpc(RPC);
  const t = await generateKeyPairSigner();
  await rpc.requestAirdrop(t.address, lamports(2_000_000_000n)).send();
  for (let i = 0; i < 60 && (await rpc.getBalance(t.address).send()).value === 0n; i++) await sleep(500);
  await o.send([await actions.core.claimDailyIx(t)], t);
  return t;
}
/** The keeper is not running here: poke all of them through the 15 s warm-up in one transaction, as it does. */
async function warm(o: Onair, t: KeyPairSigner, perps: Address[]) {
  const t0 = BigInt(await o.now());
  while (BigInt(await o.now()) < t0 + 18n) { await o.send(await Promise.all(perps.map((a) => actions.trade.pokeMarkIx(o.read, a))), t); await sleep(3000); }
}
async function openClose(o: Onair, t: KeyPairSigner, perps: Address[], perp: Address, side: "LONG" | "SHORT", collateral: bigint, leverage: number) {
  const open = await actions.trade.openPerpIxs(o.read, { owner: t, perpMarket: perp, side, collateral, leverage });
  const ot = await o.send([...(await Promise.all(perps.map((a) => actions.trade.pokeMarkIx(o.read, a)))), ...open.ixs], t, { computeUnits: 800_000 });
  expect(ot.events.map((e: { name: string }) => e.name)).toContain("PositionOpened");
  return open.position;
}
async function close(o: Onair, t: KeyPairSigner, perp: Address, position: Address) {
  const ct = await o.send([await actions.trade.pokeMarkIx(o.read, perp), ...(await actions.trade.closePerpIx(o.read, { owner: t, position }))], t, { computeUnits: 600_000 });
  expect(ct.events.map((e: { name: string }) => e.name)).toContain("PositionClosed");
}

describe.skipIf(!boot || !mirror.length)("mirror real devnet's trading history on the retired perps", () => {
  it("opens and closes a small position on each", async () => {
    const o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    const perps = mirror.map((sym) => boot.seeded.perps.find((p: { sym: string }) => p.sym === sym)?.address as Address);
    for (const a of perps) expect(a).toBeTruthy();
    const t = await wallet(o);
    await warm(o, t, perps);
    for (const perp of perps) await close(o, t, perp, await openClose(o, t, perps, perp, "LONG", 5n * P, 2));
    for (const [i, perp] of perps.entries()) console.log(JSON.stringify({ mirrored: mirror[i], positionsEver: Number((await o.read.perpMarket(perp))!.nextPositionId) }));
  }, 300_000);
});

describe.skipIf(!boot || mirror.length > 0)("the wide-room perps and markets, traded by a fresh wallet", () => {
  it("opens a long and a short of 450 PTS each on every wide-room perp (the old room was 50), closes both, and buys YES on every wide-room market", async () => {
    const o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    const pairs = [["s10", "BOTS-DEC"], ["e2", "CHESS-DEC"], ["h2", "HILO-DEC"]].map(([slug, sym]) => ({
      m: boot.seeded.markets.find((m: { slug: string }) => m.slug === slug), p: boot.seeded.perps.find((p: { sym: string }) => p.sym === sym),
    }));
    for (const x of pairs) expect(x.m && x.p).toBeTruthy();
    const now = BigInt(await o.now());
    for (const { m, p } of pairs) {
      const pm = (await o.read.perpMarket(p.address as Address))!;
      const link = (await o.read.marketLink(m.link as Address))!;
      const room = oiRoom(pm, 500_000n);
      console.log(JSON.stringify({ [m.slug]: { perp: p.sym, closes: new Date(Number(link.endTs) * 1000).toISOString(), tradingStops: new Date(Number(pm.cutTs) * 1000).toISOString(), roomPerSidePts: Number(room.long.cap) / 1e6, q: m.question } }));
      expect(room.long.cap).toBeGreaterThanOrEqual(480n * P);
      expect(room.short.cap).toBeGreaterThanOrEqual(480n * P);
    }
    const t = await wallet(o);
    const perps = pairs.map((x) => x.p.address as Address);
    await warm(o, t, perps);
    for (const { m, p } of pairs) {
      const perp = p.address as Address;
      // 150 PTS at 3x = 450 PTS of notional on each side at once: nine times the old room, both sides open together
      const long = await openClose(o, t, perps, perp, "LONG", 150n * P, 3);
      const short = await openClose(o, t, perps, perp, "SHORT", 150n * P, 3);
      const pm = (await o.read.perpMarket(perp))!;
      console.log(JSON.stringify({ open: { perp: p.sym, oiLongPts: Number(pm.oiLong) / 1e6, oiShortPts: Number(pm.oiShort) / 1e6, reservedPts: Number(pm.totalReserved) / 1e6 } }));
      expect(pm.oiLong).toBeGreaterThanOrEqual(450n * P);
      expect(pm.oiShort).toBeGreaterThanOrEqual(450n * P);
      await close(o, t, perp, long);
      await close(o, t, perp, short);
      await o.send(await actions.trade.marketBuyIxs(o.read, { trader: t, link: m.link as Address, side: "YES", amount: 20_000_000n }), t, { computeUnits: 1_000_000 });
      console.log(JSON.stringify({ traded: { market: m.slug, perp: p.sym, longAndShortNotionalPts: 450, yesPts: 20 } }));
    }
  }, 500_000);
});
