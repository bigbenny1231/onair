/**
 * End-to-end test only (.github/workflows/e2e.yml): opens a SECOND, short house market on the botball house stream of a LOCAL validator that
 * bootstrap-devnet.ts --seed-markets set up, so one e2e run can watch the house runner's market resolver (services/house-runner/src/market-resolver.ts)
 * write its verdict and the keeper resolve the market. The seeded market ends 5 days out; this one ends E2E_MARKET_SECS (default 360) after it is
 * created (onair_markets refuses an end less than MIN_DURATION_SECS = 300 s away). Same code path as the seeded market (openHouseMarket:
 * create_market + the Oracle vault's deposit_liquidity in one transaction), E2E_MARKET_PTS (default 100) points of liquidity, the seeded market's rule.
 *
 * Refuses anything but a 127.0.0.1 / localhost RPC whose genesis is neither devnet's nor mainnet's. Idempotent: a market already open under the
 * same id is reported, not created again.
 *
 * Environment (the same names bootstrap-devnet.ts reads, plus three):
 *   DEVNET_RPC_URL            default http://127.0.0.1:8899
 *   DEVNET_DEPLOYER_KEYPAIR   the deployer keypair (core admin: funds the Oracle deposit and the lookup table)
 *   DEVNET_PUBKEYS            program ids ({program: id})
 *   BOOTSTRAP_KEYS_DIR        the ops key directory bootstrap-devnet.ts wrote (house.json signs create_market)
 *   BOOTSTRAP_JSON            the bootstrap output (house, houseCreator, houseStreams.botball, vaults.oracle, accounts.config.ptsMint)
 *   E2E_MARKET_OUT            where to write the public record (link, pmMarket, stream, endTs, rule, ...); default: stdout only
 *   E2E_MARKET_SECS           seconds from now to the market's end (default 360, at least 330)
 *   E2E_MARKET_PTS            liquidity in points (default 100)
 * Prints E2E_MARKET_RULE=<link>:<ruleId> (what HOUSE_MARKET_RULES takes) on its last line.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { address, AccountRole, createKeyPairSignerFromBytes, type Instruction } from "@solana/kit";
import { OnairClient, SYSTEM_PROGRAM, u64le, type ProgramIds } from "../chain/onair-client.ts";
import { PTS } from "../dev/local.ts";
import { SEED } from "../dev/seed.ts";
import { DEVNET_GENESIS, e2eMarketIdFor, houseMarketKeys, MAINNET_GENESIS, openHouseMarket } from "./bootstrap-devnet.ts";

const PROGRAMS = ["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"] as const;
const LAMPORTS = 1_000_000_000;
const must = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
const keypair = async (path: string) => createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")) as number[]), true);
const log = (s: string) => console.log(`e2e-house-market: ${s}`);

const rpcUrl = process.env.DEVNET_RPC_URL ?? "http://127.0.0.1:8899";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(rpcUrl)) throw new Error(`refusing: ${rpcUrl} is not a local validator (this script is for the e2e run only)`);
const secs = Number(process.env.E2E_MARKET_SECS ?? 360);
if (!Number.isInteger(secs) || secs < 330 || secs > 86_400) throw new Error(`E2E_MARKET_SECS=${process.env.E2E_MARKET_SECS}: a whole number of seconds from 330 (onair_markets needs the end more than 300 s away) to 86400`);
const pts = BigInt(process.env.E2E_MARKET_PTS ?? 100);
if (pts < 1n || pts > 1_000n) throw new Error(`E2E_MARKET_PTS=${process.env.E2E_MARKET_PTS}: 1 to 1000 points`);

const boot = JSON.parse(readFileSync(must("BOOTSTRAP_JSON"), "utf8")) as {
  house?: string; houseCreator?: string; houseStreams?: Record<string, string>; vaults?: Record<string, string>; accounts?: { config?: Record<string, string> };
};
const pubkeys = JSON.parse(readFileSync(must("DEVNET_PUBKEYS"), "utf8")) as Record<string, string>;
const programIds = Object.fromEntries(PROGRAMS.map((n) => [n, pubkeys[n]!])) as ProgramIds;
const client = new OnairClient({ rpcUrl, programIds });

const genesis = String(await client.rpc.getGenesisHash().send());
if (genesis === DEVNET_GENESIS || genesis === MAINNET_GENESIS) throw new Error(`refusing: RPC genesis ${genesis} is a public cluster's`);

const admin = await keypair(must("DEVNET_DEPLOYER_KEYPAIR"));
const house = await keypair(join(must("BOOTSTRAP_KEYS_DIR"), "house.json"));
if (boot.house && house.address !== boot.house) throw new Error(`the house key in BOOTSTRAP_KEYS_DIR is ${house.address}, the bootstrap output says ${boot.house}`);
const need = (v: string | undefined, what: string) => { if (!v) throw new Error(`the bootstrap output has no ${what}`); return v; };
const houseCreator = need(boot.houseCreator, "houseCreator");
const stream = need(boot.houseStreams?.botball, "houseStreams.botball");
const oracle = need(boot.vaults?.oracle, "vaults.oracle");
const ptsMint = need(boot.accounts?.config?.ptsMint, "accounts.config.ptsMint");

const marketId = e2eMarketIdFor(house.address);
const keys = await houseMarketKeys(client, marketId);
const has = async (a: string) => { const r = await client.fetchRaw(a); return !!r && r.data.length > 0; };
if (await has(keys.link)) {
  log(`market ${marketId} is already open at ${keys.link}; not created again`);
} else {
  if (await has(keys.pmMarket)) throw new Error(`pm-AMM market id ${marketId} (${keys.pmMarket}) is taken by something else`);
  // The house authority pays create_market's rent (pm-AMM market, two mints, the vault, two metadata accounts): keep it topped up on this throwaway chain.
  const bal = BigInt((await client.rpc.getBalance(address(house.address)).send()).value);
  const want = BigInt(LAMPORTS / 4);
  if (bal < want) {
    const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(want - bal), 4);
    await client.send([{ programAddress: SYSTEM_PROGRAM, accounts: [{ address: admin.address, role: AccountRole.WRITABLE_SIGNER, signer: admin }, { address: address(house.address), role: AccountRole.WRITABLE }], data } as Instruction], { payer: admin });
  }
  const endTs = (await client.now()) + secs;
  await openHouseMarket(client, { admin, house, houseCreator, stream, oracle, ptsMint, marketId, endTs, name: "E2E short market", segment: 90, liquidity: pts * PTS });
  log(`opened market ${marketId} at ${keys.link}: ${pts} PTS of liquidity, ends at ${endTs} (${secs} s from now)`);
}
const l = await client.account<{ end_ts: string | number | bigint; stream: string; status: number }>("onair_markets", keys.link, "MarketLink");
if (!l) throw new Error(`MarketLink ${keys.link} is not on chain after the send`);
const out = {
  id: String(marketId), link: keys.link, pmMarket: keys.pmMarket, yesMint: keys.yesMint, noMint: keys.noMint, stream: String(l.stream), endTs: Number(l.end_ts),
  createdAt: Math.floor(Date.now() / 1000), liquidityPts: Number(pts), rule: { ...SEED.rule },
};
if (out.stream !== stream) throw new Error(`MarketLink ${keys.link} is on stream ${out.stream}, not botball's ${stream}`);
const json = JSON.stringify(out, null, 2);
if (process.env.E2E_MARKET_OUT) writeFileSync(process.env.E2E_MARKET_OUT, json + "\n");
console.log(json);
console.log(`E2E_MARKET_RULE=${keys.link}:${SEED.rule.id}`);
