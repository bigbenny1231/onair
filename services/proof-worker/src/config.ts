import { InputError } from "./worker.js";
import { parseCidrList, type Cidr } from "./sources/cidr.js";

export interface Config {
  port: number;
  host: string;
  token: string | null;
  /** Path prefix the public API is served under (Caddy serves it at /proof), used in frame and clip URLs. */
  publicBase: string;
  dataDir: string;
  ffmpegPath: string;
  callFrameRetentionMs: number;
  intervalSec: number;
  width: number;
  jpegQuality: number;
  clipMode: "copy" | "encode";
  clipSeconds: number;
  closeGraceMs: number;
  repostIntervalMs: number;
  allowFileInputs: boolean;
  store: "local" | "s3";
  chain: "logging" | "solana";
  rpcUrl: string | null;
  feedKeypairs: string[];
  payerKeypair: string | null;
  defaultCreator: string | null;
  proofProgramId: string | null;
  commitment: "confirmed" | "finalized";
  /** LiveKit: egress pushes RTMP to an ffmpeg listener here; {port}, {streamId} and {streamKey} (a per-stream secret the listener demands from the publisher) are filled per stream; the push URL must carry {streamKey}. */
  livekit: { url: string; apiKey: string; apiSecret: string; listenUrl: string; pushUrl: string; portBase: number; ports: number; allowCidrs: Cidr[] } | null;
  /**
   * Studio ingest (PROOF_STUDIO=on). With LiveKit configured, each session gets a LiveKit Ingress
   * (PROOF_STUDIO_LIVEKIT_INPUT rtmp or whip). Otherwise the worker listens for RTMP itself:
   * PROOF_STUDIO_RTMP_LISTEN (where ffmpeg binds) and PROOF_STUDIO_RTMP_PUBLIC (what OBS dials),
   * with {port} and {streamKey} filled per session from PROOF_STUDIO_RTMP_PORT_BASE / _PORTS.
   */
  /** Read X-Forwarded-For (last element) from private peers only; set when the port is reachable through the proxy alone. */
  trustProxy: boolean;
  studio: {
    budget: { dailyLamports: number; perWalletCalls: number; lamportsPerCall: number; walletShare: number; bondMultiple: number; minBondLamports: number; file: string };
    ipLimit: { burst: number; refillS: number };
    ingest: "livekit" | "rtmp" | "mediamtx";
    /**
     * MediaMTX media server (PROOF_MEDIAMTX_RTSP): creators publish to MediaMTX (OBS over RTMP, a phone over WHIP), viewers watch its HLS,
     * and the worker reads each session's frames back over RTSP. Takes precedence over LiveKit and the worker's own RTMP gate.
     */
    mediamtx: { rtspBase: string; publicRtmp: string; publicWhip?: string; publicHls?: string; apiUrl?: string; /** PROOF_MEDIAMTX_API_PASS: Basic worker:<pass> on MediaMTX's control API */ apiPass?: string; /** PROOF_MEDIAMTX_TRANSCODER_PASS: MediaMTX's FFmpeg (phone audio to AAC) publishes to <stream address> over RTSP as transcoder:<pass> */ transcoderPass?: string; /** PROOF_MAX_LIVE_WHIP: phones live at once (each costs one AAC FFmpeg in the mediamtx container); 0 = no cap */ maxLiveWhip: number } | null;
    /** Live sessions are written here and reloaded at start, so a restart does not drop an open session (D). */
    sessionFile: string;
    livekitInput: "rtmp" | "whip";
    rtmp: { listenUrl: string; publicUrl: string; portBase: number; ports: number };
    coreProgramId: string;
    callsProgramId?: string;
    /** the worker's name in signed Studio messages (aud); required with PROOF_CHAIN=solana */
    audience?: string;
    replayFile: string;
    limits: { minStartIntervalMs: number; maxStartsPerHour: number; idleMs: number; noFrameIdleMs: number; maxSessionMs: number; maxCallsPerSession: number };
  } | null;
}

function num(v: string | undefined, def: number, what: string, min = 0): number {
  if (v === undefined || v.trim() === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new Error(`${what} must be a number >= ${min}`);
  return n;
}

const s = (v: string | undefined) => (v?.trim() ? v.trim() : null);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const chain = (env.PROOF_CHAIN ?? "logging") as Config["chain"];
  if (chain !== "logging" && chain !== "solana") throw new Error("PROOF_CHAIN must be logging or solana");
  const store = (env.PROOF_STORE ?? "local") as Config["store"];
  if (store !== "local" && store !== "s3") throw new Error("PROOF_STORE must be local or s3");
  const clipMode = (env.PROOF_CLIP_MODE ?? "copy") as Config["clipMode"];
  if (clipMode !== "copy" && clipMode !== "encode") throw new Error("PROOF_CLIP_MODE must be copy or encode");
  const lkUrl = s(env.LIVEKIT_URL);
  const cfg: Config = {
    port: num(env.PORT, 8791, "PORT", 1),
    host: env.HOST ?? "0.0.0.0",
    token: s(env.PROOF_WORKER_TOKEN),
    publicBase: (env.PROOF_PUBLIC_BASE ?? "").replace(/\/+$/, ""),
    dataDir: env.PROOF_DATA_DIR ?? "/data",
    ffmpegPath: env.FFMPEG_PATH ?? "ffmpeg",
    callFrameRetentionMs: num(env.PROOF_CALL_FRAME_RETENTION_MS, 30 * 3_600_000, "PROOF_CALL_FRAME_RETENTION_MS"),
    intervalSec: num(env.PROOF_FRAME_INTERVAL_SEC, 2, "PROOF_FRAME_INTERVAL_SEC", 0.5),
    width: num(env.PROOF_FRAME_WIDTH, 1280, "PROOF_FRAME_WIDTH", 16),
    jpegQuality: num(env.PROOF_JPEG_QUALITY, 4, "PROOF_JPEG_QUALITY", 2),
    clipMode,
    clipSeconds: num(env.PROOF_CLIP_SECONDS, 12, "PROOF_CLIP_SECONDS", 2),
    closeGraceMs: num(env.PROOF_CLOSE_GRACE_MS, 1500, "PROOF_CLOSE_GRACE_MS"),
    repostIntervalMs: num(env.PROOF_REPOST_INTERVAL_MS, 60_000, "PROOF_REPOST_INTERVAL_MS"),
    allowFileInputs: env.PROOF_ALLOW_FILE_INPUTS === "true",
    store,
    chain,
    rpcUrl: s(env.SOLANA_RPC_URL),
    feedKeypairs: (env.PROOF_FEED_KEYPAIRS ?? "").split(",").map((x) => x.trim()).filter(Boolean),
    payerKeypair: s(env.PROOF_PAYER_KEYPAIR),
    defaultCreator: s(env.PROOF_DEFAULT_CREATOR),
    proofProgramId: s(env.ONAIR_PROOF_PROGRAM_ID),
    commitment: env.PROOF_COMMITMENT === "finalized" ? "finalized" : "confirmed",
    livekit: lkUrl
      ? {
          url: lkUrl,
          apiKey: s(env.LIVEKIT_API_KEY) ?? "",
          apiSecret: s(env.LIVEKIT_API_SECRET) ?? "",
          listenUrl: env.PROOF_RTMP_LISTEN_URL ?? "rtmp://0.0.0.0:{port}/live/{streamKey}",
          pushUrl: s(env.PROOF_RTMP_PUSH_URL) ?? "",
          portBase: num(env.PROOF_RTMP_PORT_BASE, 1935, "PROOF_RTMP_PORT_BASE", 1),
          ports: num(env.PROOF_RTMP_PORTS, 16, "PROOF_RTMP_PORTS", 1),
          // the LiveKit egress range that may push to the listeners (empty: any address)
          allowCidrs: parseCidrList(env.PROOF_RTMP_ALLOW_CIDRS),
        }
      : null,
    trustProxy: env.PROOF_TRUST_PROXY === "true",
    studio: env.PROOF_STUDIO === "on"
      ? {
          ipLimit: { burst: num(env.PROOF_STUDIO_IP_BURST, 30, "PROOF_STUDIO_IP_BURST", 1), refillS: num(env.PROOF_STUDIO_IP_REFILL_S, 2, "PROOF_STUDIO_IP_REFILL_S", 1) },
          ingest: s(env.PROOF_MEDIAMTX_RTSP) ? "mediamtx" : lkUrl ? "livekit" : "rtmp",
          mediamtx: s(env.PROOF_MEDIAMTX_RTSP)
            ? {
                rtspBase: s(env.PROOF_MEDIAMTX_RTSP)!.replace(/\/+$/, ""),
                publicRtmp: (s(env.PROOF_PUBLIC_RTMP) ?? "").replace(/\/+$/, ""),
                publicWhip: s(env.PROOF_PUBLIC_WHIP)?.replace(/\/+$/, ""),
                publicHls: s(env.PROOF_PUBLIC_HLS)?.replace(/\/+$/, ""),
                apiUrl: s(env.PROOF_MEDIAMTX_API)?.replace(/\/+$/, ""),
                apiPass: s(env.PROOF_MEDIAMTX_API_PASS) ?? undefined,
                transcoderPass: s(env.PROOF_MEDIAMTX_TRANSCODER_PASS) ?? undefined,
                maxLiveWhip: num(env.PROOF_MAX_LIVE_WHIP, 10, "PROOF_MAX_LIVE_WHIP", 0),
              }
            : null,
          sessionFile: env.PROOF_STUDIO_SESSION_FILE ?? `${env.PROOF_DATA_DIR ?? "/data"}/studio-sessions.json`,
          livekitInput: env.PROOF_STUDIO_LIVEKIT_INPUT === "whip" ? "whip" : "rtmp",
          rtmp: {
            listenUrl: env.PROOF_STUDIO_RTMP_LISTEN ?? "rtmp://0.0.0.0:{port}/live/{streamKey}",
            publicUrl: env.PROOF_STUDIO_RTMP_PUBLIC ?? "rtmp://127.0.0.1:{port}/live",
            portBase: num(env.PROOF_STUDIO_RTMP_PORT_BASE, 1955, "PROOF_STUDIO_RTMP_PORT_BASE", 1),
            ports: num(env.PROOF_STUDIO_RTMP_PORTS, 8, "PROOF_STUDIO_RTMP_PORTS", 1),
          },
          coreProgramId: s(env.ONAIR_CORE_PROGRAM_ID) ?? "7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79",
          callsProgramId: s(env.ONAIR_CALLS_PROGRAM_ID) ?? undefined,
          audience: s(env.PROOF_STUDIO_AUDIENCE) ?? undefined,
          // the payer's daily spend cap (P6-15): 0 turns a limit off
          budget: {
            dailyLamports: num(env.PROOF_PAYER_DAILY_LAMPORTS, 500_000_000, "PROOF_PAYER_DAILY_LAMPORTS"),
            perWalletCalls: num(env.PROOF_PAYER_WALLET_DAILY_CALLS, 400, "PROOF_PAYER_WALLET_DAILY_CALLS"),
            lamportsPerCall: num(env.PROOF_PAYER_LAMPORTS_PER_CALL, 2_500_000, "PROOF_PAYER_LAMPORTS_PER_CALL", 1),
            // Free coverage needs a real on-chain creator bond of at least PROOF_PAYER_MIN_BOND_LAMPORTS (0.1 SOL; 0 = everyone is covered, for a localnet):
            // a farm of wallets then costs real stake. One bonded wallet may use PROOF_PAYER_WALLET_SHARE of the day. A creator without a bond prepays its
            // calls from its own wallet (POST /studio/credit), so it is never locked out and never costs the payer anything.
            walletShare: Number(env.PROOF_PAYER_WALLET_SHARE ?? 0.2) || 0.2,
            // L4: a bonded wallet also spends at most PROOF_PAYER_BOND_MULTIPLE x its real bond a day (a farm of bonded wallets must lock more than it burns); 0 = off
            bondMultiple: Number(env.PROOF_PAYER_BOND_MULTIPLE ?? 0.5),
            minBondLamports: num(env.PROOF_PAYER_MIN_BOND_LAMPORTS, 100_000_000, "PROOF_PAYER_MIN_BOND_LAMPORTS"),
            file: env.PROOF_PAYER_BUDGET_FILE ?? `${env.PROOF_DATA_DIR ?? "/data"}/payer-budget.json`,
          },
          replayFile: env.PROOF_STUDIO_REPLAY_FILE ?? `${env.PROOF_DATA_DIR ?? "/data"}/studio-replay.log`,
          limits: {
            minStartIntervalMs: num(env.PROOF_STUDIO_MIN_START_INTERVAL_MS, 10_000, "PROOF_STUDIO_MIN_START_INTERVAL_MS"),
            maxStartsPerHour: num(env.PROOF_STUDIO_MAX_STARTS_PER_HOUR, 20, "PROOF_STUDIO_MAX_STARTS_PER_HOUR", 1),
            idleMs: num(env.PROOF_STUDIO_IDLE_MS, 15 * 60_000, "PROOF_STUDIO_IDLE_MS", 1000),
            // a session that never received a frame: closed after 3 minutes so a stale burner wallet does not hold an ingest port for 15
            noFrameIdleMs: num(env.PROOF_STUDIO_NO_FRAME_IDLE_MS, 3 * 60_000, "PROOF_STUDIO_NO_FRAME_IDLE_MS", 1000),
            maxSessionMs: num(env.PROOF_STUDIO_MAX_SESSION_MS, 12 * 3_600_000, "PROOF_STUDIO_MAX_SESSION_MS", 1000),
            maxCallsPerSession: num(env.PROOF_STUDIO_MAX_CALLS, 200, "PROOF_STUDIO_MAX_CALLS", 1),
          },
        }
      : null,
  };
  if (chain === "solana") {
    if (!cfg.rpcUrl) throw new Error("PROOF_CHAIN=solana needs SOLANA_RPC_URL");
    if (!cfg.feedKeypairs.length) throw new Error("PROOF_CHAIN=solana needs PROOF_FEED_KEYPAIRS (keypair file paths)");
  }
  if (cfg.livekit && (!cfg.livekit.apiKey || !cfg.livekit.apiSecret || !cfg.livekit.pushUrl)) {
    throw new Error("LIVEKIT_URL needs LIVEKIT_API_KEY, LIVEKIT_API_SECRET and PROOF_RTMP_PUSH_URL");
  }
  if (cfg.livekit && cfg.livekit.listenUrl.includes("{streamKey}") && !cfg.livekit.pushUrl.includes("{streamKey}")) {
    throw new Error("PROOF_RTMP_PUSH_URL must contain {streamKey} (the listener only accepts a publisher that uses it), e.g. rtmp://host:{port}/live/{streamKey}");
  }
  const mtx = cfg.studio?.mediamtx;
  if (mtx) {
    if (!/^rtsp:\/\//.test(mtx.rtspBase)) throw new Error("PROOF_MEDIAMTX_RTSP must be rtsp://host:port (MediaMTX's internal RTSP listener)");
    // a host is required: OBS and the app are handed this server, and "rtmp://:1955" or "rtmp:///" would reach nothing
    if (!/^rtmps?:\/\/[^/:]+/.test(mtx.publicRtmp)) throw new Error("PROOF_MEDIAMTX_RTSP needs PROOF_PUBLIC_RTMP, the RTMP server OBS dials (rtmp://<public host>:<port>)");
    // MediaMTX's control API is behind its HTTP auth (deploy/mediamtx.yml): without the password every kick would be refused
    if (mtx.apiUrl && !mtx.apiPass) throw new Error("PROOF_MEDIAMTX_API needs PROOF_MEDIAMTX_API_PASS (the worker's password on MediaMTX's control API)");
    if (mtx.apiPass && mtx.apiPass.length < 16) throw new Error("PROOF_MEDIAMTX_API_PASS must be at least 16 characters");
    if (mtx.publicWhip && !/^https?:\/\//.test(mtx.publicWhip)) throw new Error("PROOF_PUBLIC_WHIP must be an http(s) URL");
    // a phone's WHIP publish reaches viewers only through MediaMTX's FFmpeg (Opus -> AAC), whose RTSP publish the worker allows with this password
    if (mtx.publicWhip && !mtx.transcoderPass) throw new Error("PROOF_PUBLIC_WHIP needs PROOF_MEDIAMTX_TRANSCODER_PASS (the password of MediaMTX's AAC transcoder, MEDIAMTX_TRANSCODER_PASS in deploy/.env)");
    if (mtx.transcoderPass && mtx.transcoderPass.length < 16) throw new Error("PROOF_MEDIAMTX_TRANSCODER_PASS must be at least 16 characters");
    if (mtx.publicHls && !/^https?:\/\//.test(mtx.publicHls)) throw new Error("PROOF_PUBLIC_HLS must be an http(s) URL");
  }
  if (cfg.studio && chain === "solana" && !cfg.payerKeypair) {
    throw new Error("PROOF_STUDIO=on with PROOF_CHAIN=solana needs a dedicated PROOF_PAYER_KEYPAIR (it pays FrameRoot rent; never the feed key)");
  }
  if (cfg.studio && chain === "solana" && !cfg.studio.audience) {
    throw new Error("PROOF_STUDIO=on with PROOF_CHAIN=solana needs PROOF_STUDIO_AUDIENCE (this worker's public URL; Studio requests must sign it as aud)");
  }
  return cfg;
}

const LIVE_SCHEMES = new Set(["rtmp:", "rtmps:", "srt:", "rtsp:", "http:", "https:"]);

/** Which inputs POST /streams may hand to ffmpeg: network streams always, local files only if allowed. */
export function checkSourceUrl(url: string, allowFiles: boolean) {
  let scheme: string | null = null;
  try {
    scheme = new URL(url).protocol;
  } catch {
    scheme = null;
  }
  if (scheme && LIVE_SCHEMES.has(scheme)) return;
  if (allowFiles && (scheme === "file:" || url.startsWith("/"))) return;
  throw new InputError("source.url must be rtmp(s), srt, rtsp or http(s)" + (allowFiles ? " or a local file" : ""));
}
