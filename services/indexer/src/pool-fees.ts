/** Accrued partner fees of Meteora DBC pools (what Herald may sweep into a holder fund): two u64 fields of the VirtualPool, read by RPC. */
import { address } from "@solana/kit";
import type { OnairClient } from "./chain/onair-client.ts";

export const DBC_PROGRAM = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
/** Byte offsets in a VirtualPool account (8 byte discriminator, then idls/dbc.json PoolState fields in order). */
export const DBC_PARTNER_BASE_FEE_OFFSET = 264;
export const DBC_PARTNER_QUOTE_FEE_OFFSET = 272;

export function parsePoolFees(owner: string, data: Uint8Array): { baseFee: string; quoteFee: string } | null {
  if (owner !== DBC_PROGRAM || data.length < DBC_PARTNER_QUOTE_FEE_OFFSET + 8) return null;
  const b = Buffer.from(data);
  return { baseFee: b.readBigUInt64LE(DBC_PARTNER_BASE_FEE_OFFSET).toString(), quoteFee: b.readBigUInt64LE(DBC_PARTNER_QUOTE_FEE_OFFSET).toString() };
}

export async function readPoolFees(client: OnairClient, pools: string[]): Promise<Map<string, { baseFee: string; quoteFee: string }>> {
  const out = new Map<string, { baseFee: string; quoteFee: string }>();
  for (let i = 0; i < pools.length; i += 100) {
    const batch = pools.slice(i, i + 100);
    const { value } = await client.rpc.getMultipleAccounts(batch.map((p) => address(p)), { encoding: "base64", commitment: "confirmed" }).send();
    value.forEach((acc, j) => {
      const f = acc ? parsePoolFees(acc.owner, Uint8Array.from(Buffer.from(acc.data[0], "base64"))) : null;
      if (f) out.set(batch[j]!, f);
    });
  }
  return out;
}
