import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ChainAdapter, Mode, VaultKind } from "./chain/adapter.js";
import type { AiGateway } from "./gateway-client.js";
import { HiloHost, type CommittedPack } from "./host/hilo-host.js";
import { AgentKey } from "./keys.js";
import { silentLogger, type Logger } from "./log.js";
import type { MetaFetcher } from "./screening/metadata.js";
import { ScreeningSwarm, type CoinSubmission, type QuestionSubmission } from "./screening/swarm.js";
import { VaultAgent, type DecisionRecord } from "./vaults/agent.js";
import { SentinelSeeder, type CallOpened } from "./vaults/sentinel-seeder.js";
import type { StrategyContext, VaultPolicy, VaultSnapshot } from "./vaults/types.js";
import { DEFAULT_VERDICT_OPTIONS, VerdictService, type FeedCheckRequest, type MomentRequest, type VerdictOptions } from "./verdict/service.js";

export const AGENT_ROLES = ["sentinel", "oracle", "tempo", "herald", "screening", "verdict"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/** Each role signs with its own key: AGENT_KEYS_DIR/<role>.json (Solana keypair format). */
export function loadKeys(dir: string | undefined, allowDevKeys: boolean): Record<AgentRole, AgentKey> {
  const out = {} as Record<AgentRole, AgentKey>;
  for (const role of AGENT_ROLES) {
    const path = dir ? join(dir, `${role}.json`) : null;
    if (path && existsSync(path)) out[role] = AgentKey.fromFile(path);
    else if (allowDevKeys) out[role] = AgentKey.generate();
    else throw new Error(`missing key for ${role}: put a Solana keypair at AGENT_KEYS_DIR/${role}.json or set AGENT_DEV_KEYS=true`);
  }
  return out;
}

export class EventError extends Error {}

const U64 = /^[0-9]{1,20}$/;
function big(v: unknown, what: string): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "string" && U64.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  throw new EventError(`${what} must be a u64 (decimal string)`);
}
function str(v: unknown, what: string, max = 128): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new EventError(`${what} must be a non-empty string`);
  return v;
}
function mode(v: unknown): Mode {
  if (v !== "play" && v !== "real") throw new EventError("mode must be play or real");
  return v;
}
function kind(v: unknown): VaultKind {
  if (v !== "sentinel" && v !== "oracle" && v !== "tempo" && v !== "herald") throw new EventError("kind must be a vault kind");
  return v;
}

export function parseSnapshot(w: any): VaultSnapshot {
  if (!w || typeof w !== "object") throw new EventError("snapshot is required");
  return {
    kind: kind(w.kind),
    mode: mode(w.mode),
    slot: Number.isSafeInteger(w.slot) ? w.slot : (() => { throw new EventError("slot must be an integer"); })(),
    takenAt: Number.isNaN(Date.parse(w.takenAt)) ? (() => { throw new EventError("takenAt must be a timestamp"); })() : String(w.takenAt),
    free: big(w.free, "free"),
    reserved: big(w.reserved, "reserved"),
    outstanding: big(w.outstanding, "outstanding"),
    paused: Boolean(w.paused),
    drawdownBps: Number(w.drawdownBps ?? 0),
    disputesOpen: Number(w.disputesOpen ?? 0),
  };
}

export function parseContext(w: any, now: Date): StrategyContext {
  const c = w ?? {};
  return {
    now,
    openSeeds: c.openSeeds,
    markets: c.markets?.map((m: any) => ({ marketId: str(m.marketId, "marketId"), depth: big(m.depth, "depth"), secondsToEnd: Number(m.secondsToEnd), resolved: Boolean(m.resolved), oracleShare: big(m.oracleShare ?? "0", "oracleShare"), ...(m.bondRoom !== undefined ? { bondRoom: big(m.bondRoom, "bondRoom") } : {}), ...(typeof m.destination === "string" ? { destination: str(m.destination, "destination", 64) } : {}), ...(typeof m.creator === "string" ? { creator: str(m.creator, "creator", 64) } : {}) })),
    perps: c.perps?.map((p: any) => ({ market: str(p.market, "market"), reserved: big(p.reserved, "reserved"), cap: big(p.cap, "cap"), openInterest: big(p.openInterest, "openInterest") })),
    milestones: c.milestones?.map((m: any) => ({ coin: str(m.coin, "coin"), milestoneId: str(m.milestoneId, "milestoneId"), approvedByVote: Boolean(m.approvedByVote), requested: big(m.requested, "requested"), released: Boolean(m.released), ...(typeof m.destination === "string" ? { destination: str(m.destination, "destination", 64) } : {}) })),
    feeSweeps: c.feeSweeps?.map((f: any) => ({ coin: str(f.coin, "coin"), accrued: big(f.accrued, "accrued") })),
  };
}

export interface RunnerDeps {
  gateway: AiGateway;
  chain: ChainAdapter;
  keys: Record<AgentRole, AgentKey>;
  policies: Record<Mode, Record<VaultKind, VaultPolicy>>;
  logger?: Logger;
  verdict?: VerdictOptions;
  extraTerms?: string[];
  hostConcurrency?: number;
  now?: () => Date;
  /** Fetches a coin's metadata URI before screening (SCREENING_FETCH_URI). Without it the screener sees only the URI string. */
  metaFetcher?: MetaFetcher;
  /** SCREENING_SKIP_URI_PREFIX: the platform's own coin metadata base; `${prefix}${mint}.json` is not fetched (see ScreeningSwarm). */
  skipUriPrefix?: string;
  /**
   * Symbols that already exist on chain (Coin accounts), read from the chain or the indexer. Consulted when a coin is
   * screened, so uniqueness never rests on this process's memory.
   */
  symbolSource?: () => Promise<{ symbol: string; mint: string }[]>;
  /** How long a pass reserves its symbol for its mint; the attestation lifetime (SCREENING_TTL_S). */
  symbolReservationS?: number;
  /** Where screening results are kept between restarts (AGENTS_DATA_DIR/screenings.jsonl); default memory only. */
  screeningFile?: string;
}

/**
 * The agent runner: one process hosting the vault agents, the Sentinel seeder, the screening
 * swarm, the verdict service and the Higher or Lower host. Events arrive from the indexer and the
 * house runner (POST /events); every decision is logged with its rationale hash.
 */
export class Runner {
  readonly seeder: SentinelSeeder;
  readonly agents: Record<Mode, Record<VaultKind, VaultAgent>>;
  readonly swarm: ScreeningSwarm;
  readonly verdict: VerdictService;
  readonly host: HiloHost;
  /** symbol -> who holds it. Registered symbols (from chain) never expire; a pass reserves one for its attestation lifetime. */
  private readonly taken = new Map<string, { mint: string; until: number | null; creator?: string }>();
  private symbolsLoadedAt = 0;
  private ticks = new Map<string, Promise<unknown>>();
  private logger: Logger;
  private now: () => Date;

  constructor(private readonly deps: RunnerDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.now = deps.now ?? (() => new Date());
    const { keys, gateway, chain, policies } = deps;
    // Play and Real Sentinel policies share one seeder; it reads the mode's policy per event.
    this.seeder = new SentinelSeeder(keys.sentinel, chain, policies.play.sentinel, this.logger, () => this.now().getTime());
    const mk = (m: Mode) =>
      Object.fromEntries(
        (["sentinel", "oracle", "tempo", "herald"] as const).map((k) => [k, new VaultAgent(k, keys[k], gateway, chain, policies[m][k], this.logger)]),
      ) as Record<VaultKind, VaultAgent>;
    this.agents = { play: mk("play"), real: mk("real") };
    this.swarm = new ScreeningSwarm(keys.screening, gateway, chain, (c) => this.symbolsTakenByOthers(c.mint, c.creator), deps.extraTerms ?? [], this.logger, deps.metaFetcher, { persistFile: deps.screeningFile, now: () => this.now().getTime(), skipUriPrefix: deps.skipUriPrefix });
    this.verdict = new VerdictService(keys.verdict, gateway, chain, deps.verdict ?? DEFAULT_VERDICT_OPTIONS, this.logger);
    this.host = new HiloHost(gateway, { concurrency: deps.hostConcurrency ?? 1 }, this.logger);
  }

  /**
   * Symbols held by a coin other than `mint`: registered ones, and unexpired reservations of other mints. A reservation made by the same creator
   * (`creator`) does not count: a pass whose register_coin then failed must not lock the ticker for the creator who tries again with a new mint.
   */
  private symbolsTakenByOthers(mint: string, creator?: string): Set<string> {
    const now = this.now().getTime();
    const out = new Set<string>();
    for (const [sym, t] of this.taken) {
      if (t.until !== null && t.until <= now) this.taken.delete(sym);
      else if (t.mint !== mint && !(creator && t.until !== null && t.creator === creator)) out.add(sym);
    }
    return out;
  }

  /** Records a symbol that exists on chain for a mint (permanent). */
  registerSymbol(symbol: string, mint: string) {
    this.taken.set(symbol, { mint, until: null });
  }

  private async refreshSymbols() {
    if (!this.deps.symbolSource) return;
    const now = this.now().getTime();
    if (now - this.symbolsLoadedAt < 15_000) return;
    try {
      for (const s of await this.deps.symbolSource()) this.registerSymbol(s.symbol, s.mint);
      this.symbolsLoadedAt = now;
    } catch (e) {
      // Fail closed: if chain symbols cannot be read, a coin is not screened as unique.
      throw new EventError(`symbol list unavailable: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  signers(): Record<AgentRole, string> {
    return Object.fromEntries(AGENT_ROLES.map((r) => [r, this.deps.keys[r].address])) as Record<AgentRole, string>;
  }

  /** Serialise ticks per vault and mode so one vault never has two decisions in flight. */
  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.ticks.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.ticks.set(key, next.catch(() => undefined));
    return next;
  }

  async handle(evt: any): Promise<unknown> {
    if (!evt || typeof evt.type !== "string") throw new EventError("event type is required");
    switch (evt.type) {
      case "call_opened": {
        const m = mode(evt.mode);
        this.seeder.setPolicy(this.deps.policies[m].sentinel);
        const call: CallOpened = { mode: m, callId: str(evt.callId, "callId"), streamId: str(evt.streamId, "streamId"), locksAt: Number(evt.locksAt) };
        return this.seeder.onCallOpened(call);
      }
      case "call_settled":
        this.seeder.onCallSettled(str(evt.callId, "callId"));
        return { ok: true };
      case "vault_snapshot": {
        const snap = parseSnapshot(evt.snapshot);
        const ctx = parseContext(evt.context, this.now());
        if (snap.kind === "sentinel") {
          this.seeder.updateSnapshot(snap);
          ctx.openSeeds = this.seeder.openSeeds(snap.mode);
        }
        return this.serial(`${snap.kind}:${snap.mode}`, () => this.agents[snap.mode][snap.kind].tick(snap, ctx));
      }
      case "coin_created": {
        const c = evt.coin as CoinSubmission;
        if (!c || typeof c !== "object") throw new EventError("coin is required");
        str(c.mint, "mint");
        str(c.creator, "creator");
        if (typeof c.name !== "string" || typeof c.symbol !== "string") throw new EventError("name and symbol are required");
        await this.refreshSymbols();
        const r = await this.swarm.screenCoin({ ...c, creatorBonded: Boolean(c.creatorBonded), creatorExcluded: Boolean(c.creatorExcluded) });
        // A pass reserves the symbol for this mint for as long as the attestation lives (a second screening of the same
        // mint stays fine; a different mint cannot take it). Only a registration makes it permanent.
        if (r.status === "passed") {
          // One open reservation per wallet: a new pass releases the wallet's earlier unregistered ones, so a bonded wallet
          // cannot hold many tickers for a rival with throwaway mints. Expired reservations are dropped on every pass.
          const nowMs = this.now().getTime();
          for (const [sym, t] of this.taken) {
            if (t.until !== null && (t.until <= nowMs || (t.creator === c.creator && !(t.mint === c.mint && sym === c.symbol)))) this.taken.delete(sym);
          }
          this.taken.set(c.symbol, { mint: c.mint, until: nowMs + (this.deps.symbolReservationS ?? 86_400) * 1000, creator: c.creator });
        }
        return r;
      }
      case "coin_registered":
        this.registerSymbol(str(evt.symbol, "symbol", 16), str(evt.mint, "mint"));
        return { ok: true };
      case "question_submitted":
        return this.swarm.checkQuestion(evt.question as QuestionSubmission);
      case "verdict_requested":
        if (evt.grade === "M") return this.verdict.gradeM(evt as MomentRequest);
        if (evt.grade === "F") return this.verdict.crossCheckFeed(evt as FeedCheckRequest);
        throw new EventError("verdict grade must be M or F");
      case "pack_committed": {
        const pack = evt.pack as CommittedPack;
        if (!pack || !Array.isArray(pack.questions)) throw new EventError("pack with questions is required");
        // Generation runs in the background; the caller does not wait for the local model.
        void this.host.onPackCommitted(pack).catch((e) => this.logger.log("error", "host generation failed", { error: String(e) }));
        return { accepted: true, packId: pack.packId, questions: pack.questions.length };
      }
      default:
        throw new EventError(`unknown event type ${evt.type}`);
    }
  }

  vaultLog(limit = 100): DecisionRecord[] {
    const all: DecisionRecord[] = [];
    for (const m of ["play", "real"] as const) for (const a of Object.values(this.agents[m])) all.push(...a.log);
    return all.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "")).slice(-limit);
  }
}
