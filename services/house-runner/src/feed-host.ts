/** Main-thread side of the feed worker (see feed-worker.ts): same publish/listen/close surface as FeedServer, everything by message passing. */
import { Worker } from "node:worker_threads";
import type { FeedEvent } from "./channel.ts";
import type { FeedWorkerData } from "./feed-worker.ts";

export class FeedWorkerHost {
  private worker: Worker | null = null;
  port = 0;
  private readonly data: FeedWorkerData;
  private readonly log: (m: string) => void;

  constructor(data: Omit<FeedWorkerData, "staleMs"> & { staleMs?: number }, log: (m: string) => void) {
    this.data = { staleMs: 10_000, ...data };
    this.log = log;
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL("./feed-worker.ts", import.meta.url), { workerData: this.data });
      this.worker = w;
      w.on("message", (m: { t: string; port?: number; m?: string }) => {
        if (m.t === "listening") {
          this.port = m.port!;
          resolve(m.port!);
        } else if (m.t === "log" && m.m) this.log(m.m);
      });
      w.once("error", (e) => {
        this.log(`feed worker error: ${e.message}`);
        reject(e);
      });
      w.once("exit", (code) => {
        if (code !== 0) reject(new Error(`feed worker exited with code ${code}`));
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
