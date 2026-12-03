/** Main-thread side of the feed worker (see feed-worker.ts): same publish/listen/close surface as FeedServer, everything by message passing. */
import { Worker } from "node:worker_threads";
import type { ChannelName } from "@onair/house-sim";
import type { FeedEvent } from "./channel.ts";
import type { FeedWorkerData } from "./feed-worker.ts";

export class FeedWorkerHost {
  private worker: Worker | null = null;
  port = 0;
  private readonly data: FeedWorkerData;
  private readonly log: (m: string) => void;
  /** Set when the worker dies on its own (not through close()): the process must not keep running with a dead feed (P4-06). */
  onDied: ((reason: string) => void) | null = null;
  /** The feed thread saw viewers (browsers on /feed, the relay's heartbeat, /watch): the demand gate hears of them here. */
  onViewers: ((channels: ChannelName[]) => void) | null = null;
  private closing = false;

  constructor(data: Omit<FeedWorkerData, "staleMs"> & { staleMs?: number }, log: (m: string) => void) {
    this.data = { staleMs: 10_000, ...data };
    this.log = log;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL("./feed-worker.ts", import.meta.url), { workerData: this.data });
      this.worker = w;
      w.on("message", (m: { t: string; port?: number; m?: string; channels?: ChannelName[] }) => {
        if (m.t === "listening") {
          this.port = m.port!;
          resolve(m.port!);
        } else if (m.t === "log" && m.m) this.log(m.m);
        else if (m.t === "viewers" && Array.isArray(m.channels)) this.onViewers?.(m.channels);
      });
      w.once("error", (e) => {
        this.log(`feed worker error: ${e.message}`);
        reject(e);
        if (!this.closing) this.onDied?.(`feed worker error: ${e.message}`);
      });
      w.once("exit", (code) => {
        if (code !== 0) reject(new Error(`feed worker exited with code ${code}`));
        // After a clean start a worker that exits (crash, out of memory, an uncaught error) takes the live feed with it: say so, so the runner exits
        // and the watchdog or the container restarts it from the last committed window, instead of airing windows nobody can watch.
        if (!this.closing) this.onDied?.(`feed worker exited with code ${code}`);
      });
    });
  }

  publish(e: FeedEvent): void {
    this.worker?.postMessage({ t: "event", e });
  }

  snapshot(hello: Record<string, unknown>, status: Record<string, unknown>): void {
    this.worker?.postMessage({ t: "snap", hello, status });
  }

  /** The sim loop made progress (feeds the worker's heartbeat). */
  beat(): void {
    this.worker?.postMessage({ t: "beat" });
  }

  async close(): Promise<void> {
    const w = this.worker;
    if (!w) return;
    this.closing = true;
    this.worker = null;
    w.postMessage({ t: "close" });
    await new Promise<void>((r) => {
      const t = setTimeout(() => void w.terminate().then(() => r()), 3000);
      w.once("exit", () => {
        clearTimeout(t);
        r();
      });
    });
  }
}
