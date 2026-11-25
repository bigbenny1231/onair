/**
 * The Bridge's clock against the chain's (RT-C-7 residual, P6-07). The Bridge stamps and judges events with this machine's
 * clock, so a clock that is minutes off would shift every window edge. The guard asks the cluster for the time of a recent block
 * (`getBlockTime`) at start and every minute: it warns above 1 s of skew and refuses to sign above 2 s. A block time is whole
 * seconds of a block a few hundred ms old, so the chain's "now" is taken as the block second plus half a second.
 */
export const CLOCK_WARN_MS = 1_000;
export const CLOCK_REFUSE_MS = 2_000;
export const CLOCK_CHECK_EVERY_MS = 60_000;
/** The block time is whole seconds of a block already a few hundred ms old: centre the estimate in the second. */
const BLOCK_SECOND_CENTRE_MS = 500;

export type ChainTime = () => Promise<number>;

/** Unix ms of the chain "now" over plain JSON-RPC: the block time of the newest confirmed slot that has one. */
export function rpcChainTime(rpcUrl: string, fetchImpl: typeof fetch = fetch): ChainTime {
  let seq = 0;
  const call = async <T>(method: string, params: unknown[]): Promise<T> => {
    const res = await fetchImpl(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }) });
    if (!res.ok) throw new Error(`rpc ${res.status}`);
    const j = (await res.json()) as { error?: { message: string }; result?: T };
    if (j.error) throw new Error(j.error.message);
    return j.result as T;
  };
  const once = async () => {
    const slot = await call<number>("getSlot", [{ commitment: "confirmed" }]);
    // a skipped slot has no time: step back a few
    for (let back = 0; back < 4; back++) {
      try {
        const t = await call<number | null>("getBlockTime", [slot - back]);
        if (typeof t === "number" && t > 0) return t * 1000 + BLOCK_SECOND_CENTRE_MS;
      } catch { /* try the previous slot */ }
    }
    throw new Error("the cluster gave no block time");
  };
  // P6-07: one block time is whole seconds of a block that may be 0.4-2 s old on a lagging or load-balanced node, so a single reading can
  // look 2+ s off on a correct clock. The answer is the median of three readings, each taken after the previous one.
  return async () => {
    const xs: number[] = [];
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      try { xs.push(await once()); } catch (e) { last = e; }
    }
    if (!xs.length) throw last instanceof Error ? last : new Error("the cluster gave no block time");
    xs.sort((a, b) => a - b);
    return xs[Math.floor(xs.length / 2)]!;
  };
}

export interface ClockStatus {
  /** this machine minus the chain, ms; undefined until the first successful check */
  skewMs?: number;
  checkedAt?: number;
  /** true while the last known skew is above CLOCK_REFUSE_MS: nothing is signed */
  refusing: boolean;
  warn: boolean;
}

export class ClockGuard {
  private skew: number | undefined;
  private checkedAt: number | undefined;
  private timer: NodeJS.Timeout | null = null;
  private lastNote = "";
  private o: { chainTime: ChainTime; clock?: () => number; log: (s: string) => void; everyMs?: number; confirmDelayMs?: number };
  constructor(o: { chainTime: ChainTime; clock?: () => number; log: (s: string) => void; everyMs?: number; confirmDelayMs?: number }) { this.o = o; }

  /** One measurement: this machine minus the chain, ms (the answer was produced between the two local readings). */
  private async measure(): Promise<number> {
    const before = this.now();
    const chain = await this.o.chainTime();
    const after = this.now();
    return (before + after) / 2 - chain;
  }

  private now(): number { return (this.o.clock ?? Date.now)(); }

  /** One check. A cluster that cannot be reached keeps the last known skew (and says so once). */
  async check(): Promise<ClockStatus> {
    try {
      let skew = await this.measure();
      // P6-07: a refusal stops signing for a minute, so a reading above the limit is confirmed by a second one a moment later
      // (a lagging node answers late once, not twice); the smaller of the two is kept, and both raw numbers are logged.
      if (Math.abs(skew) > CLOCK_REFUSE_MS) {
        await new Promise((r) => setTimeout(r, this.o.confirmDelayMs ?? 250));
        const again = await this.measure();
        this.o.log(`[clock] skew readings ${Math.round(skew)} ms then ${Math.round(again)} ms`);
        if (Math.abs(again) < Math.abs(skew)) skew = again;
      }
      this.skew = skew;
      this.checkedAt = this.now();
      const abs = Math.abs(this.skew);
      if (abs > CLOCK_REFUSE_MS) this.note(`[clock] this machine's clock is ${Math.round(this.skew)} ms from the chain's; the Bridge signs nothing until it is synced (NTP)`);
      else if (abs > CLOCK_WARN_MS) this.note(`[clock] this machine's clock is ${Math.round(this.skew)} ms from the chain's; sync it (NTP) before it passes ${CLOCK_REFUSE_MS} ms`);
      else this.lastNote = "";
    } catch (e) {
      this.note(`[clock] could not read the chain time (${(e as Error).message}); keeping the last known skew`);
    }
    return this.status();
  }

  private note(s: string): void {
    if (s === this.lastNote) return;
    this.lastNote = s;
    this.o.log(s);
  }

  status(): ClockStatus {
    const abs = this.skew === undefined ? 0 : Math.abs(this.skew);
    return { skewMs: this.skew, checkedAt: this.checkedAt, refusing: abs > CLOCK_REFUSE_MS, warn: abs > CLOCK_WARN_MS };
  }
  /** Is signing allowed right now? */
  refusing(): boolean { return this.status().refusing; }

  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), this.o.everyMs ?? CLOCK_CHECK_EVERY_MS);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
