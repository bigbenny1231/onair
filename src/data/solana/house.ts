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
  checkpoints: { tick: number; stateHash: string; prevDigest: string; sig: string }[];
  verdict: { outcome: string; initialStateHash: string; finalStateHash: string; checkpointRoot: string; sig: string };
  display?: { pbp?: { tick?: number; line?: string; kind?: string }[] };
};

export interface HouseDeps {
  feed?: HouseFeed;
  /** Kept for callers that still pass the in-browser sim; it is never used on chain. */
  base?: HouseService;
  relayUrl?: string;
  port: ChainPort;
  indexer: Indexer;
  cluster: "devnet" | "localnet" | "mainnet";
  /** call key (as the UI knows it) → call address and app stream id */
  resolve(callId: string): { address: string; streamId: string } | undefined;
  fetch?: typeof fetch;
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const keyHex = (k: string) => (/^[0-9a-f]{64}$/i.test(k) ? k.toLowerCase() : toHex(new Uint8Array(getAddressEncoder().encode(toAddress(k)))));

export function solanaHouse(d: HouseDeps): HouseService {
  const { feed } = d;
  const f = d.fetch ?? ((u: string) => fetch(u));
  const raw = new Map<string, { bundle: SimBundle; address: string; streamId: string }>();

  return {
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
      const out: ReplayBundle = { callId, streamId: r.streamId, seed: bundle.windowId, drandRound: bundle.drand.round, checkpoints: bundle.checkpoints.map((c) => c.stateHash), stateHash: bundle.verdict.finalStateHash, events };
      return out;
    },

    async verify(ui) {
      const entry = raw.get(ui.callId);
      if (!entry) return { ok: false, hash: "", detail: "Fetch the replay bundle first" };
      const { bundle, address } = entry;
      const sim = await import("../../../packages/house-sim/src/index.ts");
      // Pin the feed key to the house creator on chain, and the root to the on-chain verdict.
      const call = await d.port.call(address).catch(() => undefined);
      const stream = call ? await d.port.stream(call.stream).catch(() => undefined) : undefined;
      // The pinned feed key comes from the Creator account over RPC (the indexer only serves it for display).
      const feedKey = stream ? await d.port.feedKey(stream.creator).catch(() => undefined) : undefined;
      const expected = feedKey ? keyHex(feedKey) : undefined;
      const onChain = await d.port.verdict(address);
      const chains = [sim.QUICKNET, ...(d.cluster === "localnet" && feed?.hello?.drandChain ? [feed.hello.drandChain as unknown as typeof sim.QUICKNET] : [])];
      const pins: string[] = [];
      if (!expected) return { ok: false, hash: bundle.verdict.finalStateHash, detail: "Could not read the house feed key from chain" };
      if (!onChain) return { ok: false, hash: bundle.verdict.finalStateHash, detail: "No verdict on chain for this call yet" };
      const rootOk = onChain.evidenceRoot.toLowerCase() === bundle.verdict.checkpointRoot.toLowerCase();
      pins.push(rootOk ? "root matches the on-chain verdict" : "root differs from the on-chain verdict");

      if (bundle.channel !== "engine-room") {
        const r = await sim.verify(bundle as unknown as Parameters<typeof sim.verify>[0], { expectedFeedKey: expected, chains });
        const failed = r.checks.find((c) => !c.ok);
        const ok = r.ok && rootOk;
        return { ok, hash: r.finalStateHash ?? bundle.verdict.finalStateHash, detail: ok ? `Re-ran the window from its seed: ${bundle.checkpoints.length} signed checkpoints, outcome ${r.outcome}, ${pins[0]}` : failed ? `Check failed: ${failed.name}${failed.detail ? ` (${failed.detail})` : ""}` : pins[0] };
      }

      // Engine Room: signatures, hash chain and Merkle root of the signed checkpoints.
      const pk = bundle.feedKey.toLowerCase();
      if (pk !== expected) return { ok: false, hash: bundle.verdict.finalStateHash, detail: "Signed by a key that is not the house feed key" };
      const leaves: Uint8Array[] = [];
      // the first checkpoint links to the channel's previous one (zeros on a fresh channel); the rest chain here
      let prev: Uint8Array = bundle.checkpoints[0] ? sim.hexToBytes(bundle.checkpoints[0].prevDigest) : sim.ZERO32;
      for (const c of bundle.checkpoints) {
        const msg = sim.encodeCheckpoint({ channel: bundle.channel, windowId: bundle.windowId, tick: c.tick, stateHash: sim.hexToBytes(c.stateHash), prevDigest: prev } as Parameters<typeof sim.encodeCheckpoint>[0]);
        if (toHex(prev) !== c.prevDigest.toLowerCase() || !sim.verifySig(pk, msg, c.sig)) return { ok: false, hash: bundle.verdict.finalStateHash, detail: `Checkpoint at tick ${c.tick} does not check` };
        prev = sim.digest(msg);
        leaves.push(prev);
      }
      const root = toHex(sim.merkleRoot(leaves));
      const ok = root === bundle.verdict.checkpointRoot.toLowerCase() && rootOk;
      return { ok, hash: bundle.verdict.finalStateHash, detail: ok ? `Checked ${leaves.length} signed checkpoints, their chain and root; ${pins[0]}. A full re-run needs the judge engine.` : "Checkpoint root does not match" };
    },
  };
}
