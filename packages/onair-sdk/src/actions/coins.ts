/**
 * onair_coins creator actions. A Show Coin opens in two steps: the screening swarm attests the exact name,
 * symbol and uri for a fresh base mint (attest_screening, signed by the screening key), then the creator signs
 * register_coin with that mint keypair, which opens the Meteora DBC pool on Onair's config for the mode.
 */
import { getAddressEncoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import * as ix from "../generated/coins/instructions";
import { DBC_POOL_AUTHORITY, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, modeCode, type ModeCode, type ModeName } from "../constants";
import * as pda from "../pda";
import type { Reader } from "../accounts";

const prog = () => ({ programAddress: pda.programIds().coins });
const te = new TextEncoder();

/** onair_coins meta_hash: sha256(name | 0 | symbol | 0 | uri). */
export async function metaHash(name: string, symbol: string, uri: string): Promise<Uint8Array> {
  const parts = [te.encode(name), new Uint8Array([0]), te.encode(symbol), new Uint8Array([0]), te.encode(uri)];
  const buf = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

const ae = getAddressEncoder();
const addrBytes = (a: Address) => new Uint8Array(ae.encode(a));
const cmp = (a: Uint8Array, b: Uint8Array) => { for (let i = 0; i < 32; i++) if (a[i] !== b[i]) return a[i]! - b[i]!; return 0; };

/** DBC pool PDA: ["pool", config, max(base, quote), min(base, quote)]. */
export async function dbcPool(config: Address, baseMint: Address, quoteMint: Address): Promise<Address> {
  const [hi, lo] = cmp(addrBytes(baseMint), addrBytes(quoteMint)) > 0 ? [baseMint, quoteMint] : [quoteMint, baseMint];
  return pda.pda(pda.programIds().dbc, ["pool", config, hi, lo]);
}

/** register_coin for a screened mint. `baseMint` is the fresh keypair the screening attested; both it and the creator sign. */
export async function registerCoinIx(read: Reader, i: { creator: TransactionSigner; baseMint: TransactionSigner; mode: ModeName | ModeCode; name: string; symbol: string; uri: string }): Promise<{ ix: Instruction; coin: Address; pool: Address }> {
  const m = modeCode(i.mode);
  const config = await pda.coins.config();
  const cfg = await read.coinsConfig(config);
  if (!cfg) throw new Error("onair_coins is not configured on this cluster");
  const quoteMint = cfg.quoteMint[m]!;
  const dbcConfig = cfg.dbcConfig[m]!;
  const quoteTokenProgram = (await read.ownerOf(quoteMint)) === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
  const coin = await pda.coins.coin(i.baseMint.address);
  const pool = await dbcPool(dbcConfig, i.baseMint.address, quoteMint);
  return {
    coin, pool,
    ix: ix.getRegisterCoinInstruction({
      config, screening: await pda.coins.screening(i.baseMint.address), creator: i.creator, creatorProfile: await pda.core.creator(i.creator.address), baseMint: i.baseMint, quoteMint,
      coin, holderFund: await pda.coins.holderFund(coin), dbcConfig, poolAuthority: DBC_POOL_AUTHORITY, pool, baseVault: await pda.dbc.baseVault(i.baseMint.address, pool),
      quoteVault: await pda.dbc.quoteVault(quoteMint, pool), quoteTokenProgram, baseTokenProgram: TOKEN_2022_PROGRAM, dbcEventAuthority: await pda.dbc.eventAuthority(), dbcProgram: pda.programIds().dbc,
      mode: m, name: i.name, symbol: i.symbol, uri: i.uri,
    }, prog()),
  };
}
