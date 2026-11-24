import { InputError } from "./worker.js";

export interface Config {
  port: number;
  host: string;
  token: string | null;
  /** Path prefix the public API is served under (Caddy serves it at /proof), used in frame and clip URLs. */
  publicBase: string;
  dataDir: string;
  ffmpegPath: string;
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
  /** LiveKit: egress pushes RTMP to an ffmpeg listener here; {port} and {streamId} are filled per stream. */
  livekit: { url: string; apiKey: string; apiSecret: string; listenUrl: string; pushUrl: string; portBase: number; ports: number } | null;
  /**
   * Studio ingest (PROOF_STUDIO=on). With LiveKit configured, each session gets a LiveKit Ingress
   * (PROOF_STUDIO_LIVEKIT_INPUT rtmp or whip). Otherwise the worker listens for RTMP itself:
   * PROOF_STUDIO_RTMP_LISTEN (where ffmpeg binds) and PROOF_STUDIO_RTMP_PUBLIC (what OBS dials),
   * with {port} and {streamKey} filled per session from PROOF_STUDIO_RTMP_PORT_BASE / _PORTS.
   */
  studio: {
    ingest: "livekit" | "rtmp";
    livekitInput: "rtmp" | "whip";
    rtmp: { listenUrl: string; publicUrl: string; portBase: number; ports: number };
    coreProgramId: string;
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
          listenUrl: env.PROOF_RTMP_LISTEN_URL ?? "rtmp://0.0.0.0:{port}/live/{streamId}",
          pushUrl: s(env.PROOF_RTMP_PUSH_URL) ?? "",
          portBase: num(env.PROOF_RTMP_PORT_BASE, 1935, "PROOF_RTMP_PORT_BASE", 1),
          ports: num(env.PROOF_RTMP_PORTS, 16, "PROOF_RTMP_PORTS", 1),
        }
      : null,
    studio: env.PROOF_STUDIO === "on"
      ? {
          ingest: lkUrl ? "livekit" : "rtmp",
          livekitInput: env.PROOF_STUDIO_LIVEKIT_INPUT === "whip" ? "whip" : "rtmp",
          rtmp: {
            listenUrl: env.PROOF_STUDIO_RTMP_LISTEN ?? "rtmp://0.0.0.0:{port}/live/{streamKey}",
            publicUrl: env.PROOF_STUDIO_RTMP_PUBLIC ?? "rtmp://127.0.0.1:{port}/live",
            portBase: num(env.PROOF_STUDIO_RTMP_PORT_BASE, 1955, "PROOF_STUDIO_RTMP_PORT_BASE", 1),
            ports: num(env.PROOF_STUDIO_RTMP_PORTS, 8, "PROOF_STUDIO_RTMP_PORTS", 1),
          },
          coreProgramId: s(env.ONAIR_CORE_PROGRAM_ID) ?? "2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo",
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
