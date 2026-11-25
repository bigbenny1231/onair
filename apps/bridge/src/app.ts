/** Wires config, vault, source, mapper, transport, recorder, Bridge and local UI together. */
import { join } from "node:path";
import { bytesToHex, randomBytes } from "./bytes.ts";
import { Bridge } from "./bridge.ts";
import { sdkCallChain, type ChainProgramIds } from "./chain.ts";
import { ClockGuard, rpcChainTime, type ChainTime } from "./clockguard.ts";
import { acquireBridgeLock } from "./lock.ts";
import { FileLedger } from "./ledger.ts";
import type { BridgeConfig } from "./config.ts";
import type { FeedKey } from "./keystore.ts";
import { MemoryLog, type Log } from "./log.ts";
import { createMapper } from "./mappers.ts";
import { gameCode, programIdBytes, sessionMessage, ZERO32, type GameId } from "./protocol.ts";
import { SessionRecorder } from "./session.ts";
import { Cs2Source } from "./sources/cs2.ts";
import { LichessSource } from "./sources/lichess.ts";
import { RocketLeagueSource } from "./sources/rocket-league.ts";
import type { GameSource } from "./sources/source.ts";
import { drainOutboxes, LogTransport, Outbox, RelayClient, type Transport, type TransportHooks } from "./transport.ts";
import { LocalUi } from "./ui.ts";
import { hexToBytes } from "./bytes.ts";

export interface AppSecrets {
  key: FeedKey;
  backend: string;
  lichessToken?: string;
  saveLichessToken?: (t: string) => void;
}

export function createSource(c: BridgeConfig, s: AppSecrets): GameSource {
  switch (c.game) {
    case "lichess":
      return new LichessSource({ token: s.lichessToken, username: s.lichessToken ? undefined : c.lichess.username, baseUrl: c.lichess.baseUrl });
    case "rocket-league":
      return new RocketLeagueSource({ url: c.rocketLeague.url });
    case "cs2":
      return new Cs2Source({ enabled: c.cs2.enabled, authToken: c.cs2.authToken ?? "", port: c.cs2.port });
  }
}

export function mapperOptions(c: BridgeConfig): Record<string, unknown> {
  switch (c.game) {
    case "lichess":
      return { delayPlies: c.lichess.delayPlies, userId: c.lichess.username?.toLowerCase() };
    case "rocket-league":
      return { playerName: c.rocketLeague.playerName, maxGapMs: c.rocketLeague.maxGapMs };
    case "cs2":
      return { maxGapMs: c.cs2.maxGapMs };
  }
}

const stamp = (t: number): string => new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export interface RunningApp {
  bridge: Bridge;
  ui: LocalUi | null;
  transport: Transport;
  sessionFile: string;
  logs: MemoryLog;
  stop(): Promise<void>;
}

/** Sign a session frame for an earlier session id (delivering it after a restart). */
function earlierSessionFrame(key: FeedKey, programId: string): (sessionId: string, game: GameId, startedAtMs: number) => TransportHooks["sessionFrame"] {
  return (sessionId, game, startedAtMs) => (nonce, nextSeq, prevDigest) => {
    const msg = sessionMessage({ programId: programIdBytes(programId), sessionId: hexToBytes(sessionId), game: gameCode(game), startedAtMs: BigInt(startedAtMs), nextSeq: BigInt(nextSeq), prevDigest: nextSeq === 1 ? ZERO32 : prevDigest, relayNonce: nonce });
    return { type: "session", feedKey: key.publicKeyBase58, sessionId, game, msg: bytesToHex(msg), sig: bytesToHex(key.sign(msg)), bridgeVersion: "0.1.0" };
  };
}

/**
 * The Grade F settle message is bound to the proof config's cluster tag, which the Bridge reads from chain (ONAIR_RPC_URL). With no RPC it would sign a zero tag, and once
 * the admin sets a tag the settler refuses every settle of this Bridge: calls stay open and the only trace is a log line. So a Bridge that talks to a relay other than a
 * local one must have an RPC; a loopback relay (a local test run) may go without. Returns why this configuration is refused, or null.
 */
export function clusterTagProblem(c: Pick<BridgeConfig, "relayUrl" | "rpcUrl">): string | null {
  if (!c.relayUrl || c.rpcUrl) return null;
  let host = "";
  try { host = new URL(c.relayUrl).hostname.replace(/^\[|\]$/g, ""); } catch { return `relay URL ${c.relayUrl} is not a valid URL`; }
  const local = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  return local ? null : "ONAIR_RPC_URL (the cluster's RPC) is required with a relay that is not local: the Bridge reads the proof config's cluster tag from chain, and without it every settle it signs would be refused once a tag is set (calls would stay open)";
}

export async function startApp(o: { dir: string; config: BridgeConfig; secrets: AppSecrets; log: Log; source?: GameSource; uiPort?: number; /** tests */ chainTime?: ChainTime }): Promise<RunningApp> {
  const tagProblem = clusterTagProblem(o.config);
  if (tagProblem) throw new Error(tagProblem);
  // One Bridge per data folder: the ledger and the outbox are not shared safely (P6-18).
  const lock = acquireBridgeLock(o.dir);
  try {
    return await startLocked(o, lock);
  } catch (e) {
    lock.release();
    throw e;
  }
}

async function startLocked(o: Parameters<typeof startApp>[0], lock: { release(): void }): Promise<RunningApp> {
  const c = o.config;
  const logs = new MemoryLog(500, o.log);
  const log = logs.log;
  const sessionId = randomBytes(16);
  const sid = bytesToHex(sessionId);
  const sessionFile = join(o.dir, "sessions", `${stamp(Date.now())}-${sid.slice(0, 12)}.jsonl`);
  const outboxDir = join(o.dir, "outbox");

  if (c.relayUrl) {
    const n = Outbox.list(outboxDir).length;
    if (n > 0) {
      log(`[relay] delivering ${n} earlier session(s) first`);
      await drainOutboxes({ dir: outboxDir, url: c.relayUrl, feedKey: o.secrets.key.publicKeyBase58, sessionFrame: earlierSessionFrame(o.secrets.key, c.programId), log, timeoutMs: 10_000 });
    }
  }
  const outbox = c.relayUrl ? new Outbox(outboxDir, { sessionId: sid, feedKey: o.secrets.key.publicKeyBase58, game: c.game, recording: sessionFile, ackSeq: 0, lastSeq: 0, pendingSettles: [], closed: false }) : undefined;
  const transport: Transport = c.relayUrl
    ? new RelayClient({ url: c.relayUrl, feedKey: o.secrets.key.publicKeyBase58, sessionId: sid, outbox })
    : new LogTransport(join(o.dir, "relay-log", `${sid.slice(0, 12)}.jsonl`));
  const source = o.source ?? createSource(c, o.secrets);
  const mapper = createMapper(c.game, mapperOptions(c));
  const recorder = new SessionRecorder(sessionFile);
  // RT-C-7 (P6-07): with an RPC configured, this machine's clock is held against the chain's (refuse above 2 s, warn above 1 s).
  const chainTime = o.chainTime ?? (c.rpcUrl ? rpcChainTime(c.rpcUrl) : undefined);
  const clockGuard = chainTime ? new ClockGuard({ chainTime, log }) : undefined;
  const bridge = new Bridge({ key: o.secrets.key, game: c.game, source, mapper, transport, recorder, log, programId: c.programId, maxLagMs: c.maxLagMs, sessionId, ledger: new FileLedger(join(o.dir, "settled-subjects.jsonl")), chain: c.rpcUrl ? sdkCallChain(c.rpcUrl, { proof: c.programId, ...programIdsFromEnv() }) : undefined, trustRelayCalls: c.trustRelayCalls, clockGuard });
  let ui: LocalUi | null = null;
  if (c.ui) {
    ui = new LocalUi({ bridge, source, transport, feedKey: o.secrets.key.publicKeyBase58, keyBackend: o.secrets.backend, logs, sessionFile, saveLichessToken: o.secrets.saveLichessToken, allowTestCalls: !c.relayUrl });
    await ui.start(o.uiPort ?? c.uiPort);
    log(`[ui] open http://127.0.0.1:${ui.port}/ to pair and watch the feed`);
  }
  await bridge.start();
  return {
    bridge,
    ui,
    transport,
    sessionFile,
    logs,
    stop: async () => {
      await bridge.stop();
      if (transport instanceof RelayClient) {
        transport.close();
        const ok = await transport.flush(5000);
        if (!ok) log("[relay] some frames are still queued; they are delivered on the next start");
      }
      await transport.stop();
      await ui?.stop();
      lock.release();
    },
  };
}

/** ONAIR_PROGRAM_IDS (JSON, same shape as the services: { onair_calls, onair_core, ... }) overrides the program ids the call reader checks. */
function programIdsFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<ChainProgramIds> {
  if (!env.ONAIR_PROGRAM_IDS) return {};
  const j = JSON.parse(env.ONAIR_PROGRAM_IDS) as Record<string, string>;
  return { ...(j.onair_calls ? { calls: j.onair_calls } : {}), ...(j.onair_core ? { core: j.onair_core } : {}), ...(j.onair_proof ? { proof: j.onair_proof } : {}) };
}
