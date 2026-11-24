/** Small local-validator helpers shared by bootstrap.ts and seed.ts (airdrops, daily PTS, Play deposits). */
import { address, lamports, type RequestAirdropApi, type Rpc, type TransactionSigner } from "@solana/kit";
import { OnairClient, TOKEN_PROGRAM } from "../chain/onair-client.ts";

const SOL = 1_000_000_000n;
export const PTS = 1_000_000n;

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
