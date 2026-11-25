/** A Studio session that never published must still stop: the frame queue ends when the listening source closes (found by test:e2e:studio hanging in endLive). */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { ProofWorker } from "../src/worker.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { loadConfig } from "../src/config.js";
import { sourceFactory } from "../src/main.js";

it("stopStream returns for an RTMP listen source nobody published to", async () => {
  const dir = mkdtempSync(`${tmpdir()}/rtmp-stop-`);
  const cfg = loadConfig({ PROOF_DATA_DIR: dir, PROOF_WORKER_TOKEN: "tok-123456", PROOF_STUDIO: "on", PROOF_STUDIO_RTMP_PORT_BASE: "19585", PROOF_STUDIO_RTMP_PORTS: "2", PROOF_STUDIO_RTMP_LISTEN: "rtmp://127.0.0.1:{port}/live/{streamKey}" });
  const store = new LocalDiskBlobStore(dir);
  const worker = new ProofWorker({ store, calls: new CallStore(dir), chain: new LoggingChainAdapter(), dataDir: dir, makeSource: sourceFactory(cfg), closeGraceMs: 0 });
  worker.startStream({ streamId: "s1", creator: "11111111111111111111111111111111", source: { kind: "url", url: "rtmp://127.0.0.1:19585/live/KEY", listen: true } as never });
  await new Promise((r) => setTimeout(r, 300));
  const stopped = await Promise.race([worker.stopStream("s1"), new Promise<string>((r) => setTimeout(() => r("hung"), 8000))]);
  expect(stopped).toBe(true);
}, 20_000);
