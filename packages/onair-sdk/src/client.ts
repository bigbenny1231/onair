/**
 * Connection + transaction layer on @solana/kit: builds a v0 message, signs it with every signer the
 * instructions carry (wallet, session key, burner), sends it, confirms by polling and gives back the
 * signature, logs and decoded Onair events. Errors carry the program logs and the Anchor error.
 */
import {
  appendTransactionMessageInstructions, compileTransaction, compressTransactionMessageUsingAddressLookupTables, createSolanaRpc, createTransactionMessage, getBase64EncodedWireTransaction,
  getSignatureFromTransaction, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners, type Address, type Commitment, type Instruction, type Rpc, type Signature,
  type SolanaRpcApi, type TransactionSigner, address, AccountRole,
} from "@solana/kit";
import { parseEvents, type OnairEvent } from "./events";
import { friendlyError } from "./errors";

export const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");
/** ComputeBudget SetComputeUnitLimit. */
export function computeUnitLimit(units: number): Instruction {
  const data = new Uint8Array(5); data[0] = 2; new DataView(data.buffer).setUint32(1, units, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
}
/** ComputeBudget SetComputeUnitPrice (micro-lamports per CU). */
export function computeUnitPrice(microLamports: bigint): Instruction {
  const data = new Uint8Array(9); data[0] = 3; new DataView(data.buffer).setBigUint64(1, microLamports, true);
  return { programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data };
}

export class OnairTxError extends Error {
  constructor(message: string, readonly logs: string[] = [], readonly code?: string, readonly signature?: string) { super(message); this.name = "OnairTxError"; }
}

/** Pull the Anchor error (code name and message) out of program logs. */
export function anchorError(logs: readonly string[]): { code?: string; message?: string } {
  for (const l of logs) {
    const mm = /Error Code: (\w+)\. Error Number: \d+\. Error Message: (.*)\.?$/.exec(l);
    if (mm) return { code: mm[1], message: mm[2] };
  }
  const custom = logs.find((l) => /custom program error|insufficient|failed/i.test(l));
  return custom ? { message: custom } : {};
}

export interface SendResult { signature: Signature; logs: string[]; events: OnairEvent[]; slot: bigint }
export interface SendOptions {
  computeUnits?: number; skipPreflight?: boolean; timeoutMs?: number;
  /**
   * Address lookup tables to compress the transaction with, as { table address: the addresses it holds }. A funded market
   * open (create_market + the Oracle deposit_liquidity in one transaction) does not fit 1232 bytes without them
   * (see lookup.ts: ensureLookupTable, and admin.fundedMarketPlan).
   */
  lookupTables?: Record<string, readonly string[]>;
}

export interface OnairClientConfig { rpcUrl: string; commitment?: Commitment; pollMs?: number }

export class OnairClient {
  readonly rpc: Rpc<SolanaRpcApi>;
  readonly commitment: Commitment;
  private pollMs: number;
  constructor(readonly config: OnairClientConfig) {
    this.rpc = createSolanaRpc(config.rpcUrl);
    this.commitment = config.commitment ?? "confirmed";
    this.pollMs = config.pollMs ?? 400;
  }

  /** Sign with the fee payer plus any signer embedded in the instructions, send and confirm. */
  async send(instructions: Instruction[], feePayer: TransactionSigner, opts: SendOptions = {}): Promise<SendResult> {
    const ixs = opts.computeUnits ? [computeUnitLimit(opts.computeUnits), ...instructions] : instructions;
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: this.commitment }).send();
    const built = pipe(
      createTransactionMessage({ version: 0 }),
      (mm) => setTransactionMessageFeePayerSigner(feePayer, mm),
      (mm) => setTransactionMessageLifetimeUsingBlockhash(blockhash, mm),
      (mm) => appendTransactionMessageInstructions(ixs, mm),
    );
    const message = opts.lookupTables ? compressTransactionMessageUsingAddressLookupTables(built, opts.lookupTables as Record<Address, Address[]>) : built;
    const signed = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(signed);
    const wire = getBase64EncodedWireTransaction(signed);
    try {
      await this.rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: opts.skipPreflight ?? false, preflightCommitment: this.commitment }).send();
    } catch (e) {
      const logs = extractLogs(e);
      const ae = anchorError(logs);
      throw new OnairTxError(friendlyError(ae.code) ?? ae.message ?? (e as Error).message, logs, ae.code, signature);
    }
    const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
    for (;;) {
      const { value } = await this.rpc.getSignatureStatuses([signature]).send();
      const st = value[0];
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized" || st.err)) {
        const logs = await this.logs(signature);
        if (st.err) { const ae = anchorError(logs); throw new OnairTxError(friendlyError(ae.code) ?? ae.message ?? `transaction failed: ${JSON.stringify(st.err, bigintJson)}`, logs, ae.code, signature); }
        return { signature, logs, events: parseEvents(logs), slot: st.slot };
      }
      if (Date.now() > deadline) {
        // The transaction can still land while its blockhash is valid: keep waiting, and only give up once it expired.
        let expired = false;
        try { expired = (await this.rpc.getBlockHeight({ commitment: this.commitment }).send()) > blockhash.lastValidBlockHeight; } catch { expired = true; }
        if (!expired) { await new Promise((r) => setTimeout(r, this.pollMs)); continue; }
        const last = (await this.rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send()).value[0];
        if (last && (last.confirmationStatus === "confirmed" || last.confirmationStatus === "finalized" || last.err)) continue;
        throw new OnairTxError("transaction not confirmed in time: its blockhash expired, check before retrying", [], undefined, signature);
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  /**
   * Dry-run the instructions as `feePayer` (no signature needed, current blockhash) and read back the raw data of
   * `accounts` as they would be afterwards: the program-side quote for a swap (the delta of the token account).
   */
  async simulate(instructions: Instruction[], feePayer: TransactionSigner, opts: { computeUnits?: number; accounts?: Address[] } = {}): Promise<{ err: unknown; logs: string[]; accounts: (Uint8Array | null)[] }> {
    const ixs = opts.computeUnits ? [computeUnitLimit(opts.computeUnits), ...instructions] : instructions;
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: this.commitment }).send();
    const msg = pipe(
      createTransactionMessage({ version: 0 }),
      (mm) => setTransactionMessageFeePayerSigner(feePayer, mm),
      (mm) => setTransactionMessageLifetimeUsingBlockhash(blockhash, mm),
      (mm) => appendTransactionMessageInstructions(ixs, mm),
    );
    const wire = getBase64EncodedWireTransaction(compileTransaction(msg));
    const addresses = opts.accounts ?? [];
    const { value } = await this.rpc.simulateTransaction(wire, {
      encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: this.commitment,
      ...(addresses.length ? { accounts: { encoding: "base64" as const, addresses } } : {}),
    }).send();
    const decode = (d: readonly [string, string] | undefined | null) => (d ? Uint8Array.from(atob(d[0]), (c) => c.charCodeAt(0)) : null);
    return { err: value.err, logs: [...(value.logs ?? [])], accounts: ((value.accounts ?? []) as unknown as ({ data?: readonly [string, string] } | null)[]).map((a) => decode(a?.data)) };
  }

  async logs(signature: Signature): Promise<string[]> {
    for (let i = 0; i < 20; i++) {
      const tx = await this.rpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }).send();
      if (tx) return [...(tx.meta?.logMessages ?? [])];
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
    return [];
  }

  async exists(a: Address): Promise<boolean> {
    const { value } = await this.rpc.getAccountInfo(a, { encoding: "base64", commitment: this.commitment }).send();
    return value !== null;
  }

  async lamports(a: Address): Promise<bigint> {
    return (await this.rpc.getBalance(a, { commitment: this.commitment }).send()).value;
  }

  /** SPL token account balance in base units (0 when the account does not exist). */
  async tokenBalance(a: Address): Promise<bigint> {
    try { return BigInt((await this.rpc.getTokenAccountBalance(a, { commitment: this.commitment }).send()).value.amount); } catch (e) {
      // Only a missing account is a zero balance; a rate limit or an RPC outage must not read as "empty".
      if (isMissingAccount(e)) return 0n;
      throw e;
    }
  }

  /** Cluster unix time (the Clock sysvar the programs read). */
  async now(): Promise<number> {
    const slot = await this.rpc.getSlot({ commitment: this.commitment }).send();
    const t = await this.rpc.getBlockTime(slot).send();
    return Number(t ?? BigInt(Math.floor(Date.now() / 1000)));
  }
}

/** "Invalid param: could not find account": the RPC's way of saying the token account does not exist (a Solana error keeps the text in context.__serverMessage, not in the message). */
function isMissingAccount(e: unknown): boolean {
  const texts: string[] = [];
  for (let cur: unknown = e, i = 0; cur && i < 4; i++) {
    const c = cur as { message?: string; context?: { __serverMessage?: string }; cause?: unknown };
    texts.push(String(c.message ?? ""), String(c.context?.__serverMessage ?? ""));
    cur = c.cause;
  }
  return /could not find account|account not found|AccountNotFound/i.test(texts.join(" "));
}

const bigintJson = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
function extractLogs(e: unknown): string[] {
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur; i++) {
    const c = cur as { context?: { logs?: string[] }; data?: { logs?: string[] }; cause?: unknown };
    if (c.context?.logs) return c.context.logs;
    if (c.data?.logs) return c.data.logs;
    cur = c.cause;
  }
  return [];
}

/** Compute units a transaction used, summed over its top-level instructions (from "consumed" log lines). */
export function txComputeUnits(logs: readonly string[]): number {
  // depth follows invoke / success / failed lines: native programs (System) never log "consumed"
  let depth = 0, total = 0;
  for (const l of logs) {
    const inv = /^Program \S+ invoke \[(\d+)\]/.exec(l);
    if (inv) { depth = Number(inv[1]); continue; }
    const used = /^Program \S+ consumed (\d+) of/.exec(l);
    if (used) { if (depth === 1) total += Number(used[1]); continue; }
    if (/^Program \S+ (success|failed)/.test(l)) depth = Math.max(0, depth - 1);
  }
  return total;
}

/** Mark an extra account read-only (used for optional accounts that must be passed as "none"). */
export const readonly = (a: Address) => ({ address: a, role: AccountRole.READONLY });
