/**
 * Creator path rehearsal on a local validator that runs devnet's program binaries (CI: .github/workflows/devnet-rehearsal.yml, after the setup run).
 *
 * For each of TWO fresh creator wallets, the way the app does it:
 *   a. claim_daily (1,000 play points)
 *   b. register_creator with the feed key the proof worker derives for that wallet (services/proof-worker/src/feedkey.ts, the same module the worker's
 *      GET /studio/config?authority= uses; the throwaway "static" feed key stands in for the worker's first feed keypair)
 *   c. post_bond 1,000 pts (Play)
 *   d. create_stream (go live, on chain)
 *   e. launch a Show Coin through the real instructions: attest_screening signed by the setup run's throwaway screening key (this is the ONLY stubbed part:
 *      no AI gateway, no API key, no network), then register_coin, which opens the Meteora DBC pool.
 * And a negative control: two creators on the same static feed key still fail (the bug this path fixes), so the rehearsal proves the old behaviour is
 * what it replaces. Exits non-zero on the first failure; prints each step. Needs no secrets and spends no real SOL.
 *
 *   BOOTSTRAP_KEYS_DIR=<ops dir of the setup run> DEVNET_PUBKEYS=<pubkeys.json> DEVNET_RPC_URL=http://127.0.0.1:8899 node src/dev/creator-path-rehearsal.ts
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { address, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { base58Decode, OnairClient, TOKEN_PROGRAM, type ProgramIds } from "../chain/onair-client.ts";
import { claimDaily, airdrop, PTS } from "./local.ts";
import { FeedKeyDeriver } from "../../../proof-worker/src/feedkey.ts";

const must = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is required`); return v; };
const rpcUrl = process.env.DEVNET_RPC_URL ?? "http://127.0.0.1:8899";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(rpcUrl)) throw new Error("this rehearsal only runs against a local validator");
const pubkeys = JSON.parse(readFileSync(must("DEVNET_PUBKEYS"), "utf8")) as Record<string, string>;
const programIds = Object.fromEntries(["onair_core", "onair_proof", "quorum_vaults", "onair_markets", "onair_calls", "onair_perps", "onair_coins"].map((n) => [n, pubkeys[n]!])) as ProgramIds;
const client = new OnairClient({ rpcUrl, programIds });
const p = client.pdas;

let step = 0;
const ok = (s: string) => console.log(`creator-path: ${String(++step).padStart(2, "0")} ok   ${s}`);
const fail = (s: string): never => { console.error(`creator-path: FAIL ${s}`); process.exit(1); };
async function mustFail(what: string, re: RegExp, f: () => Promise<unknown>) {
  try { await f(); } catch (e) {
    const t = `${(e as Error).message} ${(e as { logs?: string[] }).logs?.join(" ") ?? ""}`;
    if (re.test(t)) { ok(`${what} fails as expected`); return; }
    fail(`${what} failed with an unexpected error: ${t.length > 900 ? `${t.slice(0, 300)} ... ${t.slice(-600)}` : t}`);
  }
  fail(`${what} should have failed`);
}
const sha256 = (b: Uint8Array | string) => new Uint8Array(createHash("sha256").update(b).digest());
const cmp = (a: Uint8Array, b: Uint8Array) => { for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! - b[i]!; return 0; };
const DBC = address("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN");

async function wallet(): Promise<KeyPairSigner> {
  const k = await generateKeyPairSigner(true);
  await airdrop(client, k.address, 2_000_000_000n);
  return k;
}
const creatorAccount = async (auth: string) => client.account<{ feed_key: string; bond: (bigint | string | number)[] }>("onair_core", await p.core.creator(auth), "Creator");

async function main() {
  // The worker's first static feed key: a throwaway seed, as the worker holds one in its keypair file.
  const staticSeed = Uint8Array.from(randomBytes(32));
  const deriver = new FeedKeyDeriver(staticSeed);
  const staticKey = await createKeyPairSignerFromPrivateKeyBytes(staticSeed);

  const screening = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(join(must("BOOTSTRAP_KEYS_DIR"), "screening.json"), "utf8")) as number[]), true);
  const ptsMint = await p.core.ptsMint();
  const cfgAddr = await client.pda("onair_coins", ["coins_config"]);
  const cfg = await client.account<{ dbc_config: string[]; quote_mint: string[]; screening_key: string }>("onair_coins", cfgAddr, "CoinsConfig");
  if (!cfg) return fail("onair_coins is not configured (did the setup run?)");
  if (cfg.screening_key !== screening.address) return fail("the screening key in the ops dir is not the one onair_coins was initialised with");
  ok("chain is set up (core, calls, coins config, screening key)");

  // Negative control: the old behaviour. The first creator takes the static key; the second can not.
  const old1 = await wallet(); const old2 = await wallet();
  await client.send([await client.ix("onair_core", "register_creator", { feed_key: staticKey.address }, { authority: old1 })]);
  ok(`first creator registered on the static feed key ${staticKey.address}`);
  await mustFail("a second creator on the same static feed key", /already in use|custom program error: 0x0|AccountAlreadyInUse|11111111111111111111111111111111 failed: invalid instruction data/i,
    async () => client.send([await client.ix("onair_core", "register_creator", { feed_key: staticKey.address }, { authority: old2 })]));

  const launched: string[] = [];
  for (const n of [1, 2]) {
    const tag = `creator ${n}`;
    const auth = await wallet();
    // a. play points
    const pts = await claimDaily(client, auth);
    const bal = await client.tokenBalance(pts);
    if (bal < 1_000n * PTS) return fail(`${tag}: claim_daily gave ${bal} base units, need 1,000 pts`);
    ok(`${tag} ${auth.address}: claim_daily gave ${bal / PTS} pts`);

    // b. register with the derived key (what GET /studio/config?authority= returns first)
    const derived = await deriver.addressFor(auth.address);
    if (derived === staticKey.address) return fail("the derived key equals the static key");
    await client.send([await client.ix("onair_core", "register_creator", { feed_key: derived }, { authority: auth })]);
    const c = await creatorAccount(auth.address);
    if (!c || c.feed_key !== derived) return fail(`${tag}: the Creator account does not carry the derived feed key`);
    ok(`${tag}: registered with derived feed key ${derived}`);
    // registering the same wallet again is a plain refusal (the app treats it as "already registered" and carries on)
    await mustFail(`${tag}: registering the same wallet twice`, /already in use|custom program error: 0x0|AccountAlreadyInUse|11111111111111111111111111111111 failed: invalid instruction data/i,
      async () => client.send([await client.ix("onair_core", "register_creator", { feed_key: derived }, { authority: auth })]));

    // c. the 1,000 pts Play bond
    await client.send([await client.ix("onair_core", "post_bond", { mode: 0, amount: 1_000n * PTS }, { authority: auth, from: pts, bond_vault: await p.core.bondVault(0) })]);
    const after = await creatorAccount(auth.address);
    if (!after || BigInt(after.bond[0] ?? 0) < 1_000n * PTS) return fail(`${tag}: the bond is not on the Creator account`);
    ok(`${tag}: posted a 1,000 pts play bond`);

    // d. go live on chain
    await client.send([await client.ix("onair_calls", "create_stream", { id: 0n, mode: 0, coin_mint: null, label: "" }, { authority: auth, treasury: await p.calls.treasury(0) })]);
    ok(`${tag}: stream created`);

    // e. Show Coin: the screening attestation is the stub (throwaway key, no gateway); everything else is the launch path
    const baseMint = await generateKeyPairSigner(true);
    const name = `Rehearsal ${n}`; const symbol = `RH${n}`; const uri = "";
    const metaHash = sha256(Buffer.concat([Buffer.from(name), Buffer.from([0]), Buffer.from(symbol), Buffer.from([0]), Buffer.from(uri)]));
    const contentHash = sha256(`creator-path rehearsal ${n}`);
    await client.send([await client.ix("onair_coins", "attest_screening", {
      base_mint: baseMint.address, creator: auth.address, approved: true, risk_flags: 0, meta_hash: [...metaHash], rationale_hash: [...sha256("stubbed screening")], ttl_secs: 3600n, content_hash: [...contentHash],
    }, { screener: screening })]);
    ok(`${tag}: screening attested (stub, signed by the throwaway screening key)`);
    const playConfig = cfg.dbc_config[0]!;
    const [hi, lo] = cmp(base58Decode(baseMint.address), base58Decode(ptsMint)) > 0 ? [baseMint.address, ptsMint] : [ptsMint, baseMint.address];
    const pool = await client.pda(DBC, ["pool", base58Decode(playConfig), base58Decode(hi), base58Decode(lo)]);
    await client.send([await client.ix("onair_coins", "register_coin", { mode: 0, name, symbol, uri, content_hash: [...contentHash] }, {
      creator: auth, base_mint: baseMint, quote_mint: ptsMint, dbc_config: playConfig, pool,
      base_vault: await client.pda(DBC, ["token_vault", base58Decode(baseMint.address), base58Decode(pool)]),
      quote_vault: await client.pda(DBC, ["token_vault", base58Decode(ptsMint), base58Decode(pool)]), quote_token_program: TOKEN_PROGRAM,
    })], { computeUnits: 600_000 });
    const coin = await client.pda("onair_coins", ["coin", base58Decode(baseMint.address)]);
    if (!(await client.fetchRaw(coin))) return fail(`${tag}: the Coin account is missing after register_coin`);
    if (!(await client.fetchRaw(pool))) return fail(`${tag}: the DBC pool is missing after register_coin`);
    ok(`${tag}: Show Coin ${symbol} launched (coin ${coin}, DBC pool ${pool})`);
    launched.push(symbol);
  }
  console.log(`creator-path: PASS two creators registered on derived feed keys, bonded, went live and launched ${launched.join(", ")}`);
}

main().catch((e) => { console.error(`creator-path: FAIL ${(e as Error).message}`); process.exit(1); });
