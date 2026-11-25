/**
 * A signer whose key lives elsewhere (P6-01). Until creators can open funded markets without the Onair admin
 * (onair_markets deposit_liquidity today carries the admin as a second signer, P2-09), a browser creator sends the
 * transaction it has signed to a co-signing endpoint that checks it and adds the admin's signature. This builds that signer: it
 * plugs into `createFundedMarketIxs({ admin })` / `createPerpMarketIx({ admin })` like any other TransactionSigner, and the SDK's
 * normal send path then calls it.
 *
 * Nothing here knows the admin key. `sign` gets the compiled transaction (base64 wire format, the creator's signature already in
 * it) and gives back the 64-byte signature of the admin over its message bytes.
 */
import { getBase64EncodedWireTransaction, type Address, type SignatureBytes, type Transaction, type TransactionPartialSigner } from "@solana/kit";

export type CosignFn = (tx: { messageBytes: Uint8Array; wire: string }) => Promise<Uint8Array>;

export function remoteCosigner(admin: Address, sign: CosignFn): TransactionPartialSigner {
  return {
    address: admin,
    async signTransactions(transactions: readonly Transaction[]) {
      const out: Record<string, SignatureBytes>[] = [];
      for (const tx of transactions) {
        const sig = await sign({ messageBytes: new Uint8Array(tx.messageBytes), wire: getBase64EncodedWireTransaction(tx) });
        if (sig.length !== 64) throw new Error("the co-signer did not return a 64-byte signature");
        out.push({ [admin]: sig as SignatureBytes });
      }
      return out;
    },
  };
}

/** The co-signer over HTTP: POST { transaction } to `${url}/cosign`, answer { signature } (base64). `url` answers GET /config with { admin }. */
export async function httpCosigner(url: string, fetchImpl: typeof fetch = fetch): Promise<TransactionPartialSigner> {
  const base = url.replace(/\/$/, "");
  const cfg = await fetchImpl(`${base}/config`);
  if (!cfg.ok) throw new Error(`the market co-signer answered ${cfg.status}`);
  const { admin } = (await cfg.json()) as { admin?: string };
  if (!admin) throw new Error("the market co-signer did not name its key");
  return remoteCosigner(admin as Address, async ({ wire }) => {
    const r = await fetchImpl(`${base}/cosign`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: wire }) });
    const body = (await r.json().catch(() => ({}))) as { signature?: string; error?: string };
    if (!r.ok || !body.signature) throw new Error(body.error ?? `the market co-signer answered ${r.status}`);
    return Uint8Array.from(atob(body.signature), (c) => c.charCodeAt(0));
  });
}
