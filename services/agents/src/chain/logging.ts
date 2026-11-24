import { canonicalJson, sha256Hex } from "../canonical.js";
import { base58 } from "../keys.js";
import type { Logger } from "../log.js";
import {
  verifyIntent,
  type ApproveArgs,
  type AttestArgs,
  type ChainAdapter,
  type ChainMethod,
  type PanelArgs,
  type ProposeArgs,
  type SeedArgs,
  type SignedIntent,
  type TxResult,
  type VerdictArgs,
} from "./adapter.js";

export interface ChainRecord {
  method: ChainMethod;
  args: unknown;
  intent: SignedIntent;
  signature: string;
  at: string;
}

const HEX32 = /^[0-9a-f]{64}$/;

/**
 * ChainAdapter that writes nothing to a chain: it checks every call the way a program would
 * (signed intent matches the args, hashes are 32 bytes, amounts are u64) and records it. Wave 2
 * swaps in the real adapter; until then this is the agents' chain in dev, dry runs and tests.
 */
export class LoggingChainAdapter implements ChainAdapter {
  readonly writesChain = false;
  readonly records: ChainRecord[] = [];
  private proposals = 0;

  constructor(private readonly logger?: Logger) {}

  private write(method: ChainMethod, args: unknown, intent: SignedIntent): TxResult {
    if (!verifyIntent(intent, method, args)) throw new Error(`${method}: intent signature does not match the args`);
    const signature = base58.encode(Buffer.from(sha256Hex(canonicalJson({ method, args, sig: intent.signature })), "hex"));
    const rec: ChainRecord = { method, args, intent, signature, at: new Date().toISOString() };
    this.records.push(rec);
    this.logger?.log("info", "chain write (logging adapter)", { method, args, signer: intent.signer, signature });
    return { signature };
  }

  private static u64(v: string, what: string) {
    if (!/^[0-9]{1,20}$/.test(v) || BigInt(v) > 0xffff_ffff_ffff_ffffn) throw new Error(`${what} must be a u64 decimal string`);
  }

  private static hash(v: string, what: string) {
    if (!HEX32.test(v)) throw new Error(`${what} must be 32 bytes of hex`);
  }

  async seedCall(args: SeedArgs, intent: SignedIntent) {
    LoggingChainAdapter.u64(args.amountPerSide, "amountPerSide");
    return this.write("seedCall", args, intent);
  }

  async proposeMove(args: ProposeArgs, intent: SignedIntent) {
    LoggingChainAdapter.u64(args.move.amount, "move.amount");
    LoggingChainAdapter.hash(args.rationaleHash, "rationaleHash");
    const tx = this.write("proposeMove", args, intent);
    return { ...tx, proposalId: `${args.vault}-${args.mode}-${++this.proposals}` };
  }

  async approveMove(args: ApproveArgs, intent: SignedIntent) {
    LoggingChainAdapter.hash(args.rationaleHash, "rationaleHash");
    return this.write("approveMove", args, intent);
  }

  async attestScreening(args: AttestArgs, intent: SignedIntent) {
    LoggingChainAdapter.hash(args.resultHash, "resultHash");
    return this.write("attestScreening", args, intent);
  }

  async postAiVerdict(args: VerdictArgs, intent: SignedIntent) {
    LoggingChainAdapter.hash(args.evidenceRoot, "evidenceRoot");
    LoggingChainAdapter.hash(args.rationaleHash, "rationaleHash");
    return this.write("postAiVerdict", args, intent);
  }

  async requestPanel(args: PanelArgs, intent: SignedIntent) {
    LoggingChainAdapter.hash(args.evidenceRoot, "evidenceRoot");
    LoggingChainAdapter.hash(args.rationaleHash, "rationaleHash");
    return this.write("requestPanel", args, intent);
  }

  of(method: ChainMethod): ChainRecord[] {
    return this.records.filter((r) => r.method === method);
  }
}
