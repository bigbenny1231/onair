/**
 * HouseService on Solana: the live feed comes from the relay (HouseFeed). With no relay configured or none sending,
 * the channels are offline: nothing is shown and no simulated feed stands in for the one that decides the call. Verify replay fetches the real replay bundle
 * of the settled window (relay `/house/bundle/<call>`, from the house runner) and checks it in the browser:
 *  - Botball and Higher or Lower: @onair/house-sim `verify()` re-runs the window from its revealed secret and
 *    drand round and checks every signature, the beacon, each checkpoint and the outcome;
 *  - Engine Room: re-running needs the Stockfish judge engine, which the browser does not load, so it checks
 *    the signed checkpoints, their hash chain and their Merkle root, and says so;
 * and in both cases pins the feed key to the house creator account and the root to the on-chain verdict.
 */
import { address as toAddress, getAddressEncoder } from "@solana/kit";
import type { HouseService } from "../services/contracts";
import type { ReplayBundle } from "../types";
import type { Indexer } from "./indexer";
import type { ChainPort } from "./port";
import { CHANNEL_OF, type HouseFeed } from "./relay";

type SimBundle = {
  v: number; channel: "botball" | "engine-room" | "hilo"; windowId: number; feedKey: string;
  drandChain: { hash: string; publicKey: string; genesis: number; period: number };
  drand: { round: number; signature: string };
  configRoot?: string;
  open?: { questionHash?: string; lockAtMs?: number; questionId?: number };
  checkpoints: { tick: number; stateHash: string; prevDigest: string; sig: string }[];
  verdict: { outcome: string; initialStateHash: string; finalStateHash: string; checkpointRoot: string; sig: string };
  display?: { pbp?: { tick?: number; line?: string; kind?: string }[] };
};

export interface HouseDeps {
  feed?: HouseFeed;
  /** Kept for callers that still pass the in-browser sim; it is never used on chain. */
  base?: HouseService;
  relayUrl?: string;
  /** The house runner's base (GET /watch?channel=, GET /status). */
  liveUrl?: string;
  port: ChainPort;
  indexer: Indexer;
  cluster: "devnet" | "localnet" | "mainnet";
  /**
   * Accept the drand chain key the relay sends in its hello (a LOCAL test beacon). Only for an explicit localnet cluster on a loopback RPC:
   * anywhere else the relay would choose the key that signs the very randomness it is checked against (RT-E-5).
   */
  trustRelayDrand?: boolean;
  /** call key (as the UI knows it) → call address and app stream id */
  resolve(callId: string): { address: string; streamId: string } | undefined;
  fetch?: typeof fetch;
  /**
   * The judge engine for Engine Room re-runs (stockfish-19-lite-single in a Web Worker). Absent or failing: Engine Room is checked by its signature chain and
   * labelled so (P6-04). The default loads `engineUrl` lazily on first use.
   */
  engine?: () => Promise<import("../../../packages/house-sim/src/index.ts").UciClient | undefined>;
  /** Where the stockfish worker script is served (default /stockfish/stockfish-19-lite-single.js). */
  engineUrl?: string;
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const keyHex = (k: string) => (/^[0-9a-f]{64}$/i.test(k) ? k.toLowerCase() : toHex(new Uint8Array(getAddressEncoder().encode(toAddress(k)))));

/** onair_proof CommitKind::CONFIG_ROOT. */
const COMMIT_CONFIG_ROOT = 1;

export function solanaHouse(d: HouseDeps): HouseService {
  const { feed } = d;
  const f = d.fetch ?? ((u: string) => fetch(u));
  const raw = new Map<string, { bundle: SimBundle; address: string; streamId: string }>();
  let engineP: Promise<import("../../../packages/house-sim/src/index.ts").UciClient | undefined> | undefined;
  /** One engine for the page, started on the first Engine Room verify; undefined when the browser cannot run it. */
  // A failed start is not remembered: the next verify tries again (a slow first load must not switch the replay check off for the whole session).
  const getEngine = () => {
    if (engineP) return engineP;
    const p = (d.engine ? d.engine() : (async () => {
      try {
        if (typeof Worker === "undefined") return undefined;
        const sim = await import("../../../packages/house-sim/src/index.ts");
        const c = new sim.UciClient(sim.workerTransport(d.engineUrl ?? "/stockfish/stockfish-19-lite-single.js"));
        await Promise.race([c.init(), new Promise((_, rej) => setTimeout(() => rej(new Error("engine start timed out")), 20_000))]);
        return c;
      } catch { return undefined; }
    })()).catch(() => undefined);
    engineP = p;
    void p.then((c) => { if (!c && engineP === p) engineP = undefined; });
    return p;
  };

  // The runner pauses a channel nobody watches: tell it someone does (about every 60 s, and once on open), and read why a channel has no call.
  const note = new Map<string, string | undefined>();
  const live = d.liveUrl?.replace(/\/$/, "");
  const safeFetch = async (u: string) => { try { return await f(u); } catch { return undefined; } };
  async function readStatus(ch: string) {
    const r = await safeFetch(`${live}/status`);
    if (!r?.ok) return;
    try {
      const j = (await r.json()) as { status?: { channel?: string; paused?: { reason?: string } | null; warmingUp?: boolean }[] };
      const c = j.status?.find((x) => x.channel === ch);
      const why = c?.paused?.reason ?? "";
      note.set(ch, /keeper/i.test(why) ? "Paused: house wallet is being topped up" : /waiting for viewers/i.test(why) || c?.warmingUp ? "Starting up, first call in a few seconds" : undefined);
    } catch { /* keep the last note */ }
  }

  return {
    watch(streamId) {
      const ch = CHANNEL_OF[streamId];
      if (!live || !ch) return () => undefined;
      let on = true;
      const ping = async () => {
        if (!on || (typeof document !== "undefined" && document.hidden)) return;
        await safeFetch(`${live}/watch?channel=${encodeURIComponent(ch)}`);
        await readStatus(ch);
      };
      void ping();
      const t = setInterval(() => void ping(), 60_000);
      // Until the first call opens the status is read faster, so "starting up" clears as soon as it is true.
      const quick = setInterval(() => { if (note.get(ch)) void readStatus(ch); }, 8_000);
      return () => { on = false; clearInterval(t); clearInterval(quick); };
    },
    note(streamId) { const ch = CHANNEL_OF[streamId]; return ch ? note.get(ch) : undefined; },
    subscribeTicks(streamId, cb) {
      const ch = CHANNEL_OF[streamId];
      if (!feed || !ch) return () => undefined;
      return feed.subscribeTicks(ch, cb);
    },
    coaches(streamId) {
      const ch = CHANNEL_OF[streamId];
      return feed && ch && feed.live() ? feed.coaches(ch) : [];
    },
    subscribeCoaches(streamId, cb) {
      const ch = CHANNEL_OF[streamId];
      if (!feed || !ch) return () => undefined;
      return feed.subscribeCoaches(ch, cb);
    },
    trust(streamId) { const ch = CHANNEL_OF[streamId]; return feed && ch ? feed.trust(ch) : undefined; },
    online(streamId) { const ch = CHANNEL_OF[streamId]; return !!feed && !!ch && feed.live(); },

    async replay(callId) {
      const r = d.resolve(callId);
      if (!r || !d.relayUrl) return undefined;
      let res: Response;
      try { res = await f(`${d.relayUrl.replace(/^ws/, "http").replace(/\/$/, "")}/house/bundle/${r.address}`); } catch { return undefined; }
      if (!res.ok) return undefined;
      const bundle = (await res.json()) as SimBundle;
      if (bundle?.v !== 1 || !Array.isArray(bundle.checkpoints)) return undefined;
      raw.set(callId, { bundle, address: r.address, streamId: r.streamId });
      const events = (bundle.display?.pbp ?? []).filter((p) => p.line).map((p) => ({ t: Number(p.tick ?? 0), what: String(p.line) }));
      const out: ReplayBundle = { callId, streamId: r.streamId, seed: bundle.windowId, drandRound: bundle.drand.round, checkpoints: bundle.checkpoints.map((c) => c.stateHash), stateHash: bundle.verdict.finalStateHash, events, ...(typeof (bundle.display as { trust?: unknown } | undefined)?.trust === "string" ? { trust: (bundle.display as { trust: string }).trust } : {}) };
      return out;
    },

    async verify(ui) {
      const entry = raw.get(ui.callId);
      if (!entry) return { ok: false, hash: "", detail: "Fetch the replay bundle first" };
      const { bundle, address } = entry;
      const fail = (detail: string) => ({ ok: false, hash: bundle.verdict.finalStateHash, detail });
      const sim = await import("../../../packages/house-sim/src/index.ts");
      // Everything the replay is checked against comes from the CHAIN (RT-E-4): the call, its stream and creator, the config-root commitment, the verdict.
      const call = await d.port.call(address).catch(() => undefined);
      if (!call) return fail("Could not read this call from chain");
      const stream = await d.port.stream(call.stream).catch(() => undefined);
      if (!stream) return fail("Could not read this call's stream from chain");
      if (!stream.isHouse) return fail("This call is not on a house stream");
      // The pinned feed key comes from the Creator account over RPC (the indexer only serves it for display).
      const feedKey = await d.port.feedKey(stream.creator).catch(() => undefined);
      const expected = feedKey ? keyHex(feedKey) : undefined;
      if (!expected) return fail("Could not read the house feed key from chain");
      const onChain = await d.port.verdict(address);
      if (!onChain) return fail("No verdict on chain for this call yet");
      const cfg = await d.port.configCommit?.(stream.creator, bundle.configRoot ?? "").catch(() => undefined);
      if (!cfg || cfg.hash.toLowerCase() !== (bundle.configRoot ?? "").toLowerCase()) return fail("The house config this window ran under is not committed on chain");
      const chains = [sim.QUICKNET, ...(d.trustRelayDrand && feed?.hello?.drandChain ? [feed.hello.drandChain as unknown as typeof sim.QUICKNET] : [])];
      const rootOk = onChain.evidenceRoot.toLowerCase() === bundle.verdict.checkpointRoot.toLowerCase();
      const pins: string[] = [rootOk ? "root matches the on-chain verdict" : "root differs from the on-chain verdict"];
      // The house's signed outcome must be the verdict it posted (an overturned verdict keeps the original outcome for this comparison).
      const posted = onChain.originalOutcome || onChain.outcome;
      const outcomeCode = (o: string | null | undefined) => (o === "YES" ? 1 : o === "NO" ? 2 : o === "VOID" ? 3 : 0);

      const engine = bundle.channel === "engine-room" ? await getEngine() : undefined;
      if (bundle.channel !== "engine-room" || engine) {
        // P4-02: the house posts ONE CONFIG_ROOT commitment (the open anchor) between open_call and lock_call of a call. The indexer lists the candidates; the
        // CHAIN is asked about each (its PDA, creator, kind and time), and the window must have been bound to that single commitment. None or several: the
        // anchor is not pinned here (the check after the replay still looks the window's own anchor up).
        let expectedOpenAnchor: string | undefined;
        const cands = (await d.indexer.commitments?.(stream.creator, COMMIT_CONFIG_ROOT, call.openedAt, call.lockAt).catch(() => undefined)) ?? [];
        const onChainAnchors: string[] = [];
        for (const c of cands.slice(0, 6)) {
          if (c.hash.toLowerCase() === (bundle.configRoot ?? "").toLowerCase()) continue;
          const chk = await d.port.configCommit?.(stream.creator, c.hash).catch(() => undefined);
          if (chk && chk.hash.toLowerCase() === c.hash.toLowerCase() && chk.committedAt >= call.openedAt && chk.committedAt <= call.lockAt) onChainAnchors.push(c.hash.toLowerCase());
        }
        if (onChainAnchors.length === 1) expectedOpenAnchor = onChainAnchors[0];
        // P4-03: a Higher or Lower pack (60 questions) is seeded from the lock round of an earlier call on this stream. The pack's seed names that call (seed.call) and the
        // chain is asked about it; a pack made before that field is pinned by counting (window k of a pack is call `index - k`). The first pack after a fresh start has no
        // earlier call: it is replayed and reported as NOT seed-pinned, never as "does not match".
        const qid = Number(bundle.open?.questionId ?? 0);
        const pin = bundle.channel === "hilo"
          ? await sim.resolvePackSeed({
            seed: (bundle as unknown as { question?: { seed?: { round: number; call?: string } } }).question?.seed, stream: call.stream, callIndex: call.index, questionId: qid,
            readCall: async (a: string) => { const c = await d.port.call(a); return c ? { stream: c.stream, index: c.index, drandRound: c.drandRound, neverLocked: sim.callNeverLocked(c.phase, c.voidReason) } : undefined; },
            readIndex: async (i: number) => { const c = (await d.port.callAt(call.stream, i)).view; return c ? { stream: c.stream, index: c.index, drandRound: c.drandRound, neverLocked: sim.callNeverLocked(c.phase, c.voidReason) } : undefined; },
            roundOfIndex: async (i: number) => { const rs = d.port.callRoundsBefore ? await d.port.callRoundsBefore(call.stream, call.index, call.index - i).catch(() => undefined) : undefined; return rs && rs.length === call.index - i ? rs[rs.length - 1] : undefined; },
          })
          : undefined;
        const expectedPackSeedRound = pin?.status === "pinned" ? pin.round : pin?.status === "wrong" ? pin.expected : undefined;
        const r = await sim.verify(bundle as unknown as Parameters<typeof sim.verify>[0], {
          ...(engine ? { engine } : {}), expectedFeedKey: expected, chains,
          expectedLockAtMs: call.lockAt * 1000, expectedDrandRound: call.drandRound, expectedQuestionHash: call.questionHash,
          call: { pubkey: new Uint8Array(getAddressEncoder().encode(toAddress(address))), secretHash: call.secretHash ?? "" },
          expectedConfigRoot: cfg.hash, configCommittedAtMs: cfg.committedAt * 1000, callOpenedAtMs: call.openedAt * 1000,
          ...(expectedOpenAnchor ? { expectedOpenAnchor } : {}), ...(expectedPackSeedRound !== undefined ? { expectedPackSeedRound } : {}),
        });
        // P4-02: a headline window's open anchor (sha256 of its signed open message and its bind checkpoint) is committed on chain right after open_call
        // (a CONFIG_ROOT commitment whose subject is the anchor). The window must have been bound to that very commitment, and it must predate the lock.
        let anchorNote: string | undefined;
        if (r.openAnchor) {
          const anchor = await d.port.configCommit?.(stream.creator, r.openAnchor).catch(() => undefined);
          if (!anchor || anchor.hash.toLowerCase() !== r.openAnchor.toLowerCase()) anchorNote = "The window's open anchor is not committed on chain";
          else if (anchor.committedAt > call.lockAt) anchorNote = "The window's open anchor was committed after the call locked";
        }
        // a seed that names a call that does not fit is a failure; one with nothing on chain to pin it (the first pack after a start) is reported as such
        const seedNote = pin?.status === "wrong" ? pin.detail : undefined;
        const seedUnpinned = pin?.status === "unpinned" && r.ok && !!r.pinnedExceptSeed;
        const failed = r.checks.find((c) => !c.ok);
        const outcomeOk = outcomeCode(r.outcome) === posted;
        // An LLM headline window with every on-chain pin but no independent check of its moves replayed fine: it passes, labelled operator-trusted (never "does not match").
        const independent = r.ok && r.pinned;
        const seedDetail = seedUnpinned && pin?.status === "unpinned" ? `Replayed from its seed and tied to this call: ${bundle.checkpoints.length} signed checkpoints, outcome ${r.outcome}, ${pins[0]}. The pack's seed is not pinned to the chain: ${pin.detail}.` : undefined;
        const ok = r.ok && (r.pinned || !!r.pinnedExceptTrust || seedUnpinned) && rootOk && outcomeOk && !anchorNote && !seedNote;
        const detail = anchorNote ?? seedNote ?? seedDetail ?? (ok && !independent ? `Replayed from its seed and tied to this call: ${bundle.checkpoints.length} signed checkpoints, outcome ${r.outcome}, ${pins[0]}. The AI moves in this window are operator-trusted: nobody outside the operator re-derived them.` : ok ? `Re-ran the window from its seed: ${bundle.checkpoints.length} signed checkpoints, outcome ${r.outcome}, matches this call's lock time, drand round, question and sealed secret, ${pins[0]}`
          : failed ? `Check failed: ${failed.name}${failed.detail ? ` (${failed.detail})` : ""}`
          : r.ok && !r.pinned ? "The replay is not tied to this call's on-chain fields"
          : r.ok && !outcomeOk ? `The replay ends ${r.outcome}, but the verdict on chain is ${posted === 1 ? "YES" : posted === 2 ? "NO" : "VOID"}`
          : pins[0]!);
        return { ok, hash: r.finalStateHash ?? bundle.verdict.finalStateHash, detail, method: "re-run" as const, trust: r.trust, attest: r.attestCheck, independent, ...(seedUnpinned ? { seedPinned: false } : {}) };
      }

      // Engine Room: signatures, hash chain and Merkle root of the signed checkpoints.
      const pk = bundle.feedKey.toLowerCase();
      if (pk !== expected) return fail("Signed by a key that is not the house feed key");
      const open = bundle.open;
      if (!open || open.questionHash?.toLowerCase() !== call.questionHash.toLowerCase() || open.lockAtMs !== call.lockAt * 1000) return fail("The window is not this call's: question or lock time differ from chain");
      if (outcomeCode(bundle.verdict.outcome) !== posted) return fail("The window's outcome is not the verdict on chain");
      const leaves: Uint8Array[] = [];
      // the first checkpoint links to the channel's previous one (zeros on a fresh channel); the rest chain here
      let prev: Uint8Array = bundle.checkpoints[0] ? sim.hexToBytes(bundle.checkpoints[0].prevDigest) : sim.ZERO32;
      for (const c of bundle.checkpoints) {
        const msg = sim.encodeCheckpoint({ channel: bundle.channel, windowId: bundle.windowId, tick: c.tick, stateHash: sim.hexToBytes(c.stateHash), prevDigest: prev } as Parameters<typeof sim.encodeCheckpoint>[0]);
        if (toHex(prev) !== c.prevDigest.toLowerCase() || !sim.verifySig(pk, msg, c.sig)) return { ok: false, method: "signature chain" as const, hash: bundle.verdict.finalStateHash, detail: `Checkpoint at tick ${c.tick} does not check` };
        prev = sim.digest(msg);
        leaves.push(prev);
      }
      const root = toHex(sim.merkleRoot(leaves));
      const ok = root === bundle.verdict.checkpointRoot.toLowerCase() && rootOk;
      return { ok, method: "signature chain" as const, hash: bundle.verdict.finalStateHash, detail: ok ? `Checked ${leaves.length} signed checkpoints, their chain and root; ${pins[0]}. The judge engine did not load here, so the moves were not re-played.` : "Checkpoint root does not match" };
    },
  };
}
