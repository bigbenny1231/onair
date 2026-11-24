import { silentLogger, type Logger } from "./log.js";
import type { FrameInclusion } from "./verdict/service.js";

/**
 * Event feeder: what makes the agents act without anyone posting to them.
 *
 * The agents poll public HTTP APIs and chain reads and turn what they see into the events the Runner already
 * understands, so no other service needs to know the agents exist:
 *
 *   vault_snapshot      every FEED_VAULT_MS: Vault, PerpMarket and MarketLink accounts read from chain (ChainReader)
 *   verdict_requested   a new FramesCommitted event on the indexer (GET /v1/events) for a call on a grade M stream:
 *                       the question from /v1/calls/:id, frames and inclusion proofs from the proof worker
 *   symbols             Coin symbols from the indexer (GET /v1/coins) feed the screener's symbol_unique check
 *
 * Packs (host lines) are pulled from the house runner's public pack files by pack id (GET /packs/:id.json), listed
 * from its /status. Coin screening is wallet-signed through /studio and does not need a feeder.
 *
 * A source that fails is logged and retried on the next tick; one failing source never stops the others.
 */
export type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Chain reads for vault snapshots, in the units the strategies use (u64 base units). */
export interface ChainReader {
  slot(): Promise<number>;
  vaults(): Promise<{ kind: number; mode: number; free: bigint; reserved: bigint; outstanding: bigint; paused: boolean; totalLoss: bigint; navPeak?: bigint; address: string }[]>;
  perps(): Promise<{ market: string; tempoVault: string; reserved: bigint; openInterest: bigint; cap: bigint; settled: boolean }[]>;
  markets(): Promise<{ link: string; mode: number; status: number; endTs: number; lpDeposited: bigint; lpReturned: bigint; stage: string; creator: string }[]>;
  /** Number of open disputes touching vault positions; 0 when unknown. */
  openDisputes?(): Promise<number>;
}

export interface FeederConfig {
  indexerUrl?: string;
  proofUrl?: string;
  houseUrl?: string;
  /** Poll interval for events and packs. */
  pollMs?: number;
  /** Vault snapshot interval. */
  vaultMs?: number;
  /** At most this many frames go to the models (the gateway takes 2 to 4). */
  framesPerVerdict?: number;
  /** A verdict is requested only after the call's watch window ended (ms since epoch, from the indexer). */
  requireWatchEnded?: boolean;
}

export interface FeederDeps {
  handle: (evt: unknown) => Promise<unknown>;
  fetch?: Fetch;
  chain?: ChainReader;
  logger?: Logger;
  now?: () => number;
  /** Bearer token for the house runner or indexer when they have one (none today: public reads). */
}

const KIND = ["sentinel", "oracle", "tempo", "herald"] as const;
const MODE = ["play", "real"] as const;

function hexOf(v: unknown): string | null {
  if (typeof v === "string" && /^[0-9a-f]{64}$/i.test(v)) return v.toLowerCase();
  if (Array.isArray(v) && v.length === 32 && v.every((x) => Number.isInteger(x) && x >= 0 && x < 256)) return Buffer.from(v as number[]).toString("hex");
  return null;
}

export class EventFeeder {
  private timers: NodeJS.Timeout[] = [];
  private logger: Logger;
  private fetchImpl: Fetch;
  private now: () => number;
  /** Subjects already handed to the verdict service (bounded). */
  private seenSubjects = new Set<string>();
  private seenPacks = new Set<string>();
  private cursorSlot = 0;
  private running = new Set<string>();
  readonly stats = { vaultTicks: 0, verdicts: 0, packs: 0, errors: 0 };

  constructor(private readonly cfg: FeederConfig, private readonly deps: FeederDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init) as never);
    this.now = deps.now ?? (() => Date.now());
  }

  start() {
    const poll = this.cfg.pollMs ?? 5000;
    const vault = this.cfg.vaultMs ?? 15_000;
    const every = (name: string, ms: number, fn: () => Promise<unknown>) => {
      const run = () => {
        if (this.running.has(name)) return;
        this.running.add(name);
        fn()
          .catch((e) => {
            this.stats.errors++;
            this.logger.log("warn", "feeder source failed", { source: name, error: e instanceof Error ? e.message : String(e) });
          })
          .finally(() => this.running.delete(name));
      };
      run();
      const t = setInterval(run, ms);
      t.unref?.();
      this.timers.push(t);
    };
    if (this.deps.chain) every("vaults", vault, () => this.tickVaults());
    if (this.cfg.indexerUrl && this.cfg.proofUrl) every("verdicts", poll, () => this.tickVerdicts());
    if (this.cfg.houseUrl) every("packs", poll, () => this.tickPacks());
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private async getJson<T>(url: string): Promise<T> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await this.fetchImpl(url, { signal: ctl.signal });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return (await res.json()) as T;
    } finally {
      clearTimeout(t);
    }
  }

  /* ---------------- vault snapshots ---------------- */

  /** One snapshot event per vault, with the context its strategy reads. Exposed for tests. */
  async tickVaults(): Promise<number> {
    const chain = this.deps.chain!;
    const [slot, vaults, perps, markets, disputes] = await Promise.all([chain.slot(), chain.vaults(), chain.perps(), chain.markets(), chain.openDisputes?.() ?? Promise.resolve(0)]);
    const nowS = Math.floor(this.now() / 1000);
    const takenAt = new Date(this.now()).toISOString();
    let sent = 0;
    for (const v of vaults) {
      const kind = KIND[v.kind];
      const mode = MODE[v.mode];
      if (!kind || !mode) continue;
      const total = v.free + v.reserved + v.outstanding;
      // Drawdown from booked losses against what the vault holds plus those losses (the chain keeps no NAV peak).
      const drawdownBps = v.totalLoss > 0n && total + v.totalLoss > 0n ? Number((v.totalLoss * 10_000n) / (total + v.totalLoss)) : 0;
      const context: Record<string, unknown> = {};
      if (kind === "tempo") {
        context.perps = perps
          .filter((p) => !p.settled && p.tempoVault === v.address)
          .map((p) => ({ market: p.market, reserved: p.reserved.toString(), cap: p.cap.toString(), openInterest: p.openInterest.toString() }));
      }
      if (kind === "oracle") {
        context.markets = markets
          .filter((m) => m.mode === v.mode)
          .map((m) => ({
            marketId: m.link,
            depth: (m.lpDeposited > m.lpReturned ? m.lpDeposited - m.lpReturned : 0n).toString(),
            secondsToEnd: Math.max(0, m.endTs - nowS),
            resolved: m.status !== 0,
            // The Oracle vault's own share per market is not readable from the market account: 0 means the agent
            // never proposes a withdrawal from it (it only deposits), which the chain adapter cannot propose anyway.
            oracleShare: "0",
            destination: m.stage,
            creator: m.creator,
          }));
      }
      const snapshot = { kind, mode, slot, takenAt, free: v.free.toString(), reserved: v.reserved.toString(), outstanding: v.outstanding.toString(), paused: v.paused, drawdownBps, disputesOpen: disputes };
      await this.deps.handle({ type: "vault_snapshot", snapshot, context });
      sent++;
    }
    this.stats.vaultTicks += sent;
    return sent;
  }

  /* ---------------- verdict requests ---------------- */

  async tickVerdicts(): Promise<number> {
    const idx = this.cfg.indexerUrl!.replace(/\/$/, "");
    const events = await this.getJson<{ signature: string; seq: number; slot: number; data: Record<string, unknown> }[]>(`${idx}/v1/events?name=FramesCommitted&sinceSlot=${this.cursorSlot}&limit=100`);
    let handled = 0;
    // Oldest first, so the cursor only moves past events that were looked at.
    for (const e of [...events].sort((a, b) => a.slot - b.slot)) {
      const subject = String(e.data.subject ?? "");
      if (!subject || this.seenSubjects.has(subject)) continue;
      const root = hexOf(e.data.root);
      if (!root) continue;
      try {
        if (await this.requestVerdict(subject, root, Number(e.data.frame_count))) handled++;
        this.remember(subject);
        this.cursorSlot = Math.max(this.cursorSlot, e.slot);
      } catch (err) {
        // Not remembered: the next tick tries again (the proof worker may not have the frames yet).
        this.stats.errors++;
        this.logger.log("warn", "verdict request failed", { subject, error: err instanceof Error ? err.message : String(err) });
        break;
      }
    }
    return handled;
  }

  private remember(subject: string) {
    this.seenSubjects.add(subject);
    if (this.seenSubjects.size > 5000) this.seenSubjects.delete(this.seenSubjects.values().next().value as string);
  }

  private async requestVerdict(subject: string, root: string, frameCount: number): Promise<boolean> {
    const idx = this.cfg.indexerUrl!.replace(/\/$/, "");
    const proof = this.cfg.proofUrl!.replace(/\/$/, "");
    const call = await this.getJson<{ streamId: string; question: string; status: string; watchEndsAt?: number } | null>(`${idx}/v1/calls/${subject}`).catch(() => null);
    if (!call) return false;
    const stream = await this.getJson<{ grade?: string; kind?: string }>(`${idx}/v1/streams/${call.streamId}`);
    // Only grade M calls are judged by the AI pair; feed (F) calls settle on the creator's signed feed.
    if (stream.grade !== "M") return false;
    if (this.cfg.requireWatchEnded !== false && call.watchEndsAt && call.watchEndsAt > this.now()) throw new Error("watch window not over yet");
    const view = await this.getJson<{ frames: { index: number; hash: string }[]; root: { hash: string } | null; frameCount: number }>(`${proof}/calls/${subject}/frames`);
    if (!view.root || view.root.hash !== root || view.frames.length !== frameCount) throw new Error("proof worker frames do not match the committed root yet");
    const want = Math.min(4, Math.max(2, this.cfg.framesPerVerdict ?? 4));
    if (view.frames.length < 2) return false;
    // Evenly spread, always including the last frame (the end of the window).
    const picks = new Set<number>();
    for (let k = 0; k < Math.min(want, view.frames.length); k++) picks.add(Math.round((k * (view.frames.length - 1)) / (Math.min(want, view.frames.length) - 1)));
    const chosen = [...picks].sort((a, b) => a - b).map((i) => view.frames[i]!);
    const frames: { mime: "image/jpeg"; data: string }[] = [];
    const inclusion: FrameInclusion[] = [];
    for (const f of chosen) {
      const res = await this.fetchImpl(`${proof}/frames/${f.hash}`);
      if (!res.ok) throw new Error(`frame ${f.hash}: HTTP ${res.status}`);
      frames.push({ mime: "image/jpeg", data: Buffer.from(await res.arrayBuffer()).toString("base64") });
      const p = await this.getJson<{ index: number; frameCount: number; path: FrameInclusion["path"] }>(`${proof}/calls/${subject}/proof/${f.hash}`);
      inclusion.push({ index: p.index, frameCount: p.frameCount, path: p.path });
    }
    const creatorAuthored = stream.kind !== "house";
    await this.deps.handle({ type: "verdict_requested", grade: "M", subject, question: call.question, frames, committedRoot: root, inclusion, creatorAuthored });
    this.stats.verdicts++;
    return true;
  }

  /* ---------------- host packs ---------------- */

  async tickPacks(): Promise<number> {
    const house = this.cfg.houseUrl!.replace(/\/$/, "");
    const status = await this.getJson<unknown>(`${house}/status`);
    const ids = findPackIds(status);
    let n = 0;
    for (const id of new Set(ids)) {
      if (this.seenPacks.has(id) || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) continue;
      // The public pack (house-sim Pack): entries[].question is the public question, answers are only committed.
      const pack = await this.getJson<{ root?: string; entries?: { question?: { index?: number; text?: string; item?: string } }[] }>(`${house}/packs/${id}.json`);
      const questions = (pack.entries ?? [])
        .map((e, i) => ({ id: String(e.question?.index ?? i), prompt: String(e.question?.text ?? "") }))
        .filter((q) => q.prompt);
      if (!questions.length) continue;
      await this.deps.handle({ type: "pack_committed", pack: { packId: id, root: pack.root ?? "", questions } });
      this.seenPacks.add(id);
      this.stats.packs++;
      n++;
    }
    return n;
  }
}

/** Every pack id the house runner's status mentions (a "packId" field anywhere in the JSON). */
export function findPackIds(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || !v || typeof v !== "object") return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === "packId" && typeof x === "string") out.push(x);
    else findPackIds(x, out, depth + 1);
  }
  return out;
}
