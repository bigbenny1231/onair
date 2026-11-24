/**
 * Local chain bootstrap: sets up the Onair programs on a fresh solana-test-validator the way the
 * devnet deploy will (core, proof, calls config and treasuries, a house creator with one stream per
 * house channel, a creator with a bonded stream). Used by the e2e tests and by `npm run bootstrap`
 * for local runs. Every key is generated in memory; the CLI writes them only under target/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { address, generateKeyPairSigner, lamports, type KeyPairSigner, type RequestAirdropApi, type Rpc, type TransactionSigner } from "@solana/kit";
import { NATIVE_MINT, OnairClient, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "../chain/onair-client.ts";

export const HOUSE_CHANNELS = ["botball", "engine-room", "hilo"] as const;
const SOL = 1_000_000_000n;
export const PTS = 1_000_000n;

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

export async function airdrop(client: OnairClient, to: string, amount: bigint = 100n * SOL): Promise<void> {
  const sig = await (client.rpc as unknown as Rpc<RequestAirdropApi>).requestAirdrop(address(to), lamports(amount)).send();
  for (let i = 0; i < 100; i++) {
    const { value } = await client.rpc.getSignatureStatuses([sig]).send();
    const st = value[0];
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`airdrop to ${to} did not confirm`);
}

/** Daily PTS claim (1,000 points) into the wallet's associated token account. */
export async function claimDaily(client: OnairClient, wallet: TransactionSigner): Promise<string> {
  const ptsMint = await client.pdas.core.ptsMint();
  await client.send([await client.ix("onair_core", "claim_daily", {}, { wallet, pts_mint: ptsMint })]);
  return client.ata(wallet.address, ptsMint);
}

/** Moves points from the wallet's token account into its onair_calls Play wallet. */
export async function depositPlay(client: OnairClient, owner: TransactionSigner, amount: bigint): Promise<void> {
  const ptsMint = await client.pdas.core.ptsMint();
  await client.send([
    await client.ix("onair_calls", "deposit", { mode: 0, amount }, {
      owner,
      treasury: await client.pdas.calls.treasury(0),
      wallet: await client.pdas.calls.wallet(owner.address, 0),
      mint: ptsMint,
      user_token: await client.ata(owner.address, ptsMint),
      escrow: await client.pdas.calls.escrow(0),
      token_program: TOKEN_PROGRAM,
    }),
  ]);
}

export async function bootstrapLocalChain(client: OnairClient): Promise<LocalChain> {
  const [admin, keeper, verdictKey, house, houseFeed, creatorAuth, creatorFeed, r1, r2, r3] = await Promise.all(Array.from({ length: 10 }, () => generateKeyPairSigner(true)));
  for (const k of [admin, keeper, verdictKey, house, creatorAuth, houseFeed]) await airdrop(client, k!.address);
  const ids = client.ids;
  const p = client.pdas;
  const ptsMint = await p.core.ptsMint();

  await client.send([await client.ix("onair_core", "initialize", { calls_program: ids.onair_calls, proof_program: ids.onair_proof, exposure_cap_bps: 8000 }, { admin: admin! })]);
  for (const mode of [0, 1]) {
    await client.send([
      await client.ix("onair_core", "init_mode_vaults", { mode }, { admin: admin!, mint: mode === 0 ? ptsMint : NATIVE_MINT, bond_vault: await p.core.bondVault(mode), dispute_pool: await p.core.disputePool(mode) }),
    ]);
  }
  await client.send([await client.ix("onair_core", "init_pass_mint", {}, { admin: admin!, token_2022_program: TOKEN_2022_PROGRAM })]);

  await client.send([await client.ix("onair_proof", "initialize", { verdict_key: verdictKey!.address }, { admin: admin!, pts_mint: ptsMint })]);
  for (const mode of [0, 1]) {
    await client.send([await client.ix("onair_proof", "init_escrow", { mode }, { admin: admin!, mint: mode === 0 ? ptsMint : NATIVE_MINT, escrow: await p.proof.escrow(mode) })]);
  }

  await client.send([await client.ix("onair_calls", "init_config", { keeper: keeper!.address, fee_recipients: [r1!.address, r2!.address, r3!.address] }, { admin: admin! })]);
  for (const mode of [0, 1]) {
    await client.send([
      await client.ix("onair_calls", "init_treasury", { mode }, { admin: admin!, mint: mode === 0 ? ptsMint : NATIVE_MINT, treasury: await p.calls.treasury(mode), escrow: await p.calls.escrow(mode), token_program: TOKEN_PROGRAM }),
    ]);
  }

  // House creator (admin registers; no bond: house calls carry no creator exposure) and its streams.
  await client.send([await client.ix("onair_core", "register_house_creator", { feed_key: houseFeed!.address }, { admin: admin!, house_authority: house! })]);
  const houseCreator = await p.core.creator(house!.address);
  const houseStreams = {} as LocalChain["houseStreams"];
  for (const [i, ch] of HOUSE_CHANNELS.entries()) {
    await client.send([await client.ix("onair_calls", "create_stream", { id: BigInt(i), mode: 0, coin_mint: null }, { authority: house!, treasury: await p.calls.treasury(0) })]);
    houseStreams[ch] = await p.calls.stream(house!.address, i);
  }

  // A creator with a feed key, 1,000 points of bond and one Play stream (Grade F / M calls).
  await client.send([await client.ix("onair_core", "register_creator", { feed_key: creatorFeed!.address }, { authority: creatorAuth! })]);
  const creator = await p.core.creator(creatorAuth!.address);
  const bondFrom = await claimDaily(client, creatorAuth!);
  await client.send([await client.ix("onair_core", "post_bond", { mode: 0, amount: 1_000n * PTS }, { authority: creatorAuth!, from: bondFrom, bond_vault: await p.core.bondVault(0) })]);
  await client.send([await client.ix("onair_calls", "create_stream", { id: 0n, mode: 0, coin_mint: null }, { authority: creatorAuth!, treasury: await p.calls.treasury(0) })]);
  const creatorStream = await p.calls.stream(creatorAuth!.address, 0);

  return { admin: admin!, keeper: keeper!, verdictKey: verdictKey!, house: house!, houseFeed: houseFeed!, houseCreator, houseStreams, creatorAuth: creatorAuth!, creatorFeed: creatorFeed!, creator, creatorStream, recipients: [r1!, r2!, r3!] };
}

/* ---------------- CLI: npm run bootstrap (local validator only) ---------------- */

async function keypairJson(k: KeyPairSigner): Promise<number[]> {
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
  const chain = await bootstrapLocalChain(client);
  mkdirSync(out, { recursive: true });
  const summary: Record<string, unknown> = { rpcUrl, programs: client.ids, houseCreator: chain.houseCreator, houseStreams: chain.houseStreams, creator: chain.creator, creatorStream: chain.creatorStream };
  for (const [name, k] of Object.entries({ admin: chain.admin, keeper: chain.keeper, verdict: chain.verdictKey, house: chain.house, houseFeed: chain.houseFeed, creator: chain.creatorAuth, creatorFeed: chain.creatorFeed })) {
    const json = await keypairJson(k).catch(() => null);
    if (json) writeFileSync(join(out, `${name}.json`), JSON.stringify(json), { mode: 0o600 });
    summary[`${name}Key`] = k.address;
  }
  writeFileSync(join(out, "chain.json"), JSON.stringify(summary, null, 2));
  console.log(`local chain ready; keys and addresses in ${out}`);
}
