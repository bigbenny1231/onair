/**
 * Keeper-only instruction builders for the permissionless close / sweep cranks (P5-01). They sit beside the keeper (not in
 * the shared onair-ix.ts) and build everything through OnairClient.ix, so accounts come from the IDLs and a new account on
 * one of these instructions is picked up by the next scripts/sync-chain-codec.mjs run with no change here, unless it is a
 * non-PDA account (then one line in the matching method).
 *
 * P1-11: sweep_dispute_remainder, penalize_house_void, claim_seed_dispute, close_verdict / close_panel / close_dispute.
 * (P2-06 needs no close_void_window crank: voided markets pay out through the refund path alone.)
 */
import { pubkeyBytes } from "../chain/idl-codec.ts";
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

  /** Permissionless: the dispute budget / house void penalty nobody claimed goes to the core forfeit counter; close_call waits for it. */
  async sweepDisputeRemainder(o: { stream: string; call: string; creator: string }): Promise<Instruction> {
    const verdict = await this.client.pdas.proof.verdict(o.creator, o.call);
    const dispute = await this.client.pdas.proof.dispute(verdict);
    return this.client.ix("onair_calls", "sweep_dispute_remainder", {}, {
      stream: o.stream, call: o.call, verdict, dispute: (await this.client.existsOwned("onair_proof", dispute)) ? dispute : null,
    });
  }

  /** onair_coins sync_holder_base (permissionless): books base tokens that reached the coin's holder_base outside the claim paths into holder_base_in (NF-8). */
  async syncHolderBase(coin: string): Promise<Instruction> {
    const holderBase = await this.client.pda("onair_coins", ["holder_base", pubkeyBytes(coin)]);
    return this.client.ix("onair_coins", "sync_holder_base", {}, { coin, holder_base: holderBase });
  }

  /** Permissionless: a house call that voided because the house never revealed slashes 10% of the players' stake off its bond. */
  async penalizeHouseVoid(o: { stream: string; call: string; creator: string; mode: number }): Promise<Instruction> {
    const c = this.client;
    return c.ix("onair_calls", "penalize_house_void", {}, {
      stream: o.stream, call: o.call, creator: o.creator, core_vault_auth: await c.pdas.core.vaultAuth(), bond_vault: await c.pdas.core.bondVault(o.mode),
      dispute_pool: await c.pdas.core.disputePool(o.mode), token_program: TOKEN_PROGRAM,
    });
  }

  /** Permissionless: the Sentinel seed's share of an overturned house verdict's dispute budget, booked as a gain to its vault. */
  async claimSeedDispute(o: { stream: string; call: string; creator: string; mode: number }): Promise<Instruction> {
    const c = this.client;
    const vault = await c.pdas.vaults.vault(0, o.mode);
    const v = await c.account<{ treasury: string }>("quorum_vaults", vault, "Vault");
    if (!v) throw new Error("Sentinel vault does not exist");
    const verdict = await c.pdas.proof.verdict(o.creator, o.call);
    return c.ix("onair_calls", "claim_seed_dispute", {}, {
      stream: o.stream, call: o.call, verdict, dispute: await c.pdas.proof.dispute(verdict), core_vault_auth: await c.pdas.core.vaultAuth(),
      dispute_pool: await c.pdas.core.disputePool(o.mode), treasury: await c.pdas.calls.treasury(o.mode), escrow: await c.pdas.calls.escrow(o.mode),
      sentinel_vault: vault, sentinel_allowance: await c.pdas.vaults.allowance(vault, c.ids.onair_calls), sentinel_treasury: v.treasury,
      grantee_auth: await c.pdas.calls.granteeAuth(), token_program: TOKEN_PROGRAM,
    });
  }

  /** onair_proof close_verdict: rent returns to Verdict.rent_payer; `dispute` is the (closed) dispute PDA, `subject` the call. */
  async closeVerdict(o: { verdict: string; subject: string; rentReceiver: string }): Promise<Instruction> {
    return this.client.ix("onair_proof", "close_verdict", {}, { verdict: o.verdict, rent_receiver: o.rentReceiver, subject: o.subject, dispute: await this.client.pdas.proof.dispute(o.verdict) });
  }

  closePanel(o: { panel: string; verdict: string; rentReceiver: string }): Promise<Instruction> {
    return this.client.ix("onair_proof", "close_panel", {}, { panel: o.panel, rent_receiver: o.rentReceiver, verdict: o.verdict });
  }

  closeDispute(o: { dispute: string; disputer: string }): Promise<Instruction> {
    return this.client.ix("onair_proof", "close_dispute", {}, { dispute: o.dispute, disputer: o.disputer });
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
