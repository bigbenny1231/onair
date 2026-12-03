/**
 * The feed (HTTP + WebSocket) and the watchdog heartbeat on their own thread (P4-06, OFF-HOUSE-KEEPERS-12).
 *
 * The sim loop shares one thread with long synchronous work (physics, a chess judge search, bundle writes); when the feed and the heartbeat
 * lived there, a busy tick delayed /status, WebSocket batches and the heartbeat file. Here the main thread only passes messages:
 *   main -> worker  { t: "event", e }            a feed event to broadcast
 *                   { t: "snap", hello, status }  the latest hello/status documents (served as they are, never computed here)
 *                   { t: "beat" }                 the sim loop made progress
 *                   { t: "close" }
 *   worker -> main  { t: "listening", port }
 * The heartbeat file is written by the worker every second while the sim loop has made progress within `staleMs`: a busy sim does not
 * look dead, a hung one does (the watchdog restarts it).
 */
import { writeFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { FeedServer } from "./feed-server.ts";
import { DiskStore } from "./infra.ts";

export interface FeedWorkerData {
  dataDir: string;
  host: string;
  port: number;
  heartbeatFile: string;
  staleMs: number;
  limits?: { maxClients?: number; maxPerIp?: number; viewersToken?: string };
}

type ToWorker = { t: "event"; e: never } | { t: "snap"; hello: Record<string, unknown>; status: Record<string, unknown> } | { t: "beat" } | { t: "close" };

if (parentPort) {
  const wd = workerData as FeedWorkerData;
  const port = parentPort;
  let hello: Record<string, unknown> = {};
  let status: Record<string, unknown> = {};
  let snapAt = 0;
  let lastProgress = Date.now();
  const server = new FeedServer({ store: new DiskStore(wd.dataDir), hello: () => hello, status: () => ({ ...status, now: Date.now(), snapAgeMs: snapAt ? Date.now() - snapAt : null }), log: (m) => port.postMessage({ t: "log", m }), onViewers: (channels) => port.postMessage({ t: "viewers", channels }) }, wd.limits);
  const beat = () => {
    if (Date.now() - lastProgress > wd.staleMs) return; // the sim loop has stalled: let the heartbeat go stale
    try {
      writeFileSync(wd.heartbeatFile, String(Date.now()));
    } catch {
      // the watchdog notices a stale heartbeat
    }
  };
  const timer = setInterval(beat, 1000);
  port.on("message", (m: ToWorker) => {
    if (m.t === "event") server.publish(m.e);
    else if (m.t === "snap") {
      hello = m.hello;
      status = m.status;
      snapAt = Date.now();
    } else if (m.t === "beat") {
      const first = Date.now() - lastProgress > wd.staleMs;
      lastProgress = Date.now();
      if (first) beat();
    } else if (m.t === "close") {
      clearInterval(timer);
      void server.close().finally(() => process.exit(0));
    }
  });
  server.listen(wd.port, wd.host).then((p) => {
    beat();
    port.postMessage({ t: "listening", port: p });
  });
}
