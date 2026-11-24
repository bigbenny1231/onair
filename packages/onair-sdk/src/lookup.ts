/**
 * Address lookup tables. A market open is two instructions that must share one transaction (create_market, then the
 * Oracle deposit_liquidity as the very next instruction): about 30 distinct accounts, which is more than a 1232-byte
 * transaction holds. Putting the non-signer accounts in a lookup table brings it well under.
 */
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { SYSTEM_PROGRAM } from "./constants";
import type { OnairClient } from "./client";

export const ADDRESS_LOOKUP_TABLE_PROGRAM = address("AddressLookupTab1e1111111111111111111111111");
const ae = getAddressEncoder();

/** Every non-signer account the instructions touch, except programs invoked at the top level (those stay static). */
export function lookupAddressesFor(ixs: readonly Instruction[]): Address[] {
  const invoked = new Set(ixs.map((i) => i.programAddress as string));
  const out = new Set<string>();
  for (const ix of ixs) for (const a of ix.accounts ?? []) {
    if (a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER) continue;
    if ((a as { signer?: unknown }).signer) continue;
    if (!invoked.has(a.address)) out.add(a.address);
  }
  return [...out] as Address[];
}

/** CreateLookupTable + ExtendLookupTable instructions for `addresses` (at most about 20 per extend). */
export async function lookupTableIxs(authority: TransactionSigner, recentSlot: bigint, addresses: readonly Address[]): Promise<{ table: Address; create: Instruction; extend: Instruction[] }> {
  const slot = new Uint8Array(8); new DataView(slot.buffer).setBigUint64(0, recentSlot, true);
  const [table, bump] = await getProgramDerivedAddress({ programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM, seeds: [new Uint8Array(ae.encode(authority.address)), slot] });
  const cdata = new Uint8Array(13); const cv = new DataView(cdata.buffer); cv.setUint32(0, 0, true); cv.setBigUint64(4, recentSlot, true); cdata[12] = bump;
  const accounts = (a: Address, role: AccountRole) => ({ address: a, role });
  const create = {
    programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM,
    accounts: [accounts(table, AccountRole.WRITABLE), { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority }, { address: authority.address, role: AccountRole.WRITABLE_SIGNER, signer: authority }, accounts(SYSTEM_PROGRAM, AccountRole.READONLY)],
    data: cdata,
  } as Instruction;
  const extend: Instruction[] = [];
  for (let i = 0; i < addresses.length; i += 20) {
    const chunk = addresses.slice(i, i + 20);
    const data = new Uint8Array(12 + chunk.length * 32); const dv = new DataView(data.buffer);
    dv.setUint32(0, 2, true); dv.setBigUint64(4, BigInt(chunk.length), true);
    chunk.forEach((a, j) => data.set(ae.encode(a), 12 + j * 32));
    extend.push({
      programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM,
      accounts: [accounts(table, AccountRole.WRITABLE), { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority }, { address: authority.address, role: AccountRole.WRITABLE_SIGNER, signer: authority }, accounts(SYSTEM_PROGRAM, AccountRole.READONLY)],
      data,
    } as Instruction);
  }
  return { table, create, extend };
}

/**
 * Creates a lookup table holding `addresses`, signed and paid by `authority`, and waits until it is usable (the slot after
 * its last extend). Returns the map to pass as SendOptions.lookupTables.
 */
export async function ensureLookupTable(client: OnairClient, authority: TransactionSigner, addresses: readonly Address[]): Promise<Record<string, Address[]>> {
  const slot = await client.rpc.getSlot({ commitment: "finalized" }).send();
  const { table, create, extend } = await lookupTableIxs(authority, slot, addresses);
  await client.send([create, ...extend.slice(0, 1)], authority);
  for (const e of extend.slice(1)) await client.send([e], authority);
  const start = (await client.rpc.getSlot({ commitment: client.commitment }).send()) + 1n;
  for (let i = 0; i < 100 && (await client.rpc.getSlot({ commitment: client.commitment }).send()) < start; i++) await new Promise((r) => setTimeout(r, 200));
  return { [table]: [...addresses] };
}
