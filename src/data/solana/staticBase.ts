/**
 * What the Solana layer takes from the app instead of the chain: the stream catalog (fixtures keyed by app id), the pure curve,
 * and inert placeholders for the pieces that have a real implementation wired in createSolanaApi (Studio, shows) or none (house sim).
 * There is no mock engine here: nothing simulates calls, ticks or prices.
 */
import { creators, streams } from "../fixtures";
import { curvePrice } from "../math";
import type { BaseServices } from "./services";

const nope = (what: string) => async () => { throw new Error(`${what} needs the chain services`); };

export const staticBase: BaseServices = {
  streams: { list: async () => streams, get: async (id) => streams.find((s) => s.id === id), creator: (id) => creators.find((c) => c.id === id) },
  coins: { curvePrice },
  studio: {
    state: () => ({ live: false, ingestUrl: "", bond: 0, exposure: 0, exposureCap: 0, fees30d: { calls: 0, markets: 0, coin: 0 }, source: "chain" }),
    subscribe: () => () => undefined,
    profile: () => undefined, saveProfile: nope("Saving a creator profile"), own: () => undefined,
    goLive: nope("Going live"), endLive: nope("Ending the stream"), connectGame: nope("Connecting a game"), postBond: nope("Posting a bond"),
    async *launchCoin() { throw new Error("Coin launch needs the chain services"); },
  },
  shows: {
    commitPack: nope("Committing a pack"), pack: () => undefined, open: nope("Opening a question"), reveal: nope("Revealing an answer"), subscribe: () => () => undefined,
  },
  house: {
    subscribeTicks: () => () => undefined, coaches: () => [], subscribeCoaches: () => () => undefined,
    replay: async () => undefined, verify: async () => ({ ok: false, hash: "", detail: "No replay without the relay" }),
  },
};
