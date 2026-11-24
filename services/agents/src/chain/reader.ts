import type { ChainReader } from "../feeder.js";
import type { OnairClient } from "./onair-client.ts";

const big = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(Number(v ?? 0)));
const str = (v: unknown): string => String(v ?? "");

/**
 * Reads the accounts the vault agents decide from, straight from the chain (AGENTS_CHAIN=solana), in u64 base units.
 *
 * Mapping to strategy inputs:
 *   Vault        -> VaultSnapshot (free, reserved, outstanding, paused, total_loss for drawdown)
 *   PerpMarket   -> Tempo perps: reserved = total_reserved, openInterest = oi_long + oi_short, cap = oi_cap
 *   MarketLink   -> Oracle markets: depth = lp_deposited - lp_returned, stage = the token account a deposit goes to
 */
export class SolanaChainReader implements ChainReader {
  constructor(
    private readonly client: OnairClient,
    /** Open disputes (from the indexer); 0 when no indexer is configured. */
    private readonly disputes?: () => Promise<number>,
  ) {}

  async openDisputes(): Promise<number> {
    return this.disputes ? this.disputes() : 0;
  }

  /**
   * What the chain says about a Call: the sha256 of its question (hex), whether its stream is a house stream and when the
   * watch window ends (ms). Null when the account is missing. The feeder checks the indexer's question text against this.
   */
  async callFacts(subject: string) {
    const call = await this.client.account<Record<string, unknown>>("onair_calls", subject, "Call");
    if (!call) return null;
    const stream = await this.client.account<Record<string, unknown>>("onair_calls", str(call.stream), "Stream");
    if (!stream) return null;
    const qh = call.question_hash;
    const questionHash = Buffer.from(qh instanceof Uint8Array ? qh : Array.isArray(qh) ? (qh as number[]) : []).toString("hex");
    return { questionHash, isHouse: Boolean(stream.is_house), watchEndsAtMs: Number(call.watch_ends_at ?? 0) * 1000 };
  }

  /** True when a Verdict already exists for the subject (so no model needs to be paid). */
  async verdictExists(subject: string): Promise<boolean> {
    const creator = await this.client.subjectCreator(subject);
    return this.client.existsOwned("onair_proof", await this.client.pdas.proof.verdict(creator, subject));
  }

  async slot(): Promise<number> {
    return Number(await this.client.rpc.getSlot({ commitment: "confirmed" }).send());
  }

  async vaults() {
    const rows = await this.client.accounts<Record<string, unknown>>("quorum_vaults", "Vault");
    return rows.map((r) => ({
      address: r.address,
      kind: Number(r.data.kind),
      mode: Number(r.data.mode),
      free: big(r.data.free),
      reserved: big(r.data.reserved),
      outstanding: big(r.data.outstanding),
      paused: Boolean(r.data.paused),
      totalLoss: big(r.data.total_loss),
    }));
  }

  async perps() {
    const rows = await this.client.accounts<Record<string, unknown>>("onair_perps", "PerpMarket");
    return rows.map((r) => ({
      market: r.address,
      tempoVault: str(r.data.tempo_vault),
      reserved: big(r.data.total_reserved),
      openInterest: big(r.data.oi_long) + big(r.data.oi_short),
      cap: big(r.data.oi_cap),
      settled: Number(r.data.settle_kind) !== 0,
    }));
  }

  async markets() {
    const rows = await this.client.accounts<Record<string, unknown>>("onair_markets", "MarketLink");
    return rows.map((r) => ({
      link: r.address,
      mode: Number(r.data.mode),
      status: Number(r.data.status),
      endTs: Number(r.data.end_ts),
      lpDeposited: big(r.data.lp_deposited),
      lpReturned: big(r.data.lp_returned),
      stage: str(r.data.stage),
      creator: str(r.data.creator),
    }));
  }
}
