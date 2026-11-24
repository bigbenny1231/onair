import { signIntent, type ChainAdapter, type Mode } from "../chain/adapter.js";
import type { AgentKey } from "../keys.js";
import { silentLogger, type Logger } from "../log.js";
import { sentinelSeedPerSide } from "./strategies.js";
import type { VaultPolicy, VaultSnapshot } from "./types.js";

export interface CallOpened {
  mode: Mode;
  callId: string;
  streamId: string;
  /** Unix ms when calls lock; a seed after lock is pointless and is skipped. */
  locksAt: number;
}

export interface SeedResult {
  callId: string;
  amountPerSide: string;
  status: "seeded" | "skipped" | "chain_error";
  reason: string;
  tx?: string;
  ms: number;
}

/**
 * Sentinel's routine seeds. A seed is a fill inside the standing allowance the quorum already
 * signed, so it never waits on a model: this class holds no gateway at all. Both sides of a call
 * get the same amount.
 */
export class SentinelSeeder {
  private snapshots = new Map<Mode, VaultSnapshot>();
  private open = new Map<string, Mode>();
  readonly results: SeedResult[] = [];

  constructor(
    private readonly key: AgentKey,
    private readonly chain: ChainAdapter,
    private policy: VaultPolicy,
    private readonly logger: Logger = silentLogger,
    private readonly now: () => number = Date.now,
  ) {}

  setPolicy(p: VaultPolicy) {
    this.policy = p;
  }

  updateSnapshot(s: VaultSnapshot) {
    if (s.kind !== "sentinel") throw new Error("SentinelSeeder takes Sentinel snapshots only");
    this.snapshots.set(s.mode, s);
  }

  openSeeds(mode?: Mode): number {
    let n = 0;
    for (const m of this.open.values()) if (!mode || m === mode) n++;
    return n;
  }

  async onCallOpened(evt: CallOpened): Promise<SeedResult> {
    const t0 = this.now();
    const done = (r: Omit<SeedResult, "ms" | "callId">): SeedResult => {
      const res = { callId: evt.callId, ...r, ms: this.now() - t0 };
      this.results.push(res);
      if (this.results.length > 1000) this.results.shift();
      this.logger.log("info", "sentinel seed", { ...res });
      return res;
    };
    if (this.open.has(evt.callId)) return done({ amountPerSide: "0", status: "skipped", reason: "already_seeded" });
    if (evt.locksAt <= t0) return done({ amountPerSide: "0", status: "skipped", reason: "call_locked" });
    const snap = this.snapshots.get(evt.mode);
    if (!snap) return done({ amountPerSide: "0", status: "skipped", reason: "no_snapshot" });
    const { amount, reason } = sentinelSeedPerSide(snap, this.policy, this.openSeeds(evt.mode));
    if (amount <= 0n) return done({ amountPerSide: "0", status: "skipped", reason });
    const args = { mode: evt.mode, callId: evt.callId, streamId: evt.streamId, amountPerSide: amount.toString() };
    this.open.set(evt.callId, evt.mode);
    // Count the seed against the local snapshot until the next feed snapshot arrives.
    this.snapshots.set(evt.mode, { ...snap, free: snap.free - amount * 2n, outstanding: snap.outstanding + amount * 2n });
    try {
      const tx = await this.chain.seedCall(args, signIntent(this.key, "seedCall", args));
      return done({ amountPerSide: args.amountPerSide, status: "seeded", reason, tx: tx.signature });
    } catch (err) {
      this.open.delete(evt.callId);
      this.snapshots.set(evt.mode, snap);
      return done({ amountPerSide: "0", status: "chain_error", reason: err instanceof Error ? err.message : String(err) });
    }
  }

  onCallSettled(callId: string) {
    this.open.delete(callId);
  }
}
