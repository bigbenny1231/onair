/**
 * Tops up devnet service wallets from the deployer, run by .github/workflows/indexer-deploy.yml on the runner (the deployer key is
 * decrypted there and never leaves it). Each wallet is brought UP TO its target, so a re-run sends nothing extra, and nothing is sent
 * when the deployer would fall below its reserve. Devnet only (genesis hash checked).
 *   SOLANA_RPC_URL=... [EXPECT_DEPLOYER=<address>] node src/devnet/top-up.ts <deployer keypair file> '{"<label>": ["<address>", <target SOL>], ...}' [reserve SOL, default 3]
 * Prints only labels, addresses and amounts.
 */
import { address, AccountRole, type Instruction } from "@solana/kit";
import { loadKeypairFile, OnairClient, SYSTEM_PROGRAM, u64le } from "../chain/onair-client.ts";
import { DEVNET_GENESIS } from "./bootstrap-devnet.ts";

const LAMPORTS = 1_000_000_000;
const [keyFile, targetsJson, reserveArg] = process.argv.slice(2);
const rpcUrl = process.env.SOLANA_RPC_URL;
if (!rpcUrl || !keyFile || !targetsJson) { console.error("usage: SOLANA_RPC_URL=... top-up.ts <deployer keypair> '<targets json>' [reserve SOL]"); process.exit(2); }
const targets = JSON.parse(targetsJson) as Record<string, [string, number]>;
const reserve = BigInt(Math.round(Number(reserveArg ?? 3) * LAMPORTS));
const client = new OnairClient({ rpcUrl, commitment: "confirmed", pollMs: 1000, rpcRetry: true });
const genesis = String(await client.rpc.getGenesisHash().send());
if (genesis !== DEVNET_GENESIS) throw new Error(`top-up runs on devnet only (genesis ${genesis})`);
const deployer = await loadKeypairFile(keyFile);
if (process.env.EXPECT_DEPLOYER && deployer.address !== process.env.EXPECT_DEPLOYER) throw new Error("the deployer keypair does not match devnet/pubkeys.json");
const bal = async (a: string) => BigInt((await client.rpc.getBalance(address(a)).send()).value);
const sol = (l: bigint) => (Number(l) / LAMPORTS).toFixed(4);
let left = await bal(deployer.address);
console.log(`deployer ${deployer.address}: ${sol(left)} SOL (reserve ${sol(reserve)})`);
for (const [label, [a, target]] of Object.entries(targets)) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a) || !(target > 0 && target <= 10)) throw new Error(`bad target for ${label}`);
  const want = BigInt(Math.round(target * LAMPORTS));
  const have = await bal(a);
  if (have >= want) { console.log(`${label} ${a}: ${sol(have)} SOL, at or above ${target}`); continue; }
  const amount = want - have;
  if (left - amount < reserve) { console.log(`::warning::${label} ${a}: needs ${sol(amount)} SOL but the deployer would drop below its reserve; skipped (fund the deployer at https://faucet.solana.com)`); continue; }
  const data = new Uint8Array(12); data.set([2, 0, 0, 0]); data.set(u64le(amount), 4);
  const ix = { programAddress: SYSTEM_PROGRAM, accounts: [{ address: deployer.address, role: AccountRole.WRITABLE_SIGNER, signer: deployer }, { address: address(a), role: AccountRole.WRITABLE }], data } as Instruction;
  const r = await client.send([ix], { payer: deployer });
  left -= amount;
  console.log(`${label} ${a}: topped up by ${sol(amount)} SOL to ${target} (${r.signature})`);
}
