import { address } from "@solana/kit";
import type { ChainAdapter } from "./chain/adapter.js";
import { LoggingChainAdapter } from "./chain/logging.js";
import { FeedKeyDeriver, loadMasterSeedFromKeypairFile } from "./feedkey.js";
import { loadKeypairFile, SolanaChainAdapter } from "./chain/solana.js";
import { solanaChainReader } from "./chain/calls.js";
import { randomBytes } from "node:crypto";
import { checkSourceUrl, loadConfig, type Config } from "./config.js";
import { JsonLogger } from "./log.js";
import { createProofServer } from "./server.js";
import { FfmpegFrameSource } from "./sources/ffmpeg.js";
import { IngressClient, IngressInput } from "livekit-server-sdk";
import { LiveKitFrameSource, lkClients } from "./sources/livekit.js";
import { PayerBudget } from "./budget.js";
import { livekitIngress, mediamtxApi, mediamtxIngress, rtmpIngress, StudioSessions, type StudioIngress } from "./studio.js";
import type { FrameSource } from "./sources/types.js";
import { CallStore, LocalDiskBlobStore } from "./store.js";
import { ProofWorker, type StreamSpec } from "./worker.js";

/** Builds the frame source for a stream: ffmpeg on a URL, or LiveKit egress into an ffmpeg listener. */
export function sourceFactory(cfg: Config) {
  const lk = cfg.livekit ? lkClients(cfg.livekit.url, cfg.livekit.apiKey, cfg.livekit.apiSecret) : null;
  const portOf = new Map<string, number>();
  // One secret per LiveKit stream: the listener only accepts a publisher that uses it in the RTMP path.
  const keyOf = new Map<string, string>();
  const ffmpeg = (input: string, segmentsDir: string, extra: Partial<ConstructorParameters<typeof FfmpegFrameSource>[0]> = {}) =>
    new FfmpegFrameSource({
      input,
      ffmpegPath: cfg.ffmpegPath,
      intervalSec: cfg.intervalSec,
      width: cfg.width,
      quality: cfg.jpegQuality,
      segmentsDir,
      clipMode: cfg.clipMode,
      ...extra,
    });
  return (spec: StreamSpec, segmentsDir: string): FrameSource => {
    if (spec.source.kind === "url") {
      // A local file stands in for a stream: stamp frames on stream time from now unless told otherwise.
      const isFile = /^(\/|file:)/.test(spec.source.url);
      // MediaMTX's RTSP inside the compose network: interleaved TCP (no UDP port pairs through Docker), and a dead connection times out in 10 s.
      const rtsp = /^rtsp:\/\//i.test(spec.source.url) ? { inputArgs: ["-rtsp_transport", "tcp", "-timeout", "10000000"] } : {};
      return ffmpeg(spec.source.url, segmentsDir, {
        ...rtsp,
        realtime: spec.source.realtime,
        timestamps: spec.source.timestamps ?? (isFile ? "stream" : "wallclock"),
        ...(spec.source.listen ? { listen: true } : {}),
      });
    }
    if (!lk || !cfg.livekit) throw new Error("LiveKit is not configured (LIVEKIT_URL)");
    let port = portOf.get(spec.streamId);
    if (port === undefined) {
      const used = new Set(portOf.values());
      for (let p = cfg.livekit.portBase; p < cfg.livekit.portBase + cfg.livekit.ports; p++) if (!used.has(p)) {
        port = p;
        break;
      }
      if (port === undefined) throw new Error("no free RTMP listener port for another LiveKit stream");
      portOf.set(spec.streamId, port);
    }
    let key = keyOf.get(spec.streamId);
    if (!key) keyOf.set(spec.streamId, (key = randomBytes(18).toString("base64url").replace(/[-_]/g, "x")));
    const fill = (t: string) => t.replaceAll("{port}", String(port)).replaceAll("{streamId}", spec.streamId).replaceAll("{streamKey}", key!);
    return new LiveKitFrameSource({
      room: spec.source.room,
      identity: spec.source.identity,
      allowScreenShare: spec.source.allowScreenShare === true,
      rooms: lk.rooms,
      egress: lk.egress,
      listenUrl: fill(cfg.livekit.listenUrl),
      pushUrl: fill(cfg.livekit.pushUrl),
      makeListener: (listenUrl) => ffmpeg(listenUrl, segmentsDir, { listen: true, allowCidrs: cfg.livekit!.allowCidrs }),
    });
  };
}

async function main() {
  const cfg = loadConfig();
  const logger = new JsonLogger([cfg.token ?? undefined, cfg.livekit?.apiSecret, cfg.studio?.mediamtx?.apiPass, cfg.studio?.mediamtx?.transcoderPass]);
  if (!cfg.token && process.env.PROOF_ALLOW_NO_AUTH !== "true") {
    logger.log("error", "PROOF_WORKER_TOKEN is required (set PROOF_ALLOW_NO_AUTH=true only for local development)");
    process.exit(1);
  }
  if (cfg.store !== "local") {
    // The BlobStore interface is ready for an S3-compatible store; no adapter ships until there is an account.
    logger.log("error", "PROOF_STORE=s3 is not available yet; use local");
    process.exit(1);
  }
  // per-creator feed keys derive from the first static feed keypair's private seed (feedkey.ts)
  const feedDeriver = cfg.chain === "solana" ? new FeedKeyDeriver(loadMasterSeedFromKeypairFile(cfg.feedKeypairs[0]!)) : undefined;
  let chain: ChainAdapter;
  if (cfg.chain === "solana") {
    const feedSigners = await Promise.all(cfg.feedKeypairs.map(loadKeypairFile));
    chain = new SolanaChainAdapter({
      rpcUrl: cfg.rpcUrl!,
      feedSigners,
      feedDeriver,
      payer: cfg.payerKeypair ? await loadKeypairFile(cfg.payerKeypair) : undefined,
      defaultCreator: cfg.defaultCreator ?? undefined,
      proofProgramId: cfg.proofProgramId ? address(cfg.proofProgramId) : undefined,
      commitment: cfg.commitment,
      logger,
    });
  } else chain = new LoggingChainAdapter(logger);

  const store = new LocalDiskBlobStore(cfg.dataDir);
  const worker = new ProofWorker({
    store,
    calls: new CallStore(cfg.dataDir),
    chain,
    dataDir: cfg.dataDir,
    makeSource: sourceFactory(cfg),
    logger,
    closeGraceMs: cfg.closeGraceMs,
    callFrameRetentionMs: cfg.callFrameRetentionMs,
    requireVerified: cfg.chain === "solana",
    clipSeconds: cfg.clipSeconds,
    ffmpegPath: cfg.ffmpegPath,
  });
  const repost = cfg.repostIntervalMs > 0 ? setInterval(() => void worker.retryFailed(), cfg.repostIntervalMs) : null;
  repost?.unref();

  // Studio: the creator's browser starts its own ingest with a wallet signature (see studio.ts).
  let studio: StudioSessions | undefined;
  if (cfg.studio) {
    let ingress: StudioIngress;
    if (cfg.studio.ingest === "mediamtx") {
      const m = cfg.studio.mediamtx!;
      ingress = mediamtxIngress({ ...m, api: m.apiUrl ? mediamtxApi(m.apiUrl, m.apiPass) : undefined });
    } else if (cfg.studio.ingest === "livekit") {
      const lk = cfg.livekit!;
      const ic = new IngressClient(lk.url, lk.apiKey, lk.apiSecret);
      ingress = livekitIngress({
        createIngress: async (input, o) => {
          const i = await ic.createIngress(input === "whip" ? IngressInput.WHIP_INPUT : IngressInput.RTMP_INPUT, o);
          return { ingressId: i.ingressId, url: i.url, streamKey: i.streamKey };
        },
        deleteIngress: (id) => ic.deleteIngress(id),
      }, cfg.studio.livekitInput);
    } else ingress = rtmpIngress(cfg.studio.rtmp);
    const feedKeys = cfg.chain === "solana" ? (await Promise.all(cfg.feedKeypairs.map(loadKeypairFile))).map((k) => k.address as string) : [];
    studio = new StudioSessions({
      worker, ingress, feedKeys, feedDeriver, coreProgram: address(cfg.studio.coreProgramId),
      audience: cfg.studio.audience, replayFile: cfg.studio.replayFile, limits: cfg.studio.limits, sessionFile: cfg.studio.sessionFile,
      mediaApiPass: cfg.studio.mediamtx?.apiPass, transcoderPass: cfg.studio.mediamtx?.transcoderPass, maxLiveWhip: cfg.studio.mediamtx?.maxLiveWhip, log: (level, msg, fields) => logger.log(level, msg, fields),
      budget: cfg.chain === "solana" ? new PayerBudget({ ...cfg.studio.budget, alert: (m) => logger.log("warn", m) }) : undefined,
      // the payer's address is where a creator without a bond prepays its frame fees; with no separate payer the first feed key pays
      ...(cfg.chain === "solana" ? { minBondLamports: cfg.studio.budget.minBondLamports, coverPlayBonds: cfg.studio.budget.bondMultiple === 0, callFeeLamports: cfg.studio.budget.lamportsPerCall, payerAddress: cfg.payerKeypair ? (await loadKeypairFile(cfg.payerKeypair)).address as string : feedKeys[0] } : {}),
      chain: cfg.chain === "solana" ? solanaChainReader({ rpcUrl: cfg.rpcUrl!, coreProgramId: cfg.studio.coreProgramId, callsProgramId: cfg.studio.callsProgramId, commitment: cfg.commitment }) : undefined,
    });
  }

  const sweeper = setInterval(() => { void studio?.sweep(); void worker.pruneFrames().catch(() => undefined); }, 60_000);
  sweeper.unref();
  // MediaMTX's publishers, for the auth hook's one-encoder-at-a-time check and phone cap (the hook itself cannot ask MediaMTX)
  const publishersWatch = setInterval(() => void studio?.refreshPublishers(), 2_000);
  publishersWatch.unref();
  const server = createProofServer(worker, store, cfg.token, logger, {
    studio,
    trustProxy: cfg.trustProxy,
    studioIpLimit: cfg.studio?.ipLimit,
    publicBase: cfg.publicBase,
    allowedSources: (src) => {
      const s = src as { kind: string; url?: string };
      if (s.kind === "url") checkSourceUrl(s.url ?? "", cfg.allowFileInputs);
    },
  });
  // Sessions saved before a restart come back first (a file read, no chain calls), so the creator's open calls get frames again (D).
  if (studio) {
    const restored = await studio.restore().catch((e) => { logger.log("warn", "studio sessions not restored", { error: e instanceof Error ? e.message : String(e) }); return 0; });
    if (restored) logger.log("info", "studio sessions restored", { sessions: restored });
  }
  // Listen first, then recover (C): reposting closed calls can take minutes against a slow RPC, and the Studio (end live, open calls) must
  // answer meanwhile. closeCall() is idempotent per call, so a request racing the recovery is safe.
  server.listen(cfg.port, cfg.host, () => logger.log("info", "proof worker listening", { port: cfg.port, chain: chain.kind, store: store.kind }));
  void worker.recover()
    .then(() => logger.log("info", "proof worker recovery done"))
    .catch((e) => logger.log("error", "proof worker recovery failed", { error: e instanceof Error ? e.message : String(e) }));

  const stop = async () => {
    logger.log("info", "proof worker stopping");
    if (repost) clearInterval(repost);
    clearInterval(sweeper);
    clearInterval(publishersWatch);
    server.close();
    await studio?.shutdown();
    await worker.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

if (process.argv[1] && /main\.(t|j)s$/.test(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`proof worker failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
