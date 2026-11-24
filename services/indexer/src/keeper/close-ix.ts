/**
 * Keeper-only instruction builders for the permissionless close / sweep cranks (P5-01). They sit beside the keeper (not in
 * the shared onair-ix.ts) and build everything through OnairClient.ix, so accounts come from the IDLs and a new account on
 * one of these instructions is picked up by the next scripts/sync-chain-codec.mjs run with no change here, unless it is a
 * non-PDA account (then one line in the matching method).
 *
 * Instructions that program fixers are still adding (P1-05 close_call ride claims, P1-11 close_verdict / close_panel /
 * close_dispute / sweep_dispute_remainder, P2-06 close_void_window) are NOT here: see the header of keeper.ts ("hooks still waiting").
 */
import { AccountRole, type Instruction } from "@solana/kit";
import { TOKEN_PROGRAM, type OnairClient } from "../chain/onair-client.ts";

export interface VaultAccountLite { mint: string; treasury: string; share_mint: string }

export class CloseIx {
  readonly client: OnairClient;
  constructor(client: OnairClient) {
    this.client = client;
  }

  /** close_position: rent goes back to position.rent_payer; the verdict PDA is derived from the IDL seeds. */
  closePosition(o: { stream: string; call: string; position: string; rentReceiver: string }): Promise<Instruction> {
    return this.client.ix("onair_calls", "close_position", {}, { stream: o.stream, call: o.call, position: o.position, rent_receiver: o.rentReceiver });
  }

  closeCall(o: { stream: string; call: string; rentReceiver: string }): Promise<Instruction> {
    return this.client.ix("onair_calls", "close_call", {}, { stream: o.stream, call: o.call, rent_receiver: o.rentReceiver });
  }

  /** `bustCall` and `verdict` only while the rider still holds bust shares that the busting call's verdict could pay. */
  closeRidePosition(o: { stream: string; ride: string; rider: string; rentReceiver: string; bustCall?: string; verdict?: string }): Promise<Instruction> {
    return this.client.ix("onair_calls", "close_ride_position", {}, {
      stream: o.stream, ride: o.ride, rider: o.rider, rent_receiver: o.rentReceiver, bust_call: o.bustCall ?? null, verdict: o.verdict ?? null,
    });
  }

  closeRide(o: { stream: string; ride: string; rentReceiver: string }): Promise<Instruction> {
    return this.client.ix("onair_calls", "close_ride", {}, { stream: o.stream, ride: o.ride, rent_receiver: o.rentReceiver });
  }

  /**
   * process_withdrawals for the queue head: remaining accounts are [request, owner's collateral token account, owner] per
   * request, in queue order (the program stops at the first one that is not ready or that free funds cannot cover).
   */
  async processWithdrawals(o: { vault: string; v: VaultAccountLite; max: number; requests: { request: string; owner: string }[] }): Promise<Instruction> {
    const base = await this.client.ix("quorum_vaults", "process_withdrawals", { max: o.max }, {
      vault: o.vault, mint: o.v.mint, treasury: o.v.treasury, share_mint: o.v.share_mint, token_program: TOKEN_PROGRAM,
    });
    const rem: { address: never; role: number }[] = [];
    for (const r of o.requests) {
      rem.push({ address: r.request as never, role: AccountRole.WRITABLE }, { address: (await this.client.ata(r.owner, o.v.mint)) as never, role: AccountRole.WRITABLE }, { address: r.owner as never, role: AccountRole.WRITABLE });
    }
    return { ...base, accounts: [...(base.accounts ?? []), ...rem] } as Instruction;
  }
}
