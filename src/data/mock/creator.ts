/**
 * The creator side of the sample (preview / Play) build: one creator at a time, no wallet, no network.
 * Profile, bond, live state, Show Coin, perks and launched markets live here in memory. `reset` puts every
 * piece back, so the demo can start again from "not a creator".
 */
import { coins, creators, perps, segmentMarkets, streams, tiers } from "../fixtures";
import { hueFor, profileToCreator, profileToStream, streamIdFor, validateProfile } from "../creatorProfile";
import { bondCap, CREATOR_CALL_FEE, fromUnit, GRADUATION_M, MIN_BOND_PLAY_PTS, PM_AMM_CREATOR_FEE } from "../math";
import type { Coin, Creator, CreatorProfile, Mode, OwnCreator, Perp, PerkTier, ProfileInput, SegmentMarket, ShowPack, Stream, Vote } from "../types";
import type { LaunchInput, LaunchResult, StudioService, StudioState } from "../services/contracts";
import { copy } from "../source";
import { engine, resolveHooks } from "./engine";
import { ledger } from "./ledger";
import { Emitter, sig, sleep } from "./util";

export interface MockCreatorDeps {
  /** The committed Show pack the host console holds, if any. */
  pack(): ShowPack | undefined;
  /** The mock curve maps shared with coins.list / price / quote (millions sold; graduation point). */
  curve: { supply: Map<string, number>; max: Map<string, number> };
  /** The mock market book (pm-AMM stand-in) that Launch's segment markets join. */
  book: { add(m: SegmentMarket): void; forget(id: string): void };
}

const SIGNER = "swarm (sample)";
const PERK_LIMIT = 6;
const HOLD_LEVELS = [1000, 10000, 100000];

const fresh = (): StudioState => ({
  live: false, ingestUrl: "rtmps://ingest.onair.local/live", bond: 0, exposure: 0, exposureCap: 0, slashed: 0,
  fees30d: { calls: 0, markets: 0, coin: 0 }, source: "sample", registered: false, ingest: { kind: "sample", proof: "sample" },
  bridgeStatus: { state: "no-key", via: "sample" }, withdrawable: 0, disputesOpen: 0, callsAired: 0,
});

/** The creator's own stream's audience while it is on air (one source: the stream's viewers, read by every screen). */
const ON_AIR_VIEWERS = 120;

const minBond = (mode: Mode) => (mode === "play" ? MIN_BOND_PLAY_PTS / 100 : 0.1);
const minBondMessage = (mode: Mode) => (mode === "play" ? `Bond must be at least ${MIN_BOND_PLAY_PTS.toLocaleString("en-US")} pts` : "Bond must be at least 0.1 SOL");

function removeWhere<T>(list: T[], pred: (v: T) => boolean) {
  for (let i = list.length - 1; i >= 0; i--) if (pred(list[i])) list.splice(i, 1);
}

/**
 * A Show Coin's perk list after one perk is saved: the saved perk's name (2 to 24 characters), description (up to 80)
 * and holder level (above 0); the list as a whole: at most 6 perks, holder levels rising.
 */
export function perkProblem(list: PerkTier[], saved: PerkTier): string | undefined {
  const n = saved.name.trim().length;
  if (n < 2 || n > 24) return "Perk names are 2 to 24 characters";
  if (saved.desc.length > 80) return "Perk descriptions are at most 80 characters";
  if (!(saved.hold > 0)) return "Holder levels need more than 0 tokens";
  if (list.length > PERK_LIMIT) return `A Show Coin has at most ${PERK_LIMIT} perks`;
  for (let i = 1; i < list.length; i++) {
    if (list[i].hold <= list[i - 1].hold) return "Holder levels must rise: each needs more tokens than the one before";
  }
  return undefined;
}

export function createMockCreator(deps: MockCreatorDeps) {
  const emitter = new Emitter<void>();
  let state: StudioState = fresh();
  let profile: CreatorProfile | undefined;
  let creatorId: string | undefined;
  let streamId: string | undefined;
  let coinSym: string | undefined;
  let addedMarkets: string[] = [];
  let addedPerps: string[] = [];
  /** Exposure taken on air and not yet released: calls release on resolution, segment markets when the stream ends. */
  let held: { id: string; kind: "call" | "market"; exp: number }[] = [];
  let seq = 0;
  const nextId = (p: string) => `${p}-${++seq}`;

  const set = (p: Partial<StudioState>) => {
    const merged = { ...state, ...p };
    state = { ...merged, withdrawable: merged.exposure > 0 ? 0 : merged.bond };
    const me = creators.find((c) => c.id === creatorId);
    if (me) { me.bond = state.bond; me.exposure = state.exposure; me.exposureCap = state.exposureCap; }
    emitter.emit();
  };
  const myStream = () => streams.find((s) => s.id === streamId);
  const myCoin = () => (coinSym ? coins.find((c) => c.sym === coinSym) : undefined);
  const creatorStream = (): Stream => {
    const s = myStream();
    if (!profile || !s) throw new Error("Create your creator profile first");
    return s;
  };
  /** Every coin's ticker or name, compared without case: a new coin may not copy one of these. */
  const taken = (v: string) => coins.some((c) => [c.sym, c.name].some((x) => x.toLowerCase() === v.toLowerCase()));

  async function save(input: ProfileInput, demo: boolean): Promise<CreatorProfile> {
    if (profile) throw new Error("This creator already has a profile");
    const check = validateProfile(input);
    if (!check.ok) throw new Error(Object.values(check.errors)[0] ?? "Check the profile fields");
    if (creators.some((c) => c.handle === input.handle)) throw new Error(`@${input.handle} is taken`);
    const p: CreatorProfile = {
      name: input.name.trim(), handle: input.handle, kind: input.kind, hue: hueFor(input.handle), createdAt: Date.now(),
      ...(input.avatar ? { avatar: input.avatar } : {}), ...(demo ? { demo: true } : {}),
    };
    const cid = `me-${input.handle}`;
    const sid = streamIdFor(input.handle);
    const creator: Creator = { ...profileToCreator(p, 0, 0, 0), id: cid };
    const stream: Stream = { ...profileToStream(p), id: sid, creatorId: cid };
    creators.push(creator);
    engine.addStream(stream);
    profile = p; creatorId = cid; streamId = sid;
    set({ profile: p, streamId: sid, registered: true });
    return p;
  }

  function own(): OwnCreator | undefined {
    if (!profile || !creatorId || !streamId) return undefined;
    const creator = creators.find((c) => c.id === creatorId);
    const stream = streams.find((s) => s.id === streamId);
    if (!creator || !stream) return undefined;
    return { creator, stream, coin: myCoin() };
  }

  async function goLive() {
    if (!(state.bond >= minBond(state.bondMode ?? "play"))) throw new Error("Post your fair-play bond first");
    const streamKey = `live_${sig(24)}`;
    // The stream's viewer count is written before the state emits, so the hero, the stream room and the bug all read the same number.
    const s = myStream();
    if (s) s.viewers = ON_AIR_VIEWERS;
    set({ live: true, streamKey, streamAddress: sig(44) });
    return { ingestUrl: state.ingestUrl, streamKey };
  }

  async function endLive() {
    // Segment markets stop counting against the bond when the stream ends; calls release on resolution.
    const ended = held.filter((h) => h.kind === "market").reduce((a, h) => a + h.exp, 0);
    held = held.filter((h) => h.kind === "call");
    const s = myStream();
    if (s) s.viewers = 0;
    set({ live: false, streamKey: undefined, streamAddress: undefined, exposure: Math.max(0, +(state.exposure - ended).toFixed(4)) });
  }

  async function connectGame({ game, key }: { game: string; key?: string }) {
    const k = key?.trim() || sig(44);
    set({ bridge: { game, key: k, at: Date.now() }, feedKey: k, bridgeStatus: { state: "key-on-chain", via: "sample", game } });
    return { key: k };
  }

  async function postBond({ amount, mode }: { amount: number; mode: Mode }) {
    const add = fromUnit(amount, mode);
    const bond = +(state.bond + add).toFixed(4);
    if (bond < minBond(mode)) throw new Error(minBondMessage(mode));
    ledger.debit(mode, amount);
    set({ bond, exposureCap: bondCap(bond), bondMode: mode });
    return { tx: sig() };
  }

  async function withdrawBond({ amount, mode }: { amount: number; mode: Mode }) {
    if (state.exposure > 0) throw new Error("Markets on your stream still count against this bond");
    const sol = fromUnit(amount, mode);
    if (!(sol > 0) || sol > state.bond) throw new Error("Withdraw is more than your bond");
    const bond = +(state.bond - sol).toFixed(4);
    ledger.credit(mode, amount);
    set({ bond, exposureCap: bondCap(bond) });
    return { tx: sig() };
  }

  async function* launchCoin({ sym, name, pitch }: { sym: string; name: string; pitch: string; mode: Mode }): AsyncGenerator<{ step: string; ok: boolean }, { tx: string }> {
    if (!profile || !creatorId) throw new Error("Create your creator profile first");
    if (!(state.bond > 0)) throw new Error("Post your fair-play bond first");
    if (!/^[A-Z0-9]{3,8}$/.test(sym)) throw new Error("Ticker: 3 to 8 capital letters or digits");
    const n = name.trim();
    if (n.length < 2 || n.length > 32) throw new Error("Name: 2 to 32 characters");
    const copies = taken(sym) || taken(n);
    const checks = [
      { id: "symbol_format", pass: true, detail: `$${sym} is 3 to 8 capital letters or digits` },
      { id: "not_copy_of_existing_coin", pass: !copies, detail: copies ? "Matches an existing coin's ticker or name" : "No existing coin has this ticker or name" },
      { id: "no_banned_words", pass: true, detail: "Name passes the word list" },
      { id: "creator_bond", pass: true, detail: "Creator bond is posted" },
    ];
    if (copies) {
      set({ screening: { status: "failed", checks, signer: SIGNER, sample: true } });
      throw new Error("Screening blocked this name: it copies an existing coin");
    }
    if (coinSym) throw new Error("This creator already launched a Show Coin");
    set({ screening: { status: "passed", checks, signer: SIGNER, sample: true } });
    for (const step of copy.launchSteps) { await sleep(500); yield { step, ok: true }; }

    const coin: Coin = {
      sym, name: n, creatorId, pitch: pitch.trim(), hue: profile.hue, supply: 1, maxSupply: GRADUATION_M, holders: 1, change24h: 0,
      perks: tiers(sym, `Vote on what ${n} does next`).slice(0, 3).map((t, i) => ({ ...t, hold: HOLD_LEVELS[i] })),
      votes: [], topHolders: [{ name: profile.handle, amount: 1 }],
    };
    coins.push(coin);
    deps.curve.supply.set(sym, 1);
    deps.curve.max.set(sym, GRADUATION_M);
    coinSym = sym;
    const me = creators.find((c) => c.id === creatorId);
    if (me) me.coin = sym;
    const st = myStream();
    if (st) st.coin = sym;
    set({ coinLaunched: sym, coinSym: sym });
    return { tx: sig() };
  }

  /** Launch's market, call or show, on the creator's stream. Exposure grows by the exposure the settings step asked for. */
  async function launch(input: LaunchInput): Promise<LaunchResult> {
    const stream = creatorStream();
    if (!(state.bond > 0)) throw new Error("Post your bond first");
    const q = input.question.trim();
    if (!q) throw new Error("Write the question first");
    const room = Math.max(0, bondCap(state.bond) - state.exposure);
    if (input.exposure > room) {
      const shown = input.mode === "play" ? `${Math.round(room * 100).toLocaleString("en-US")} pts` : `${room.toFixed(2)} SOL`;
      throw new Error(`Your bond only covers ${shown} of exposure`);
    }
    if (input.template === "show" && !deps.pack()) throw new Error("Commit a Show pack first");
    const coin = myCoin();
    if ((input.template === "chal" || input.template === "vote") && !coin) throw new Error("Launch your Show Coin first");

    const tx = sig();
    const onAir = (r: LaunchResult, hold?: "call" | "market"): LaunchResult => {
      set({ exposure: +(state.exposure + input.exposure).toFixed(4) });
      if (hold) held.push({ id: r.id, kind: hold, exp: input.exposure });
      return r;
    };
    switch (input.template) {
      case "call": {
        engine.putOnAir(stream.id, q);
        set({ callsAired: (state.callsAired ?? 0) + 1 });
        return onAir({ kind: "call", id: engine.current(stream.id).id, tx, title: "Call is on air", body: q }, "call");
      }
      case "seg":
      case "ou":
      case "h2h": {
        const m: SegmentMarket = { id: nextId("mkt"), streamId: stream.id, question: q, yes: 50, volume: 0, closesIn: input.dur, kind: input.dur === "Stream" ? "Stream" : "Segment" };
        deps.book.add(m);
        segmentMarkets.push(m);
        addedMarkets.push(m.id);
        stream.markets += 1;
        return onAir({ kind: "market", id: m.id, tx, title: "Market is on air", body: q }, "market");
      }
      case "perp": {
        const p: Perp = { sym: nextId("ME-PERP").toUpperCase(), title: q, streamId: stream.id, mark: 50, change24h: 0, oi: 0, borrowPerHour: 0.0004, moment: false, series: [{ time: Math.floor(Date.now() / 1000), value: 50 }] };
        perps.push(p);
        addedPerps.push(p.sym);
        stream.markets += 1;
        return onAir({ kind: "perp", id: p.sym, tx, title: "Perp is on air", body: q });
      }
      case "show": {
        const pack = deps.pack();
        if (!pack) throw new Error("Commit a Show pack first");
        return onAir({ kind: "show", id: pack.id, tx, title: "Pack is on air", body: pack.title });
      }
      case "chal": {
        if (!coin) throw new Error("Launch your Show Coin first");
        coin.fund = { title: q, raised: 0, goal: 100, backers: 0 };
        return onAir({ kind: "fund", id: `${coin.sym}-fund`, tx, title: "Challenge is open", body: q });
      }
      case "vote": {
        if (!coin) throw new Error("Launch your Show Coin first");
        const v: Vote = { id: nextId("vote"), q, options: ["Yes", "No"], split: 50, endsIn: "1d", spawnsMarket: false };
        coin.votes = [v, ...coin.votes];
        return onAir({ kind: "vote", id: v.id, tx, title: "Vote is open", body: q });
      }
    }
  }

  /** Coin perks: add (index undefined) or replace one, then check the whole list. */
  async function savePerk({ sym, index, perk }: { sym: string; index?: number; perk: PerkTier; mode: Mode }): Promise<{ tx?: string }> {
    const coin = myCoin();
    if (!coin || coin.sym !== sym) throw new Error("Only your own Show Coin has editable perks");
    const list = [...coin.perks];
    if (index === undefined) {
      if (list.length >= PERK_LIMIT) throw new Error(`A Show Coin has at most ${PERK_LIMIT} perks`);
      list.push(perk);
    } else {
      if (!(index >= 0 && index < list.length)) throw new Error("No such perk");
      list[index] = perk;
    }
    // Perks are kept in holder-level order, so a new level can sit anywhere; the check then reads the sorted list.
    list.sort((a, b) => a.hold - b.hold);
    const problem = perkProblem(list, perk);
    if (problem) throw new Error(problem);
    coin.perks = list;
    emitter.emit();
    return {};
  }

  function reset() {
    if (streamId) engine.removeStream(streamId);
    if (creatorId) removeWhere(creators, (c) => c.id === creatorId);
    if (coinSym) {
      removeWhere(coins, (c) => c.sym === coinSym);
      deps.curve.supply.delete(coinSym);
      deps.curve.max.delete(coinSym);
    }
    for (const id of addedMarkets) deps.book.forget(id);
    removeWhere(segmentMarkets, (m) => addedMarkets.includes(m.id));
    removeWhere(perps, (p) => addedPerps.includes(p.sym));
    profile = undefined; creatorId = undefined; streamId = undefined; coinSym = undefined;
    addedMarkets = []; addedPerps = []; held = [];
    state = fresh();
    emitter.emit();
  }

  /** A trade on one of the creator's own markets pays the pm-AMM creator fee on its volume (sol is the SOL-equivalent amount). */
  function creditMarketFee(marketId: string, sol: number) {
    if (!addedMarkets.includes(marketId)) return;
    set({ fees30d: { ...state.fees30d, markets: state.fees30d.markets + sol * PM_AMM_CREATOR_FEE } });
  }

  /** Show Coin trading income on the sample build: a flat sample rate on each trade's SOL, shown without a percentage. */
  function creditCoinFee(sym: string, sol: number) {
    if (!coinSym || sym !== coinSym) return;
    set({ fees30d: { ...state.fees30d, coin: state.fees30d.coin + sol * 0.01 } });
  }

  // A call on the creator's stream resolves: its exposure is released (oldest held call first), voided or not.
  resolveHooks.on((c) => {
    if (streamId && c.streamId === streamId) {
      const i = held.findIndex((h) => h.kind === "call");
      if (i >= 0) {
        const [h] = held.splice(i, 1);
        set({ exposure: Math.max(0, +(state.exposure - h.exp).toFixed(4)) });
      }
    }
    // Fees: the creator's share of each call's losing pool, paid when the call resolves on the creator's stream.
    if (!streamId || c.streamId !== streamId || c.voided || !c.outcome) return;
    const losing = c.outcome === "YES" ? c.noPool : c.yesPool;
    set({ fees30d: { ...state.fees30d, calls: state.fees30d.calls + losing * CREATOR_CALL_FEE } });
  });

  const studio: StudioService & { startDemo(): Promise<CreatorProfile>; resetDemo(): void } = {
    state: () => state,
    subscribe: (cb) => emitter.on(cb),
    profile: () => profile,
    saveProfile: (input) => save(input, false),
    own,
    startDemo: async () => {
      const p = profile;
      if (p?.demo) return p;
      return save({ name: "Demo Kitchen", handle: "demo_kitchen", kind: "IRL" }, true);
    },
    resetDemo: reset,
    goLive,
    endLive,
    connectGame,
    postBond,
    withdrawBond,
    launchCoin,
  };

  return { studio, shows: { launch }, perks: { savePerk }, reset, creditMarketFee, creditCoinFee };
}
