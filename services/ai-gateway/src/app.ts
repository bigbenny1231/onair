import { resolve } from "node:path";
import { loadConfig, DEFAULT_ROUTES_PATH, type Env } from "./config.js";
import { readFileSync, statSync } from "node:fs";
import { Attestor, parseSeed } from "./attest.js";
import { AttestLogError } from "./attestlog.js";
import { Gateway } from "./gateway.js";
import { LocalHeadline } from "./headline-local.js";
import { Ledger } from "./ledger.js";
import { JsonLogger, type Logger } from "./log.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { GeminiProvider } from "./providers/gemini.js";
import { OllamaProvider } from "./providers/ollama.js";
import { StubProvider } from "./providers/stub.js";
import type { Provider, ProviderKind } from "./types.js";

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

/**
 * Build a gateway from environment variables. API keys are read here and nowhere else, are passed
 * straight to their provider clients, and are registered with the logger so no log line can carry
 * them.
 */
export function buildFromEnv(env: Env = process.env, logger?: Logger) {
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim() || undefined;
  const geminiKey = env.GEMINI_API_KEY?.trim() || undefined;
  const token = env.GATEWAY_TOKEN?.trim() || null;
  const log = logger ?? new JsonLogger([anthropicKey, geminiKey, token ?? undefined]);
  const dryRun = bool(env.GATEWAY_DRY_RUN, false);
  const config = loadConfig(env.GATEWAY_ROUTES_PATH ? resolve(env.GATEWAY_ROUTES_PATH) : DEFAULT_ROUTES_PATH, env);
  const dataDir = env.GATEWAY_DATA_DIR ?? resolve(process.cwd(), "data");
  const ledgerPath = env.GATEWAY_LEDGER_PATH ?? resolve(dataDir, dryRun ? "usage.dryrun.jsonl" : "usage.jsonl");
  const hasRealKey = Boolean(anthropicKey || geminiKey);
  if (dryRun && hasRealKey) {
    // Dry-run output is canned stub output: it must never sit next to real keys, where a forgotten flag
    // would let stub verdicts and approvals look like real model answers.
    throw new Error("GATEWAY_DRY_RUN=true is refused while ANTHROPIC_API_KEY or GEMINI_API_KEY is set: remove the keys or turn dry run off");
  }
  // P4-08: one writer per ledger file (a second gateway instance would double the spend cap), so the gateway holds a lease on it.
  const ledger = new Ledger(config.monthlyCapUsd, ledgerPath === "none" ? null : ledgerPath, undefined, dryRun, undefined, Number(env.GATEWAY_MIN_SPENT_USD ?? 0) || 0, ledgerPath !== "none");

  const providers: Partial<Record<ProviderKind, Provider>> = {};
  if (dryRun) {
    const delay = Number(env.GATEWAY_DRY_RUN_DELAY_MS ?? 0) || 0;
    providers.anthropic = new StubProvider("anthropic", delay);
    providers.ollama = new StubProvider("ollama", delay);
    providers.gemini = new StubProvider("gemini", delay);
  } else {
    if (anthropicKey) providers.anthropic = new AnthropicProvider(anthropicKey, env.ANTHROPIC_BASE_URL || undefined);
    if (geminiKey) providers.gemini = new GeminiProvider({ apiKey: geminiKey, baseUrl: env.GEMINI_BASE_URL || undefined });
    providers.ollama = new OllamaProvider({
      baseUrl: env.OLLAMA_URL ?? "http://ollama:11434",
      numThread: Number(env.OLLAMA_NUM_THREAD ?? 2) || 2,
      keepAlive: {
        // The guard model screens every chat line, so it stays loaded; the host model only runs
        // when a pack is committed and can unload to free memory for the sims.
        [config.models["qwen3guard-0.6b"]?.id ?? ""]: env.OLLAMA_GUARD_KEEP_ALIVE ?? "24h",
        [config.models["gemma4-e2b"]?.id ?? ""]: env.OLLAMA_HOST_KEEP_ALIVE ?? "10m",
      },
    });
  }
  // P4-01: the attestation key (an Ed25519 seed in a mounted file, never an env value) is loaded only for a real, non-dry-run gateway.
  let gateway!: Gateway;
  let attestor: Attestor | undefined;
  let attestLogAlert: string | undefined;
  const attestKeyFile = env.GATEWAY_ATTEST_KEY_FILE?.trim();
  if (attestKeyFile && !dryRun) {
    // The key is a secret file only this container reads: refuse a file other users can read (set GATEWAY_ATTEST_KEY_MODE_CHECK=off only
    // where the platform mounts secrets world-readable inside a private container).
    if (env.GATEWAY_ATTEST_KEY_MODE_CHECK !== "off" && process.platform !== "win32" && (statSync(attestKeyFile).mode & 0o077) !== 0) {
      throw new Error(`${attestKeyFile} is readable by group or others: chmod 0600 it (the attestation key must be readable by this service only)`);
    }
    // P4-01 independence: the re-derivable local model, pinned by its manifest digest. Off unless both values are set.
    const localModel = env.GATEWAY_HEADLINE_LOCAL_MODEL?.trim();
    const localManifest = env.GATEWAY_HEADLINE_LOCAL_MANIFEST?.trim();
    const local = localModel && localManifest ? new LocalHeadline({ baseUrl: env.OLLAMA_URL ?? "http://ollama:11434", model: localModel, manifest: localManifest }) : null;
    try {
      attestor = new Attestor(
        parseSeed(readFileSync(attestKeyFile, "utf8")),
        (input, requestId) => gateway.run("headline_chess", input, { requestId, caller: "attest", decision: true }),
        (alias) => (alias ? config.models[alias]?.id ?? alias : "none"),
        env.GATEWAY_ATTEST_CACHE_PATH ?? (ledgerPath === "none" ? null : resolve(dataDir, "attest.jsonl")),
        undefined,
        local,
      );
    } catch (e) {
      // A damaged, restored or half-synced attestation log must not take down coach picks, chat moderation, verdicts and question checks for the
      // sake of one optional feature: attestation stays OFF (no headline move is signed, Real headline calls stay closed) and the gateway serves
      // everything else. Attestation comes back only when an operator has repaired the log (or set it aside) and restarted the gateway.
      if (!(e instanceof AttestLogError)) throw e;
      attestLogAlert = e.message;
      log.log("error", "ALERT: the attestation log failed its checks, so attestation is OFF (every other job keeps running); repair or archive the log and restart to re-enable it", { error: e.message });
    }
  }
  gateway = new Gateway({ config, ledger, providers, logger: log, dryRun, keys: { anthropic: Boolean(anthropicKey), gemini: Boolean(geminiKey) }, ...(attestor ? { attestor } : {}) });
  const missing = [
    !dryRun && !anthropicKey ? "ANTHROPIC_API_KEY (Claude jobs will use their cap policy)" : null,
    !dryRun && !geminiKey ? "GEMINI_API_KEY (second vision model off: grade M goes to the panel)" : null,
    !config.models["gemini-vision"]?.id ? "GEMINI_VISION_MODEL" : null,
    attestLogAlert ? `attestation log (${attestLogAlert}): attestation is OFF until an operator repairs it and restarts` : null,
    !attestor && !attestLogAlert ? "GATEWAY_ATTEST_KEY_FILE (headline moves are not attested: Real-mode streams open no calls on LLM headline games)" : null,
  ].filter(Boolean);
  return { gateway, token, logger: log, dryRun, missing, attestor, attestLogAlert, release: () => { ledger.releaseLease(); attestor?.release(); } };
}
