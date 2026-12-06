/** Wires the three channels, the beacon, the chain adapter, the store and the feed together. */
import { writeFileSync } from "node:fs";
import {
  BOTBALL_QUESTIONS,
  ATTEST_KEY_PART,
  bytesToHex,
  CHECKPOINT_MS,
  coachPrompt,
  DEFAULT_CHESS_CONFIG,
  datasetRootHex,
  ENGINE_QUESTIONS,
  ENGINE_VERSION,
  FALLBACK_NODES_PART,
  GATEWAY_FINGERPRINT_PART,
  headlineScheduleValue,
  HEADLINE_SCHEDULE_PART,
  HILO_DATASET_PART,
  HOUSE_ENGINES,
  houseConfigRoot,
  initPhysics,
  LLM_FALLBACK_NODES,
  LocalTestBeacon,
  randomBytes,
  OPEN_MS,
  PHYSICS_VERSION,
  SAMPLE_FACT_SETS,
  ScriptedCoach,
  SIM_VERSION,
  tableHash,
  timingPartValue,
  UciClient,
  VERDICT_MS,
  WATCH_MS,
  clockPartKey,
  clockPartValue,
  type ConfigPart,
  type Coach,
  type DrandChain,
  type FeedSigner,
  type HeadlineSchedule,
  type PlayerCfg,
  HEADLINE_MODEL_IDS_PART,
  HEADLINE_MODEL_PART,
} from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiCoach, AiGateway } from "./ai.ts";
import { ArchiveDigestPoster } from "./archive-digest.ts";
import { AttestWitness } from "./attest-witness.ts";
import type { FeedEvent, HouseChannel } from "./channel.ts";
import { BotballChannel, EngineChannel, HiloChannel } from "./channels.ts";
import { ViewerGate } from "./demand.ts";
import type { RunnerConfig } from "./config.ts";
import { FeedServer } from "./feed-server.ts";
import { FeedWorkerHost } from "./feed-host.ts";
import { HouseMarketResolver, type MarketChain } from "./market-resolver.ts";
import { SolanaHouseChain, solanaHouseOptionsFromEnv } from "./solana-chain.ts";
import { alignOpenToRound, DiskStore, HttpBeaconSource, LocalBeaconSource, LoggingChainAdapter, loadFeedSigner, systemClock, type BeaconSource, type ChainAdapter, type Clock } from "./infra.ts";

export interface RunnerOverrides {
  clock?: Clock;
  signer?: FeedSigner;
  beacon?: BeaconSource;
  chain?: ChainAdapter;
  engine?: UciClient;
  gateway?: AiGateway | null;
  log?: (m: string) => void;
  /** Seeds for the first Botball match and chess game (tests); random otherwise. */
  seed?: Uint8Array;
  /** Opening pairing for Engine Room (tests); house engines otherwise. */
  chessPlayers?: [PlayerCfg, PlayerCfg];
  /** Skip the HTTP/WS server (tests that drive channels directly). */
  noServer?: boolean;
  /** The house market resolver's chain side and the house streams (tests); the Solana chain adapter otherwise. */
  markets?: { chain: MarketChain; houseStreams: Partial<Record<"botball" | "engine-room" | "hilo", string>> };
}

/** The daily headline game (P4-11): committed in the config root so who plays the next game is a pure function of the clock. */
export function headlineScheduleOf(cfg: Pick<RunnerConfig, "headlineUtc" | "headlineModels"> & Partial<Pick<RunnerConfig, "headlineDurationMs">>, aiEnabled: boolean): HeadlineSchedule | null {
  return aiEnabled && cfg.headlineUtc ? { utc: cfg.headlineUtc, durationMs: cfg.headlineDurationMs ?? 3_600_000, models: cfg.headlineModels } : null;
}

/**
 * Public config parts hashed into the house config root posted before air. `gw` is what the AI gateway reported at startup (P4-04): its
 * fingerprint (routes, prompts, models, screens) and the key that attests headline moves (P4-01); verify() pins both.
 */
export function configParts(cfg: Pick<RunnerConfig, "coachModel" | "headlineModels"> & Partial<Pick<RunnerConfig, "openTimeoutMs" | "headlineUtc" | "headlineDurationMs">>, chain: DrandChain, aiEnabled: boolean, gw: { fingerprint: string | null; attestKey: string | null; modelIds?: string[]; modelPart?: string | null } = { fingerprint: null, attestKey: null }): ConfigPart[] {
  return [
    { key: "sim.version", value: SIM_VERSION },
    { key: "sim.physics", value: PHYSICS_VERSION },
    { key: "sim.engine", value: ENGINE_VERSION },
    { key: "timing", value: timingPartValue({ OPEN_MS, WATCH_MS, VERDICT_MS, CHECKPOINT_MS, openTimeoutMs: cfg.openTimeoutMs ?? OPEN_MS + 10_000 }) },
    { key: HILO_DATASET_PART, value: datasetRootHex(SAMPLE_FACT_SETS) },
    { key: HEADLINE_SCHEDULE_PART, value: headlineScheduleValue(headlineScheduleOf({ headlineUtc: cfg.headlineUtc ?? "", headlineModels: cfg.headlineModels, ...(cfg.headlineDurationMs ? { headlineDurationMs: cfg.headlineDurationMs } : {}) }, aiEnabled)) },
    { key: GATEWAY_FINGERPRINT_PART, value: gw.fingerprint ?? "none" },
    { key: ATTEST_KEY_PART, value: gw.attestKey ?? "none" },
    // P4-01: the model ids a gateway attestation may name, and (when the headline game is played by the re-derivable local model) that model's
    // manifest digest, prompt and decoding parameters: verify() checks both and can re-derive every move from them.
    { key: HEADLINE_MODEL_IDS_PART, value: gw.attestKey && gw.modelIds && gw.modelIds.length ? [...gw.modelIds].sort().join(",") : "none" },
    { key: HEADLINE_MODEL_PART, value: gw.attestKey && gw.modelPart ? gw.modelPart : "none" },
    { key: FALLBACK_NODES_PART, value: String(LLM_FALLBACK_NODES) },
    { key: "questions.botball", value: bytesToHex(tableHash(BOTBALL_QUESTIONS)) },
    { key: "questions.engine-room", value: bytesToHex(tableHash(ENGINE_QUESTIONS)) },
    { key: "coach.prompt.red", value: coachPrompt(0) },
    { key: "coach.prompt.blue", value: coachPrompt(1) },
    { key: "coach.model", value: aiEnabled ? cfg.coachModel : "scripted" },
    { key: "chess.config", value: JSON.stringify(DEFAULT_CHESS_CONFIG) },
    { key: "chess.house-engines", value: JSON.stringify(HOUSE_ENGINES) },
    { key: "chess.headline-models", value: aiEnabled ? cfg.headlineModels.join(",") : "none" },
    { key: "drand.chain", value: JSON.stringify(chain) },
  ];
}

export class HouseRunner {
  cfg: RunnerConfig;
  readonly clock: Clock;
  readonly signer: FeedSigner;
  readonly beacon: BeaconSource;
  readonly chain: ChainAdapter;
  readonly store: DiskStore;
  readonly log: (m: string) => void;
  /** Parts and root of the config committed on chain before any window opens (the house clocks are added at init()). */
  configRoot: Uint8Array;
  parts: ConfigPart[];
  readonly gateway: AiGateway | null;
  readonly ephemeralKey: boolean;
  channels: HouseChannel<unknown>[] = [];
  botball?: BotballChannel;
  engineRoom?: EngineChannel;
  hilo?: HiloChannel;
  server: FeedServer | null = null;
  /** The feed on its own thread (cfg.feedWorker), otherwise `server` serves it in-process. */
  host: FeedWorkerHost | null = null;
  port = 0;
  private witness: AttestWitness | null = null;
  private engine: UciClient | null = null;
  private ownsEngine = false;
  private timers: NodeJS.Timeout[] = [];
  /** Posts the relay's daily archive digest on chain (solana adapter with ARCHIVE_DIGEST_RELAY_URL set). */
  readonly digest?: ArchiveDigestPoster;
  private busy = new Set<string>();
  private listeners: ((e: FeedEvent) => void)[] = [];
  private overrides: RunnerOverrides;
  stopped = false;
  /** From the start of a graceful stop: no channel opens another window (the rest of the runner keeps running until it is done). */
  draining = false;
  /** Who is watching (HOUSE_IDLE_PAUSE_MS): a channel nobody watches opens no windows. */
  readonly viewers: ViewerGate;
  /** Writes the verdicts of the house markets named in HOUSE_MARKET_RULES (market-resolver.ts); null when there are none. */
  markets: HouseMarketResolver | null = null;

  constructor(cfg: RunnerConfig, o: RunnerOverrides = {}) {
    this.cfg = cfg;
    this.overrides = o;
    this.log = o.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
    this.clock = o.clock ?? systemClock;
    if (o.signer) {
      this.signer = o.signer;
      this.ephemeralKey = false;
    } else {
      const k = loadFeedSigner(process.env, this.log);
      this.signer = k.signer;
      this.ephemeralKey = k.ephemeral;
    }
    this.store = new DiskStore(cfg.dataDir);
    this.viewers = new ViewerGate(cfg.idlePauseMs ?? 0, this.clock.now());
    if (o.beacon) this.beacon = o.beacon;
    else if (cfg.beaconMode === "local") {
      this.log("BEACON_MODE=local: using the LOCAL TEST BEACON (not drand). Bundles from this run only verify against that test chain.");
      this.beacon = new LocalBeaconSource(new LocalTestBeacon(process.env.LOCAL_BEACON_SEED ?? `house-runner-local:${bytesToHex(randomBytes(16))}`), this.clock);
    } else this.beacon = new HttpBeaconSource({ urls: cfg.drandUrls });
    this.chain =
      o.chain ??
      (cfg.chainAdapter === "solana"
        ? new SolanaHouseChain(solanaHouseOptionsFromEnv(process.env, this.signer, cfg.dataDir, this.log))
        : new LoggingChainAdapter({ file: `${cfg.dataDir}/chain-calls.jsonl`, log: this.log }));
    if (cfg.archiveDigestRelayUrl && this.chain instanceof SolanaHouseChain) {
      const chain = this.chain;
      (this as { digest?: ArchiveDigestPoster }).digest = new ArchiveDigestPoster({ relayUrl: cfg.archiveDigestRelayUrl, postMemo: (t) => chain.postMemo(t), findMemo: (t) => chain.findMemo(t), stateFile: `${cfg.dataDir}/archive-digest.json`, log: this.log });
    }
    this.gateway = o.gateway !== undefined ? o.gateway : cfg.aiGatewayUrl ? new AiGateway({ url: cfg.aiGatewayUrl, token: cfg.aiGatewayToken, deadlineMs: cfg.aiDeadlineMs, ...(cfg.aiAttestUrl ? { attestUrl: cfg.aiAttestUrl, attestToken: cfg.aiAttestToken } : {}) }) : null;
    // The AI plays only while someone watches its room (the same viewer gate as the windows): Botball's coaches, the Engine Room's moves.
    if (this.gateway) this.gateway.active = (job) => this.viewers.wants(job === "coach_pick" ? "botball" : "engine-room", this.clock.now());
    this.parts = configParts(cfg, this.beacon.chain, !!this.gateway);
    this.configRoot = houseConfigRoot(this.parts);
  }

  /** True when the headline game is played by the gateway's pinned local model (HEADLINE_REAL_STREAMS=rederivable and the gateway offers one). */
  private usesLocalHeadline(): boolean {
    return this.cfg.headlineRealStreams === "rederivable" && !!this.gateway?.localHeadline && !!this.gateway.attestKey;
  }

  private gatewayPins(): { fingerprint: string | null; attestKey: string | null; modelIds: string[]; modelPart: string | null } {
    const g = this.gateway;
    const local = this.usesLocalHeadline() ? g!.localHeadline! : null;
    return { fingerprint: g?.fingerprintHash ?? null, attestKey: g?.attestKey ?? null, modelIds: local ? [local.modelId] : g?.headlineCloudIds ?? [], modelPart: local ? local.part : null };
  }

  onEvent(fn: (e: FeedEvent) => void): void {
    this.listeners.push(fn);
  }

  private emit = (e: FeedEvent): void => {
    this.server?.publish(e);
    this.host?.publish(e);
    for (const l of this.listeners) l(e);
  };

  hello(): Record<string, unknown> {
    return {
      feedKey: bytesToHex(this.signer.publicKey),
      ephemeralKey: this.ephemeralKey,
      draining: this.draining,
      configRoot: bytesToHex(this.configRoot),
      drandChain: this.beacon.chain,
      beacon: this.beacon.label,
      channels: this.channels.map((c) => c.name),
      status: this.channels.map((c) => c.status()),
      // P4-07: one source for the trust label: per channel, who the current window's play depends on and how many played windows were of each kind.
      trust: Object.fromEntries(this.channels.map((c) => [c.name, (c.status() as { trust: unknown }).trust])),
      gateway: { fingerprint: this.gateway?.fingerprintHash ?? null, attestKey: this.gateway?.attestKey ?? null },
      ...(this.chain instanceof SolanaHouseChain && this.chain.bond.length ? { bond: this.chain.bond } : {}),
      ...(this.chain instanceof SolanaHouseChain ? { chain: this.chain.health(), keeperLamports: this.chain.health().keeperLamports, keeperEstimatePerWindowLamports: this.chain.health().estimatePerWindowLamports } : {}),
      demand: this.viewers.status(this.clock.now()),
      ...(this.digest ? { archiveDigest: this.digest.status() } : {}),
      ...(this.markets ? { markets: this.markets.status() } : {}),
    };
  }

  /** Build channels, resume from the last committed windows, commit the config, start the feed. */
  async init(): Promise<void> {
    // P4-04 / P4-01: pin what the AI gateway is (fingerprint) and the key that signs headline moves, before the config root is computed.
    if (this.gateway) {
      // The runner's own copy of the gateway's decision log (see attest-witness.ts): a log that was truncated or rewritten is refused.
      this.witness = new AttestWitness(`${this.cfg.dataDir}/attest-witness.jsonl`);
      this.gateway.witness = this.witness;
      const ok = await this.gateway.loadFingerprint();
      if (!ok && this.gateway.fingerprintError) this.log(`AI gateway refused: ${this.gateway.fingerprintError}`);
      if (this.cfg.headlineRealStreams === "rederivable" && !this.usesLocalHeadline()) this.log("HEADLINE_REAL_STREAMS=rederivable but the gateway offers no pinned local headline model (GATEWAY_HEADLINE_LOCAL_MODEL / _MANIFEST) or no attestation key: Real-mode streams take no headline calls");
      // The re-derivable game is played by the local model: say so in the committed schedule, never under the cloud models' names.
      if (this.usesLocalHeadline()) this.cfg = { ...this.cfg, headlineModels: [this.gateway.localHeadline!.model, this.gateway.localHeadline!.model] };
      this.log(ok ? `AI gateway fingerprint ${this.gateway.fingerprintHash!.slice(0, 16)}…, move attestation ${this.gateway.attestKey ? "on" : "off"}` : "AI gateway fingerprint unreadable at start: nothing pinned, headline moves are operator-trusted");
    }
    this.parts = configParts(this.cfg, this.beacon.chain, !!this.gateway, this.gatewayPins());
    this.configRoot = houseConfigRoot(this.parts);
    const deps = { clock: this.clock, signer: this.signer, beacon: this.beacon, chain: this.chain, store: this.store, configRoot: this.configRoot, configParts: this.parts, emit: this.emit, log: this.log, publicBaseUrl: this.cfg.publicBaseUrl, openTimeoutMs: this.cfg.openTimeoutMs, voidCap: this.cfg.voidCap, ...(this.cfg.idlePauseMs > 0 ? { demand: this.viewers } : {}), ...(this.cfg.clock === "chain" ? { alignOpen: (at: number) => alignOpenToRound(this.beacon.chain, at) } : {}) };
    if (this.cfg.channels.includes("botball")) {
      await initPhysics();
      const coaches: [Coach, Coach] = this.gateway ? [new AiCoach(0, this.gateway, this.cfg.coachModel), new AiCoach(1, this.gateway, this.cfg.coachModel)] : [new ScriptedCoach(0), new ScriptedCoach(1)];
      this.botball = new BotballChannel(deps, { coaches, matchWindows: this.cfg.botballMatchWindows, ...(this.overrides.seed ? { seed: this.overrides.seed } : {}) });
      this.channels.push(this.botball as HouseChannel<unknown>);
    }
    if (this.cfg.channels.includes("engine-room")) {
      this.engine = this.overrides.engine ?? new UciClient(nodeStockfishTransport());
      this.ownsEngine = !this.overrides.engine;
      await this.engine.init();
      this.engineRoom = new EngineChannel(deps, { engine: this.engine, gateway: this.gateway, headlineModels: this.cfg.headlineModels, headlineUtc: this.cfg.headlineUtc, headlineWindows: this.cfg.headlineWindows, schedule: headlineScheduleOf(this.cfg, !!this.gateway), attestKey: this.gateway?.attestKey ?? null, realStreams: this.cfg.headlineRealStreams, local: this.usesLocalHeadline() ? this.gateway!.localHeadline : null, cloudIds: this.gateway?.headlineCloudIds ?? [] });
      await this.engineRoom.init(this.overrides.seed, this.overrides.chessPlayers);
      this.channels.push(this.engineRoom as HouseChannel<unknown>);
    }
    if (this.cfg.channels.includes("hilo")) {
      this.hilo = new HiloChannel(deps);
      this.channels.push(this.hilo as HouseChannel<unknown>);
    }
    this.initMarkets();
    // The keeper pays every window's rent: read its balance before the first open, so a runner started with an empty keeper pauses at once.
    if (this.chain instanceof SolanaHouseChain) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.chain.refreshKeeper(), new Promise<void>((r) => { t = setTimeout(r, 5_000); })]).catch(() => undefined);
      clearTimeout(t);
    }
    for (const c of this.channels) {
      const resumed = await c.resume();
      this.log(`[${c.name}] ${resumed ? `resumed at tick ${c.simTick()}, next window #${c.nextWindowId}` : "fresh start"}`);
    }
    // The house clock of every channel (tick baseTick happens at epochMs) goes into the config root, which is on chain before
    // any window opens (openCall refuses until it is): a window's start tick is then a pure function of the call's lock_at.
    const now = this.clock.now();
    // The first opens are staggered (0 / 19 / 38 s by default): three channels opening at the same instant put three open_calls, anchors and
    // settles on one RPC and one keeper in the same second. Only the first open moves; the committed clock part (epoch, base tick) does not.
    this.channels.forEach((c, i) => {
      c.openStaggerMs = i * (this.cfg.staggerMs ?? 0);
      c.start(now, c.openStaggerMs);
    });
    this.parts = [...configParts(this.cfg, this.beacon.chain, !!this.gateway, this.gatewayPins()), ...this.channels.map((c) => ({ key: clockPartKey(c.name), value: clockPartValue(c.name, c.clock()) }))];
    this.configRoot = houseConfigRoot(this.parts);
    deps.configRoot = this.configRoot;
    deps.configParts = this.parts;
    this.store.writeJson("config.json", { configRoot: bytesToHex(this.configRoot), parts: this.parts, feedKey: bytesToHex(this.signer.publicKey) });
    await this.chain.commitHouseConfig({ configRoot: bytesToHex(this.configRoot), parts: this.parts });
    if (!this.overrides.noServer && this.cfg.feedWorker) {
      this.host = new FeedWorkerHost({ dataDir: this.cfg.dataDir, host: this.cfg.host, port: this.cfg.port, heartbeatFile: this.cfg.heartbeatFile, limits: { viewersToken: this.cfg.viewersToken } }, this.log);
      this.host.onViewers = (ch) => this.viewers.touch(ch, this.clock.now());
      this.port = await this.host.listen();
      this.host.snapshot(this.hello(), { ...this.hello(), now: this.clock.now() });
      this.log(`feed worker on :${this.port} (ws /feed), feed key ${bytesToHex(this.signer.publicKey)}, config root ${bytesToHex(this.configRoot)}`);
    } else if (!this.overrides.noServer) {
      this.server = new FeedServer({ store: this.store, hello: () => this.hello(), status: () => ({ ...this.hello(), now: this.clock.now() }), log: this.log, onViewers: (ch) => this.viewers.touch(ch, this.clock.now()) }, { viewersToken: this.cfg.viewersToken });
      this.server.framesSource = () => {
        const frames = this.botball?.takeFrames() ?? [];
        return frames.length ? [{ type: "frames", channel: "botball", frames }] : [];
      };
      this.port = await this.server.listen(this.cfg.port, this.cfg.host);
      this.log(`feed on :${this.port} (ws /feed), feed key ${bytesToHex(this.signer.publicKey)}, config root ${bytesToHex(this.configRoot)}`);
    }
  }

  /**
   * The house market resolver: only with market rules (HOUSE_MARKET_RULES) and a chain that can write market verdicts. It observes on the
   * channel's own signed checkpoints (feed events), so it is wired before resume() replays any state.
   */
  private initMarkets(): void {
    const rules = this.cfg.marketRules ?? {};
    if (!Object.keys(rules).length) return;
    const side = this.overrides.markets ?? (this.chain instanceof SolanaHouseChain ? { chain: this.chain, houseStreams: this.chain.houseStreams() } : null);
    if (!side) {
      this.log("HOUSE_MARKET_RULES is set but the chain adapter is not solana: no house market verdicts are written");
      return;
    }
    const { botball, engineRoom, hilo } = this;
    const resolver = new HouseMarketResolver({
      chain: side.chain, store: this.store, clock: this.clock, rules, houseStreams: side.houseStreams, log: this.log,
      observe: (ch) => (ch === "botball" ? botball?.marketObservation() : ch === "engine-room" ? engineRoom?.marketObservation() : hilo?.marketObservation()) ?? null,
    });
    this.markets = resolver;
    this.onEvent((e) => {
      if (e.type !== "checkpoint") return;
      resolver.onCheckpoint(e.channel, { windowId: Number(e.windowId), tick: Number(e.tick), stateHash: String(e.stateHash), prevDigest: String(e.prevDigest), sig: String(e.sig) });
    });
    this.log(`house markets: ${Object.entries(rules).map(([l, r]) => `${l} (${r})`).join(", ")}`);
  }

  /** Drive every channel up to `now` (tests use this with a manual clock). */
  async advanceAll(now: number): Promise<void> {
    for (const c of this.channels) await c.advance(now, Infinity);
  }

  /** Real-time loop: one independent async loop per channel, plus the heartbeat for the watchdog. */
  run(onFatal: (e: Error) => void): void {
    if (this.digest) {
      // once a UTC day has ended its archive digest is final: look every 10 minutes (a failed post is retried next time)
      const digest = this.digest;
      const look = () => void digest.tick().catch((e: Error) => this.log(`archive digest: ${e.message}`));
      this.timers.push(setInterval(look, 600_000));
      setTimeout(look, 30_000).unref();
    }
    // Keeper balance and bond room, read again every minute (status shows them; a low keeper pauses opening).
    if (this.chain instanceof SolanaHouseChain) this.chain.startWatch();
    // House market verdicts: one pass a minute (the MarketLinks are listed at most every 5 minutes); none once a stop has begun.
    if (this.markets) {
      const markets = this.markets;
      const pass = () => {
        if (!this.draining && !this.stopped) void markets.tick();
      };
      this.timers.push(setInterval(pass, 60_000));
      setTimeout(pass, 10_000).unref();
    }
    // Replay bundles older than HOUSE_BUNDLE_RETENTION_HOURS go (about 90 MB a day otherwise): every 10 minutes.
    if (this.cfg.bundleRetentionHours > 0) {
      const prune = () => {
        try {
          const n = this.store.pruneBundles(this.cfg.bundleRetentionHours * 3_600_000, Date.now());
          if (n) this.log(`pruned ${n} replay bundle${n === 1 ? "" : "s"} older than ${this.cfg.bundleRetentionHours} h`);
        } catch (e) {
          this.log(`bundle prune failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      this.timers.push(setInterval(prune, 600_000));
      setTimeout(prune, 60_000).unref();
    }
    for (const c of this.channels) {
      const every = c.name === "botball" ? 5 : 50;
      this.timers.push(
        setInterval(() => {
          if (this.busy.has(c.name) || this.stopped) return;
          this.busy.add(c.name);
          c.advance(this.clock.now()).finally(() => {
            this.busy.delete(c.name);
            this.host?.beat();
            if (c.fatal) onFatal(c.fatal);
          });
        }, every),
      );
    }
    if (this.host) {
      this.host.onDied = (reason) => onFatal(new Error(reason));
      // The feed lives on its own thread: hand it fresh hello/status documents, Botball frames and the heartbeat's progress marker.
      const host = this.host;
      this.timers.push(setInterval(() => host.snapshot(this.hello(), { ...this.hello(), now: this.clock.now() }), 500));
      this.timers.push(
        setInterval(() => {
          const frames = this.botball?.takeFrames() ?? [];
          if (frames.length) host.publish({ type: "frames", channel: "botball", frames });
        }, 100),
      );
      return;
    }
    const beat = () => {
      try {
        writeFileSync(this.cfg.heartbeatFile, String(Date.now()));
      } catch {
        // the watchdog notices a stale heartbeat
      }
    };
    beat();
    this.timers.push(setInterval(beat, 1000));
  }

  /**
   * Graceful stop (SIGTERM, a deploy): no channel opens another window, and the windows already open run to their verdict and their
   * settlement on chain. The tick loop, heartbeat, feed and chain lanes keep running meanwhile. Resolves "drained" once every channel is
   * idle and the chain's writes have settled, or "capped" when capMs has passed first; then stop() runs as before. `sleep` is injectable
   * so tests can drive the manual clock while they wait.
   */
  async drainAndStop(capMs: number, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<"drained" | "capped"> {
    this.draining = true;
    for (const c of this.channels) c.beginDrain();
    const deadline = this.clock.now() + capMs;
    let outcome: "drained" | "capped" = "capped";
    for (;;) {
      if (this.channels.every((c) => c.idle()) && (!(this.chain instanceof SolanaHouseChain) || this.chain.queuesIdle())) {
        outcome = "drained";
        break;
      }
      if (this.clock.now() >= deadline) break;
      await sleep(100);
    }
    this.log(outcome === "drained" ? "stop: every open window has settled" : `stop: windows still open after ${capMs} ms; stopping anyway`);
    // stop() still drains the chain lanes: bounded too, so the whole stop stays inside docker's 150 s grace (110 s default cap, 120 s at most, + 10 s).
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.stop(), new Promise<void>((r) => { t = setTimeout(r, 10_000); t.unref?.(); })]);
    clearTimeout(t);
    return outcome;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.server?.close();
    await this.host?.close();
    if (this.chain instanceof SolanaHouseChain) { this.chain.close(); await this.chain.drain(); }
    if (this.ownsEngine) this.engine?.terminate();
  }
}
