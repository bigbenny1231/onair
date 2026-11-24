/** Wires the three channels, the beacon, the chain adapter, the store and the feed together. */
import { writeFileSync } from "node:fs";
import {
  BOTBALL_QUESTIONS,
  bytesToHex,
  CHECKPOINT_MS,
  coachPrompt,
  DEFAULT_CHESS_CONFIG,
  ENGINE_QUESTIONS,
  ENGINE_VERSION,
  HOUSE_ENGINES,
  houseConfigRoot,
  initPhysics,
  LocalTestBeacon,
  randomBytes,
  OPEN_MS,
  PHYSICS_VERSION,
  ScriptedCoach,
  SIM_VERSION,
  tableHash,
  UciClient,
  VERDICT_MS,
  WATCH_MS,
  clockPartKey,
  clockPartValue,
  type ConfigPart,
  type Coach,
  type DrandChain,
  type FeedSigner,
  type PlayerCfg,
} from "@onair/house-sim";
import { nodeStockfishTransport } from "@onair/house-sim/node";
import { AiCoach, AiGateway } from "./ai.ts";
import type { FeedEvent, HouseChannel } from "./channel.ts";
import { BotballChannel, EngineChannel, HiloChannel } from "./channels.ts";
import type { RunnerConfig } from "./config.ts";
import { FeedServer } from "./feed-server.ts";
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
}

/** Public config parts hashed into the house config root posted before air. */
export function configParts(cfg: Pick<RunnerConfig, "coachModel" | "headlineModels">, chain: DrandChain, aiEnabled: boolean): ConfigPart[] {
  return [
    { key: "sim.version", value: SIM_VERSION },
    { key: "sim.physics", value: PHYSICS_VERSION },
    { key: "sim.engine", value: ENGINE_VERSION },
    { key: "timing", value: JSON.stringify({ OPEN_MS, WATCH_MS, VERDICT_MS, CHECKPOINT_MS }) },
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
  readonly cfg: RunnerConfig;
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
  port = 0;
  private engine: UciClient | null = null;
  private ownsEngine = false;
  private timers: NodeJS.Timeout[] = [];
  private busy = new Set<string>();
  private listeners: ((e: FeedEvent) => void)[] = [];
  private overrides: RunnerOverrides;
  stopped = false;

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
    this.gateway = o.gateway !== undefined ? o.gateway : cfg.aiGatewayUrl ? new AiGateway({ url: cfg.aiGatewayUrl, token: cfg.aiGatewayToken, deadlineMs: cfg.aiDeadlineMs }) : null;
    this.parts = configParts(cfg, this.beacon.chain, !!this.gateway);
    this.configRoot = houseConfigRoot(this.parts);
  }

  onEvent(fn: (e: FeedEvent) => void): void {
    this.listeners.push(fn);
  }

  private emit = (e: FeedEvent): void => {
    this.server?.publish(e);
    for (const l of this.listeners) l(e);
  };

  hello(): Record<string, unknown> {
    return {
      feedKey: bytesToHex(this.signer.publicKey),
      ephemeralKey: this.ephemeralKey,
      configRoot: bytesToHex(this.configRoot),
      drandChain: this.beacon.chain,
      beacon: this.beacon.label,
      channels: this.channels.map((c) => c.name),
      status: this.channels.map((c) => c.status()),
      ...(this.chain instanceof SolanaHouseChain && this.chain.bond.length ? { bond: this.chain.bond } : {}),
    };
  }

  /** Build channels, resume from the last committed windows, commit the config, start the feed. */
  async init(): Promise<void> {
    const deps = { clock: this.clock, signer: this.signer, beacon: this.beacon, chain: this.chain, store: this.store, configRoot: this.configRoot, configParts: this.parts, emit: this.emit, log: this.log, publicBaseUrl: this.cfg.publicBaseUrl, ...(this.cfg.clock === "chain" ? { alignOpen: (at: number) => alignOpenToRound(this.beacon.chain, at) } : {}) };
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
      this.engineRoom = new EngineChannel(deps, { engine: this.engine, gateway: this.gateway, headlineModels: this.cfg.headlineModels, headlineUtc: this.cfg.headlineUtc, headlineWindows: this.cfg.headlineWindows });
      await this.engineRoom.init(this.overrides.seed, this.overrides.chessPlayers);
      this.channels.push(this.engineRoom as HouseChannel<unknown>);
    }
    if (this.cfg.channels.includes("hilo")) {
      this.hilo = new HiloChannel(deps);
      this.channels.push(this.hilo as HouseChannel<unknown>);
    }
    for (const c of this.channels) {
      const resumed = await c.resume();
      this.log(`[${c.name}] ${resumed ? `resumed at tick ${c.simTick()}, next window #${c.nextWindowId}` : "fresh start"}`);
    }
    // The house clock of every channel (tick baseTick happens at epochMs) goes into the config root, which is on chain before
    // any window opens (openCall refuses until it is): a window's start tick is then a pure function of the call's lock_at.
    const now = this.clock.now();
    for (const c of this.channels) c.start(now);
    this.parts = [...configParts(this.cfg, this.beacon.chain, !!this.gateway), ...this.channels.map((c) => ({ key: clockPartKey(c.name), value: clockPartValue(c.name, c.clock()) }))];
    this.configRoot = houseConfigRoot(this.parts);
    deps.configRoot = this.configRoot;
    deps.configParts = this.parts;
    this.store.writeJson("config.json", { configRoot: bytesToHex(this.configRoot), parts: this.parts, feedKey: bytesToHex(this.signer.publicKey) });
    await this.chain.commitHouseConfig({ configRoot: bytesToHex(this.configRoot), parts: this.parts });
    if (!this.overrides.noServer) {
      this.server = new FeedServer({ store: this.store, hello: () => this.hello(), status: () => ({ ...this.hello(), now: this.clock.now() }), log: this.log });
      this.server.framesSource = () => {
        const frames = this.botball?.takeFrames() ?? [];
        return frames.length ? [{ type: "frames", channel: "botball", frames }] : [];
      };
      this.port = await this.server.listen(this.cfg.port, this.cfg.host);
      this.log(`feed on :${this.port} (ws /feed), feed key ${bytesToHex(this.signer.publicKey)}, config root ${bytesToHex(this.configRoot)}`);
    }
  }

  /** Drive every channel up to `now` (tests use this with a manual clock). */
  async advanceAll(now: number): Promise<void> {
    for (const c of this.channels) await c.advance(now, Infinity);
  }

  /** Real-time loop: one independent async loop per channel, plus the heartbeat for the watchdog. */
  run(onFatal: (e: Error) => void): void {
    for (const c of this.channels) {
      const every = c.name === "botball" ? 5 : 50;
      this.timers.push(
        setInterval(() => {
          if (this.busy.has(c.name) || this.stopped) return;
          this.busy.add(c.name);
          c.advance(this.clock.now()).finally(() => {
            this.busy.delete(c.name);
            if (c.fatal) onFatal(c.fatal);
          });
        }, every),
      );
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

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.server?.close();
    if (this.chain instanceof SolanaHouseChain) await this.chain.drain();
    if (this.ownsEngine) this.engine?.terminate();
  }
}
