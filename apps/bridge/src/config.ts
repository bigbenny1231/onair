/** Bridge settings: `<dataDir>/config.json`, then environment, then command-line flags. Holds no keys or account tokens (the CS2 cfg token is a local-only shared value). */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { GAMES, PROOF_PROGRAM_ID, type GameId } from "./protocol.ts";

export interface BridgeConfig {
  game: GameId;
  /** ws(s):// URL of the Onair relay; empty means log frames locally */
  relayUrl: string;
  programId: string;
  store: "auto" | "keychain" | "file";
  uiPort: number;
  ui: boolean;
  maxLagMs: number;
  /** Solana RPC the Bridge reads Call accounts from before it accepts a relay call */
  rpcUrl: string;
  /** accept relay calls without the chain check (local development only) */
  trustRelayCalls: boolean;
  lichess: { username?: string; delayPlies: number; baseUrl: string };
  rocketLeague: { url: string; playerName?: string; maxGapMs: number };
  cs2: { enabled: boolean; port: number; authToken?: string; maxGapMs: number };
}

export const DEFAULTS: BridgeConfig = {
  game: "lichess",
  relayUrl: "",
  programId: PROOF_PROGRAM_ID,
  store: "auto",
  uiPort: 47800,
  ui: true,
  maxLagMs: 120_000,
  rpcUrl: "",
  trustRelayCalls: false,
  lichess: { delayPlies: 3, baseUrl: "https://lichess.org" },
  rocketLeague: { url: "ws://127.0.0.1:49124", maxGapMs: 3000 },
  cs2: { enabled: false, port: 3000, maxGapMs: 15_000 },
};

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.ONAIR_BRIDGE_HOME || join(homedir(), ".onair-bridge");
}

export function configPath(dir: string): string {
  return join(dir, "config.json");
}

export function loadConfig(dir: string, env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const p = configPath(dir);
  const file = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Partial<BridgeConfig>) : {};
  const c: BridgeConfig = {
    ...DEFAULTS,
    ...file,
    lichess: { ...DEFAULTS.lichess, ...file.lichess },
    rocketLeague: { ...DEFAULTS.rocketLeague, ...file.rocketLeague },
    cs2: { ...DEFAULTS.cs2, ...file.cs2 },
  };
  if (env.ONAIR_RELAY_URL !== undefined) c.relayUrl = env.ONAIR_RELAY_URL;
  if (env.ONAIR_BRIDGE_GAME) c.game = env.ONAIR_BRIDGE_GAME as GameId;
  if (env.ONAIR_RPC_URL !== undefined) c.rpcUrl = env.ONAIR_RPC_URL;
  if (env.ONAIR_TRUST_RELAY_CALLS === "1") c.trustRelayCalls = true;
  if (env.ONAIR_PROOF_PROGRAM_ID) c.programId = env.ONAIR_PROOF_PROGRAM_ID;
  return c;
}

export function saveConfig(dir: string, c: Partial<BridgeConfig>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cur = existsSync(configPath(dir)) ? (JSON.parse(readFileSync(configPath(dir), "utf8")) as Partial<BridgeConfig>) : {};
  writeFileSync(configPath(dir), JSON.stringify({ ...cur, ...c }, null, 2) + "\n", { mode: 0o600 });
}

export function validateConfig(c: BridgeConfig): string | null {
  if (!GAMES.includes(c.game)) return `game must be one of ${GAMES.join(", ")}`;
  if (c.relayUrl && !/^wss?:\/\//.test(c.relayUrl)) return "relay URL must start with ws:// or wss://";
  if (c.relayUrl.startsWith("ws://") && !/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(c.relayUrl)) return "use wss:// for a relay that is not on this machine";
  if (c.game === "cs2" && !c.cs2.enabled) return "CS2 is switched off until it is cleared; pass --enable-cs2 once it is";
  return null;
}

/** A fresh token for the CS2 GSI cfg file. */
export const newGsiToken = (): string => randomBytes(24).toString("hex");
