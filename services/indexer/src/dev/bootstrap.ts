/**
 * Local chain bootstrap: sets up the Onair programs on a fresh solana-test-validator the way the
 * devnet deploy will (core, proof, calls config and treasuries, a house creator with one stream per
 * house channel, a creator with a bonded stream). Used by the e2e tests and by `npm run bootstrap`
 * for local runs; the CLI then seeds the app's list pages (vaults, a house market, a perp, a coin:
 * seed.ts). Every key is generated in memory; the CLI writes them only under target/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes, generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import { NATIVE_MINT, OnairClient, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "../chain/onair-client.ts";
import { airdrop, claimDaily, PTS } from "./local.ts";

export { airdrop, claimDaily, depositPlay, PTS } from "./local.ts";

export const HOUSE_CHANNELS = ["botball", "engine-room", "hilo"] as const;

export interface LocalChain {
  admin: KeyPairSigner;
  keeper: KeyPairSigner;
  verdictKey: KeyPairSigner;
  house: KeyPairSigner;
  houseFeed: KeyPairSigner;
  houseCreator: string;
  /** channel -> stream address (stream ids 0, 1, 2 under the house authority, Play mode). */
  houseStreams: Record<(typeof HOUSE_CHANNELS)[number], string>;
  creatorAuth: KeyPairSigner;
  creatorFeed: KeyPairSigner;
  creator: string;
  creatorStream: string;
  recipients: KeyPairSigner[];
}

/**
 * `opts.admin` must be the validator's upgrade authority for the seven Onair programs (the init gates refuse any other
 * wallet): start the validator with `--upgradeable-program <id> <so> <admin address>` and pass that same key here. With
 * no admin a fresh one is generated (only right for a chain whose programs were deployed with it as authority).
 */
export async function bootstrapLocalChain(client: OnairClient, opts: { admin?: KeyPairSigner } = {}): Promise<LocalChain> {
  const [admin0, keeper, verdictKey, house, houseFeed, creatorAuth, creatorFeed, r1, r2, r3] = await Promise.all(Array.from({ length: 10 }, () => generateKeyPairSigner(true)));
  const admin = (opts.admin ?? admin0)!;
  for (const k of [admin, keeper, verdictKey, house, creatorAuth, houseFeed]) await airdrop(client, k!.address);
  const ids = client.ids;
  const p = client.pdas;
  const ptsMint = await p.core.ptsMint();

  await client.send([await client.ix("onair_core", "initialize", { calls_program: ids.onair_calls, proof_program: ids.onair_proof, exposure_cap_bps: 8000 }, { admin: admin })]);
  for (const mode of [0, 1]) {
    await client.send([
      await client.ix("onair_core", "init_mode_vaults", { mode }, { admin: admin, mint: mode === 0 ? ptsMint : NATIVE_MINT, bond_vault: await p.core.bondVault(mode), dispute_pool: await p.core.disputePool(mode) }),
    ]);
  }
  await client.send([await client.ix("onair_core", "init_pass_mint", {}, { admin: admin, token_2022_program: TOKEN_2022_PROGRAM })]);

  await client.send([await client.ix("onair_proof", "initialize", { verdict_key: verdictKey!.address }, { admin: admin, pts_mint: ptsMint })]);
  for (const mode of [0, 1]) {
    await client.send([await client.ix("onair_proof", "init_escrow", { mode }, { admin: admin, mint: mode === 0 ? ptsMint : NATIVE_MINT, escrow: await p.proof.escrow(mode) })]);
  }

  // P1-01: Real disputes and Real calls draw from their own wSOL resolver pool
  await client.send([await client.ix("onair_proof", "init_real_pool", {}, { admin: admin })]);

  await client.send([await client.ix("onair_calls", "init_config", { keeper: keeper!.address, fee_recipients: [r1!.address, r2!.address, r3!.address] }, { admin: admin })]);
  // P1 round 2: the house exposure caps and the reveal grace. The house bond here is one daily claim (1,000 PTS, exposure cap 800), so the Play caps are widened
  // (wallet 25% = 200 PTS, call 50%) from the defaults (5% / 25%), which would let a wallet put only 40 PTS on a house call.
  await client.send([await client.ix("onair_calls", "set_house_params", { house_call_cap_bps: 5000, house_wallet_cap_bps: 2500, house_reserve_bps: 1000, real_wallet_cap_bps: 2500, reveal_grace_secs: 120n }, { admin: admin })]);
  for (const mode of [0, 1]) {
    await client.send([
      await client.ix("onair_calls", "init_treasury", { mode }, { admin: admin, mint: mode === 0 ? ptsMint : NATIVE_MINT, treasury: await p.calls.treasury(mode), escrow: await p.calls.escrow(mode), token_program: TOKEN_PROGRAM }),
    ]);
  }

  // House creator (admin registers; no bond: house calls carry no creator exposure) and its streams.
  await client.send([await client.ix("onair_core", "register_house_creator", { feed_key: houseFeed!.address }, { admin: admin, house_authority: house! })]);
  const houseCreator = await p.core.creator(house!.address);
  const houseStreams = {} as LocalChain["houseStreams"];
  for (const [i, ch] of HOUSE_CHANNELS.entries()) {
    await client.send([await client.ix("onair_calls", "create_stream", { id: BigInt(i), mode: 0, coin_mint: null, label: "" }, { authority: house!, treasury: await p.calls.treasury(0) })]);
    houseStreams[ch] = await p.calls.stream(house!.address, i);
  }

  // A creator with a feed key, 1,000 points of bond and one Play stream (Grade F / M calls).
  await client.send([await client.ix("onair_core", "register_creator", { feed_key: creatorFeed!.address }, { authority: creatorAuth! })]);
  const creator = await p.core.creator(creatorAuth!.address);
  const bondFrom = await claimDaily(client, creatorAuth!);
  await client.send([await client.ix("onair_core", "post_bond", { mode: 0, amount: 1_000n * PTS }, { authority: creatorAuth!, from: bondFrom, bond_vault: await p.core.bondVault(0) })]);
  await client.send([await client.ix("onair_calls", "create_stream", { id: 0n, mode: 0, coin_mint: null, label: "" }, { authority: creatorAuth!, treasury: await p.calls.treasury(0) })]);
  const creatorStream = await p.calls.stream(creatorAuth!.address, 0);

  return { admin: admin, keeper: keeper!, verdictKey: verdictKey!, house: house!, houseFeed: houseFeed!, houseCreator, houseStreams, creatorAuth: creatorAuth!, creatorFeed: creatorFeed!, creator, creatorStream, recipients: [r1!, r2!, r3!] };
}

/* ---------------- CLI: npm run bootstrap (local validator only) ---------------- */

export async function keypairJson(k: KeyPairSigner): Promise<number[]> {
  const pk = new Uint8Array(await crypto.subtle.exportKey("raw", k.keyPair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", k.keyPair.privateKey).catch(() => null);
  if (!jwk?.d) throw new Error("generated keys are not extractable");
  return [...Buffer.from(jwk.d, "base64url"), ...pk];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rpcUrl = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
  if (!/127\.0\.0\.1|localhost/.test(rpcUrl)) throw new Error("bootstrap only runs against a local validator");
  const out = process.env.BOOTSTRAP_OUT ?? join(dirname(fileURLToPath(import.meta.url)), "../../../../target/local-chain");
  const client = new OnairClient({ rpcUrl });
  const adminFile = process.env.BOOTSTRAP_ADMIN_KEYPAIR;
  const admin = adminFile ? await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(adminFile, "utf8")) as number[]), true) : undefined;
  const chain = await bootstrapLocalChain(client, { admin });
  mkdirSync(out, { recursive: true });
  const summary: Record<string, unknown> = { rpcUrl, programs: client.ids, houseCreator: chain.houseCreator, houseStreams: chain.houseStreams, creator: chain.creator, creatorStream: chain.creatorStream };
  // BOOTSTRAP_SEED=0 skips the view seed (vaults, a house market, its perp, a coin; see seed.ts).
  if (process.env.BOOTSTRAP_SEED !== "0") {
    const { seedViews } = await import("./seed.ts");
    summary.seeded = await seedViews(client, chain, { repoRoot: join(dirname(fileURLToPath(import.meta.url)), "../../../.."), log: (s) => console.log(`seed: ${s}`) });
  }
  // The settler (services/indexer src/settler) pays the fee of each Bridge settle: a funded keypair of its own, no authority.
  const settler = await generateKeyPairSigner(true);
  await airdrop(client, settler.address, 20n * 1_000_000_000n);
  for (const [name, k] of Object.entries({ settler, admin: chain.admin, keeper: chain.keeper, verdict: chain.verdictKey, house: chain.house, houseFeed: chain.houseFeed, creator: chain.creatorAuth, creatorFeed: chain.creatorFeed })) {
    const json = await keypairJson(k).catch(() => null);
    if (json) writeFileSync(join(out, `${name}.json`), JSON.stringify(json), { mode: 0o600 });
    summary[`${name}Key`] = k.address;
  }
  writeFileSync(join(out, "chain.json"), JSON.stringify(summary, null, 2));
  console.log(`local chain ready; keys and addresses in ${out}`);
}
