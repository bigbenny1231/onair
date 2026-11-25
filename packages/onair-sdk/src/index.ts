/**
 * @onair/sdk: typed clients for the seven Onair programs (Codama + @solana/kit) and the hand-written layer
 * the app, the indexer and the services use. Stable surface:
 *   - constants:  PROGRAM_IDS, MODE, SIDE, CALL_PHASE, GRADE, OUTCOME, VERDICT_STATUS, ...
 *   - pda:        every PDA (pda.calls.call(stream, i), pda.core.creator(auth), pda.perps.position(...), ...)
 *   - Onair:      connection + reader + lister + send; actions.* build instructions
 *   - events:     parseEvents(logs), decodeEvent(bytes)
 *   - mode:       toBase / fromBase / toSolEq, wrapSolIxs / unwrapSolIxs, modeMint
 *   - math:       exact payout, fee split, ride index mirrors of onair_math
 *   - session:    planSession / endSessionIxs (native onair_calls session keys)
 * The generated clients are re-exported as namespaces (callsClient, coreClient, ...) for anything else.
 */
import type { Address, Instruction, TransactionSigner } from "@solana/kit";
import { OnairClient, type OnairClientConfig, type SendOptions } from "./client";
import { lister, reader } from "./accounts";
import { setProgramIds } from "./pda";
import type { ProgramIds } from "./constants";
import * as calls from "./actions/calls";
import * as core from "./actions/core";
import * as proof from "./actions/proof";
import * as trade from "./actions/trade";
import * as coins from "./actions/coins";
import * as er from "./actions/er";

export * from "./constants";
export * as pda from "./pda";
export * from "./events";
export * from "./mode";
export * as math from "./math";
export * as dbcMath from "./dbcMath";
export * as admin from "./admin";
export * from "./session";
export * from "./frames";
export * from "./subject";
export * as settle from "./settle";
export * from "./client";
export * from "./lookup";
export * from "./cosign";
export * from "./errors";
export * from "./bond";
export * from "./perps";
export * from "./damm";
export * from "./questions";
export { reader, lister, decode, byAddress } from "./accounts";
export type * from "./accounts";
export * from "./generated";

export const actions = { calls, core, proof, trade, coins, er };

export interface OnairConfig extends OnairClientConfig { programs?: Partial<ProgramIds> }

/** One object for an app or service: RPC client, account reads, listings, instruction builders and send. */
export class Onair {
  readonly client: OnairClient;
  readonly read: ReturnType<typeof reader>;
  readonly list: ReturnType<typeof lister>;
  readonly actions = actions;
  constructor(cfg: OnairConfig) {
    if (cfg.programs) setProgramIds(cfg.programs);
    this.client = new OnairClient(cfg);
    this.read = reader(this.client.rpc);
    this.list = lister(this.client.rpc);
  }
  get rpc() { return this.client.rpc; }
  send(ixs: Instruction[], feePayer: TransactionSigner, opts?: SendOptions) { return this.client.send(ixs, feePayer, opts); }
  simulate(ixs: Instruction[], feePayer: TransactionSigner, opts?: { computeUnits?: number; accounts?: Address[] }) { return this.client.simulate(ixs, feePayer, opts); }
  now() { return this.client.now(); }
  exists(a: Address) { return this.client.exists(a); }
}
