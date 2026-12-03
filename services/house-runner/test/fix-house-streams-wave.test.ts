// House streams review wave: demand gate, keeper SOL, settle retry, pre-lock void lane, staggered start, parallel drand, pause backoff and persistence, pruning.
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { LocalTestBeacon, signerFromSeed, sha256, utf8ToBytes } from "@onair/house-sim";
import { HttpBeaconSource, LoggingChainAdapter, DiskStore } from "../src/infra.ts";
import { FeedServer } from "../src/feed-server.ts";
import { ViewerGate, parseViewersBody } from "../src/demand.ts";
import { SolanaHouseChain } from "../src/solana-chain.ts";
import { CALL_PHASE } from "../src/chain/onair-client.ts";
import { base58Encode } from "../src/chain/idl-codec.ts";
import { makeEnv, T0 } from "./helpers.ts";

type Verdict = { outcome?: string; reason?: string };

/* ---------------- demand gate ---------------- */

describe("demand gate: windows run only while someone watches", () => {
  it("pauses opening after the idle time without voiding anything, and resumes within one window of the next viewer", async () => {
    const env = await makeEnv({ channels: ["hilo"], cfg: { idlePauseMs: 70_000 } });
    await env.runUntil(T0 + 200_000, 500);
    const opens = () => env.of("phase", "hilo").filter((e) => e.phase === "open").length;
    expect(opens()).toBe(2); // the boot counts as a viewer signal for the idle time (a window cycle is about 58 s)
    expect(env.runner.hilo!.status()).toMatchObject({ paused: { reason: "waiting for viewers" } });
    expect(env.of("verdict", "hilo").filter((e) => (e as Verdict).outcome === "VOID")).toHaveLength(0);
    expect(env.chain.calls.filter((c) => c.kind === "voidCall")).toHaveLength(0);
    await env.runUntil(T0 + 400_000, 1000);
    expect(opens()).toBe(2);
    // a viewer arrives: the next window opens within seconds, and the status says it is warming up
    env.runner.viewers.touch(["hilo"], env.clock.now());
    await env.runUntil(env.clock.now() + 3_000, 250);
    expect(env.runner.hilo!.status()).toMatchObject({ warmingUp: true, paused: null });
    await env.runUntil(env.clock.now() + 10_000, 500);
    expect(opens()).toBe(3);
    await env.runUntil(env.clock.now() + 60_000, 500);
    expect(env.runner.hilo!.status()).toMatchObject({ warmingUp: false });
  }, 120_000);

  it("HOUSE_IDLE_PAUSE_MS=0 turns the gate off", async () => {
    const env = await makeEnv({ channels: ["hilo"], cfg: { idlePauseMs: 0 } });
    await env.runUntil(T0 + 400_000, 1000);
    expect(env.of("phase", "hilo").filter((e) => e.phase === "open").length).toBeGreaterThan(5);
    expect(new ViewerGate(0, T0).wants("hilo", T0 + 10 ** 9)).toBe(true);
  }, 120_000);

  it("reads the relay's heartbeat bodies", () => {
    expect(parseViewersBody({ channels: ["hilo", "nope"] })).toEqual(["hilo"]);
    expect(parseViewersBody({ channels: { botball: 3, hilo: 0 } })).toEqual(["botball"]);
    expect(parseViewersBody({ viewers: 2 })).toEqual(["botball", "engine-room", "hilo"]);
    expect(parseViewersBody({ viewers: 0 })).toBeNull();
    expect(parseViewersBody("x")).toBeNull();
  });

  it("the feed server takes only the relay's token-protected heartbeat (no public ping)", async () => {
    const seen: string[][] = [];
    const dir = mkdtempSync(join(tmpdir(), "viewers-"));
    const srv = new FeedServer({ store: new DiskStore(dir), hello: () => ({}), status: () => ({}), log: () => undefined, onViewers: (c) => seen.push(c) }, { viewersToken: "secret" });
    const port = await srv.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    const post = (headers: Record<string, string>, body: unknown) => fetch(`${base}/viewers`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    expect((await post({}, { channels: ["hilo"] })).status).toBe(401);
    expect((await post({ authorization: "Bearer wrong" }, { channels: ["hilo"] })).status).toBe(401);
    expect(seen).toEqual([]);
    expect((await post({ authorization: "Bearer secret" }, { channels: { botball: 2 } })).status).toBe(200);
    expect(seen).toEqual([["botball"]]);
    // there is no public ping: /watch does not exist
    expect((await fetch(`${base}/watch?channel=hilo`)).status).toBe(404);
    expect(seen).toEqual([["botball"]]);
    expect((await fetch(`${base}/status`)).status).toBe(200);
    await srv.close();
    // without a token only a direct internal caller is believed, never one that came through the proxy
    const open = new FeedServer({ store: new DiskStore(dir), hello: () => ({}), status: () => ({}), log: () => undefined, onViewers: (c) => seen.push(c) });
    const p2 = await open.listen(0, "127.0.0.1");
    expect((await fetch(`http://127.0.0.1:${p2}/viewers`, { method: "POST", body: JSON.stringify({ viewers: 1 }) })).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${p2}/viewers`, { method: "POST", headers: { "x-forwarded-for": "8.8.8.8" }, body: JSON.stringify({ viewers: 1 }) })).status).toBe(403);
    await open.close();
  });
});

/* ---------------- keeper SOL ---------------- */

describe("keeper out of SOL", () => {
  class BlockedChain extends LoggingChainAdapter {
    blocked: { reason: string; retryMs: number } | null = { reason: "house keeper out of SOL", retryMs: 5_000 };
    openBlock() {
      return this.blocked;
    }
  }

  it("pauses opening with the reason (no voids, no open_call) and resumes when topped up", async () => {
    const chain = new BlockedChain();
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain } });
    await env.runUntil(T0 + 90_000, 500);
    expect(chain.calls.filter((c) => c.kind === "openCall")).toHaveLength(0);
    expect(env.of("verdict", "hilo")).toHaveLength(0);
    expect(env.runner.hilo!.status()).toMatchObject({ paused: { reason: "house keeper out of SOL" } });
    chain.blocked = null;
    await env.runUntil(env.clock.now() + 20_000, 500);
    expect(chain.calls.filter((c) => c.kind === "openCall").length).toBeGreaterThan(0);
    expect(env.runner.hilo!.status()).toMatchObject({ paused: null });
  }, 60_000);

  async function mk() {
    const keeper = await generateKeyPairSigner();
    const authority = (await generateKeyPairSigner()).address;
    const stream = (await generateKeyPairSigner()).address;
    const feed = signerFromSeed(sha256(utf8ToBytes("keeper wave feed")));
    const logs: string[] = [];
    const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: stream } as never, log: (m) => logs.push(m), pollMs: 1 });
    let lamports = 10_000_000n;
    (chain.client as any).rpc = { getBalance: () => ({ send: async () => ({ value: lamports }) }) };
    return { chain, logs, setLamports: (n: bigint) => { lamports = n; }, keeper, feed, authority, stream };
  }

  it("reads the keeper balance, blocks below the minimum, shows it in health, unblocks after a top up", async () => {
    const t = await mk();
    expect(t.chain.openBlock("botball")).toBeNull(); // not read yet: nothing is assumed
    await t.chain.refreshKeeper();
    expect(t.chain.openBlock("botball")).toMatchObject({ reason: "house keeper out of SOL" });
    expect(t.chain.health()).toMatchObject({ keeperLamports: "10000000", keeperLow: true, estimatePerWindowLamports: "11000000", windowsLeft: 0 });
    t.setLamports(2_000_000_000n);
    await t.chain.refreshKeeper();
    expect(t.chain.openBlock("botball")).toBeNull();
    expect(t.chain.health()).toMatchObject({ keeperLow: false, windowsLeft: 181 });
    expect(t.logs.some((l) => /out of SOL/.test(l))).toBe(true);
    expect(t.logs.some((l) => /topped up/.test(l))).toBe(true);
    t.chain.close();
  });

  it("an open_call that fails for want of funds blocks the next open at once", async () => {
    const t = await mk();
    t.setLamports(2_000_000_000n);
    await t.chain.refreshKeeper();
    (t.chain as any).openCallStep = async () => { throw new Error("Transaction simulation failed: Attempt to debit an account but found no record of a prior credit."); };
    await t.chain.openCall({ channel: "botball", windowId: 1, questionId: 1, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32) });
    expect(t.chain.openBlock("botball")).toMatchObject({ reason: "house keeper out of SOL" });
    t.chain.close();
  });
});

/* ---------------- settle, void lane ---------------- */

function verdictMsg(): Uint8Array {
  const m = new Uint8Array(218);
  m.set(new TextEncoder().encode("ONAIR/HOUSE/VERDICT/v1"), 0);
  new DataView(m.buffer).setBigUint64(23, 1n, true);
  new DataView(m.buffer).setBigUint64(31, 7n, true);
  m[215] = 1;
  return m;
}

async function mkChain(call: { phase: number; lockAtSec?: number; revealDeadlineSec?: number }) {
  const keeper = await generateKeyPairSigner();
  const authority = (await generateKeyPairSigner()).address;
  const stream = (await generateKeyPairSigner()).address;
  const callAddr = (await generateKeyPairSigner()).address;
  const feed = signerFromSeed(sha256(utf8ToBytes("settle wave feed")));
  const feedAddr = base58Encode(feed.publicKey);
  const logs: string[] = [];
  const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: stream } as never, log: (m) => logs.push(m), pollMs: 1, settleMarginMs: 1_000 });
  const creator = await chain.client.pdas.core.creator(authority);
  const c: any = chain.client;
  const st = { sends: [] as { ixs: unknown[]; opts: any }[], failFirst: 0, nowSec: 1_000 };
  c.fetchRaw = async () => null;
  c.existsOwned = async () => false;
  c.now = async () => st.nowSec;
  c.account = async (_p: string, _a: string, name?: string) => {
    if (name === "Creator") return { feed_key: feedAddr, is_house: true };
    if (name === "Call") return { phase: call.phase, stream, drand_round: 7n, lock_at: BigInt(call.lockAtSec ?? 0), reveal_deadline: BigInt(call.revealDeadlineSec ?? 0) };
    if (name === "Stream") return { creator, mode: 0, is_house: true };
    if (name === "Commitment") return { revealed: true, hash: new Uint8Array(32) };
    return null;
  };
  c.send = async (ixs: unknown[], opts: any) => {
    st.sends.push({ ixs, opts });
    if (st.failFirst > 0) { st.failFirst -= 1; throw new Error("rpc 503"); }
    return { signature: "sig", slot: 1 };
  };
  (chain as any).checkBond = async () => [];
  (chain as any).calls = { botball: { "1": callAddr } };
  (chain as any).ixs = new Proxy((chain as any).ixs, {
    get: (t, k) => (k === "settleFeed" ? async () => [{ kind: "settleFeed" }] : k === "settleCall" || k === "voidForward" || k === "lockCall" || k === "revealWindow" ? async () => ({ kind: String(k) }) : t[k]),
  });
  return { chain, st, logs, callAddr };
}

describe("settle sends", () => {
  const args = () => ({ channel: "botball" as const, windowId: 1, outcome: "YES" as const, drandRound: 7, verdictMsg: verdictMsg(), verdictSig: new Uint8Array(64), checkpointRoot: "00", bundleUrl: "x" });

  it("re-broadcasts, retries on a fresh blockhash, pays a priority fee, and tries the whole step again after a failure", async () => {
    const t = await mkChain({ phase: CALL_PHASE.LOCKED, revealDeadlineSec: Math.floor(Date.now() / 1000) + 120 });
    t.st.failFirst = 2; // the combined send and its fallback both fail once: the step is retried and lands
    await t.chain.settle(args());
    expect(t.st.sends.length).toBeGreaterThanOrEqual(3);
    for (const s of t.st.sends) expect(s.opts).toMatchObject({ freshRetry: true, rebroadcastMs: 2_000, priorityFee: 100_000 });
    expect(t.logs.some((l) => /settle botball #1 attempt 1 failed/.test(l))).toBe(true);
    expect(t.logs.some((l) => /verdict \+ settle/.test(l))).toBe(true);
  }, 20_000);

  it("stops retrying before the reveal deadline and rejects, so the runner keeps its marker", async () => {
    const t = await mkChain({ phase: CALL_PHASE.LOCKED, revealDeadlineSec: Math.floor(Date.now() / 1000) + 1 });
    t.st.failFirst = 1000;
    await expect(t.chain.settle(args())).rejects.toThrow();
    expect(t.st.sends.length).toBeLessThanOrEqual(2);
  });
});

describe("settle lane", () => {
  it("a slow settle does not delay the next window's lock", async () => {
    const t = await mkChain({ phase: CALL_PHASE.LOCKED, revealDeadlineSec: Math.floor(Date.now() / 1000) + 120 });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    (t.chain as any).settleOnce = async () => { await gate; };
    const settle = t.chain.settle({ channel: "botball", windowId: 1, outcome: "YES", drandRound: 7, verdictMsg: verdictMsg(), verdictSig: new Uint8Array(64), checkpointRoot: "00", bundleUrl: "x" });
    expect((t.chain as any).queues.has("botball:settle")).toBe(true);
    await t.chain.lockCall({ channel: "botball", windowId: 1, drandRound: 7, lockAtMs: 0 });
    const done = await Promise.race([(t.chain as any).queues.get("botball").then(() => true), new Promise((r) => setTimeout(() => r(false), 500))]);
    expect(done).toBe(true); // the lock step ran to its end while the settle is still held
    release();
    await settle;
  });
});

describe("pre-lock void", () => {
  it("runs on its own lane and makes no retry once lock_at is within a second", async () => {
    const lockAtSec = Math.floor(Date.now() / 1000) + 1;
    const t = await mkChain({ phase: CALL_PHASE.OPEN, lockAtSec });
    t.st.nowSec = lockAtSec - 5; // the chain clock lags: the first try is still allowed
    t.st.failFirst = 1000;
    const p = t.chain.voidCall({ channel: "botball", windowId: 1, reason: "test" });
    expect((t.chain as any).queues.has("botball:void")).toBe(true);
    expect((t.chain as any).queues.has("botball")).toBe(false);
    await p;
    await t.chain.drain();
    expect(t.st.sends).toHaveLength(1);
  });

  it("retries while lock_at is far away", async () => {
    const t = await mkChain({ phase: CALL_PHASE.OPEN, lockAtSec: Math.floor(Date.now() / 1000) + 60 });
    t.st.nowSec = 1;
    t.st.failFirst = 2;
    await t.chain.voidCall({ channel: "botball", windowId: 1, reason: "test" });
    await t.chain.drain();
    expect(t.st.sends).toHaveLength(3);
  });
});

describe("channel: settle marker and open anchor", () => {
  it("keeps the settle marker until the settle lands; a restart sends it again", async () => {
    class FailingSettle extends LoggingChainAdapter {
      settle(): Promise<void> {
        return Promise.reject(new Error("rpc down"));
      }
    }
    const a = await makeEnv({ channels: ["hilo"], overrides: { chain: new FailingSettle() } });
    await a.runUntil(T0 + 70_000, 250);
    const pending = a.runner.store.list("settle-pending/hilo").filter((f) => a.runner.store.readJson(`settle-pending/hilo/${f}`));
    expect(pending.length).toBeGreaterThan(0);
    expect((a.runner.hilo!.status() as { faults: { kind: string }[] }).faults.some((f) => f.kind === "settle_failed")).toBe(true);
    const id = Number(pending[0]!.replace(".json", ""));
    const b = await makeEnv({ channels: ["hilo"], dataDir: a.dataDir, clockAt: T0 + 70_000 });
    const sent = b.chain.calls.filter((c) => c.kind === "settle");
    expect(sent.map((c) => c.args.windowId)).toContain(id);
    await b.runUntil(T0 + 75_000, 250);
    expect(b.runner.store.list("settle-pending/hilo").filter((f) => b.runner.store.readJson(`settle-pending/hilo/${f}`))).toHaveLength(0);
  }, 60_000);

  it("a landed settle clears its marker", async () => {
    const env = await makeEnv({ channels: ["hilo"] });
    await env.runUntil(T0 + 70_000, 250);
    expect(env.chain.calls.filter((c) => c.kind === "settle").length).toBeGreaterThan(0);
    expect(env.runner.store.list("settle-pending/hilo")).toHaveLength(0);
  }, 60_000);

  it("gives up on the open anchor early enough for the void to land before lock", async () => {
    class SlowAnchor extends LoggingChainAdapter {
      openCall(a: { openAtMs: number }): Promise<{ lockAtMs: number }> {
        return Promise.resolve({ lockAtMs: a.openAtMs + 8_000 });
      }
      commitOpenAnchor(): Promise<void> {
        return new Promise(() => undefined);
      }
    }
    const chain = new SlowAnchor();
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain } });
    await env.runUntil(T0 + 7_000, 50);
    const v = env.of("verdict", "hilo")[0] as unknown as Verdict & { at: number };
    expect(v?.outcome).toBe("VOID");
    expect(v.reason).toMatch(/open anchor was not committed in time/);
    expect(v.at).toBeLessThanOrEqual(T0 + 5_700); // lock at +8000 minus the 2.5 s margin, not the 6 s timeout
    expect(chain.calls.some((c) => c.kind === "voidCall")).toBe(true);
  }, 30_000);
});

/* ---------------- refusals, persistence, stagger ---------------- */

describe("pauses", () => {
  it("any named chain refusal pauses with a growing backoff and says why", async () => {
    class Refusing extends LoggingChainAdapter {
      openCall(): Promise<void> {
        return Promise.reject(new Error("Transaction simulation failed. Error Code: StreamClosed. Error Number: 6001."));
      }
    }
    const env = await makeEnv({ channels: ["hilo"], overrides: { chain: new Refusing() } });
    await env.runUntil(T0 + 100_000, 500);
    const voids = env.of("verdict", "hilo");
    expect(voids.length).toBeLessThanOrEqual(3); // it used to void a window every 5 s
    expect(voids.length).toBeGreaterThan(0);
    expect(env.runner.hilo!.status()).toMatchObject({ paused: { reason: "chain refused open_call: StreamClosed" } });
  }, 60_000);

  it("a pause survives a restart, and the void record is read before the first open", async () => {
    const lastVoidAt = T0 / 1000 + 10;
    class AtLimit extends LoggingChainAdapter {
      voidRecord() {
        return Promise.resolve({ voidBits: 0b111, lastVoidAt });
      }
    }
    const a = await makeEnv({ channels: ["hilo"], overrides: { chain: new AtLimit() } });
    await a.runUntil(T0 + 20_000, 500);
    expect(a.of("phase", "hilo")).toHaveLength(0);
    // a restart with a chain adapter that cannot read the record: the saved pause still holds
    const b = await makeEnv({ channels: ["hilo"], dataDir: a.dataDir, clockAt: T0 + 30_000 });
    await b.runUntil(T0 + 100_000, 500);
    expect(b.of("phase", "hilo")).toHaveLength(0);
    expect(b.of("verdict", "hilo")).toHaveLength(0);
    expect(b.runner.hilo!.status()).toMatchObject({ paused: { reason: "chain void limit", until: lastVoidAt * 1000 + 3_600_000 } });
  }, 60_000);
});

describe("staggered start", () => {
  it("opens the channels 0 / 19 / 38 s apart without changing the committed clock parts", async () => {
    const st = await makeEnv({ channels: ["botball", "hilo"], cfg: { staggerMs: 19_000 } });
    const flat = await makeEnv({ channels: ["botball", "hilo"], cfg: { staggerMs: 0 } });
    await st.runUntil(T0 + 25_000, 100);
    await flat.runUntil(T0 + 5_000, 100);
    const first = (e: typeof st, ch: string) => (e.of("phase", ch).find((x) => x.phase === "open") as { openAtMs: number } | undefined)?.openAtMs;
    expect(first(st, "botball")).toBe(T0);
    expect(first(st, "hilo")).toBe(T0 + 19_000);
    expect(first(flat, "hilo")).toBe(T0);
    expect(st.runner.parts.filter((p) => p.key.startsWith("clock"))).toEqual(flat.runner.parts.filter((p) => p.key.startsWith("clock")));
    expect(Buffer.from(st.runner.configRoot).toString("hex")).toBe(Buffer.from(flat.runner.configRoot).toString("hex"));
  }, 60_000);
});

/* ---------------- drand ---------------- */

describe("drand relays in parallel", () => {
  const beacon = new LocalTestBeacon("parallel-drand");
  const round = 1234;
  const sig = beacon.sign(round);
  const body = { ok: true, status: 200, json: async () => ({ round, signature: sig }) };

  it("takes the first verified answer without waiting for a slow relay, aborts the rest, and asks the last good relay first", async () => {
    const asked: string[] = [];
    const aborted: string[] = [];
    const fetchImpl = (url: string, init?: { signal?: AbortSignal }) => {
      const base = url.split("/").slice(0, 3).join("/");
      asked.push(base);
      if (base === "https://slow") {
        return new Promise<never>((_r, rej) => init?.signal?.addEventListener("abort", () => { aborted.push(base); rej(new Error("aborted")); }));
      }
      return Promise.resolve(body);
    };
    const src = new HttpBeaconSource({ urls: ["https://slow", "https://fast"], chain: beacon.chain, fetchImpl: fetchImpl as never });
    const t0 = Date.now();
    expect(await src.get(round)).toBe(sig);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(asked).toEqual(["https://slow", "https://fast"]); // both asked at once
    expect(src.lastGood).toBe("https://fast");
    expect(aborted).toEqual(["https://slow"]);
    asked.length = 0;
    await src.get(round + 0).catch(() => undefined); // cached
    const src2 = new HttpBeaconSource({ urls: ["https://slow", "https://fast"], chain: beacon.chain, fetchImpl: fetchImpl as never });
    src2.lastGood = "https://fast";
    await src2.get(round);
    expect(asked[0]).toBe("https://fast");
  });

  it("times out each relay after about a second and names every failure", async () => {
    const fetchImpl = (_u: string, init?: { signal?: AbortSignal }) => new Promise<never>((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
    const src = new HttpBeaconSource({ urls: ["https://a", "https://b", "https://c"], chain: beacon.chain, fetchImpl: fetchImpl as never, timeoutMs: 100 });
    const t0 = Date.now();
    await expect(src.get(round)).rejects.toThrow(/unavailable.*https:\/\/a.*https:\/\/b.*https:\/\/c/);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("rejects a relay that answers with a signature that does not verify, and takes another", async () => {
    const bad = { ok: true, status: 200, json: async () => ({ round, signature: beacon.sign(round + 1) }) };
    const fetchImpl = (url: string) => Promise.resolve(url.startsWith("https://bad") ? bad : body);
    const src = new HttpBeaconSource({ urls: ["https://bad", "https://good"], chain: beacon.chain, fetchImpl: fetchImpl as never });
    expect(await src.get(round)).toBe(sig);
  });
});

/* ---------------- pruning ---------------- */

describe("bundle retention", () => {
  it("deletes bundles older than the retention, keeps the newest of each channel and everything else", () => {
    const dir = mkdtempSync(join(tmpdir(), "prune-"));
    const store = new DiskStore(dir);
    const now = Date.now();
    mkdirSync(join(dir, "bundles", "hilo"), { recursive: true });
    for (let i = 1; i <= 6; i++) {
      const f = join(dir, "bundles", "hilo", `${i}.json`);
      writeFileSync(f, "{}");
      const t = (now - (i <= 4 ? 100 * 3_600_000 : 1_000)) / 1000;
      utimesSync(f, t, t);
    }
    store.writeJson("voids/hilo/1.json", { reason: "x" });
    const removed = store.pruneBundles(72 * 3_600_000, now, 3);
    expect(removed).toBe(3); // 4 are old, the newest 3 (by time) stay whatever their age: 2 recent + 1 old
    expect(existsSync(join(dir, "bundles", "hilo", "5.json"))).toBe(true);
    expect(existsSync(join(dir, "bundles", "hilo", "6.json"))).toBe(true);
    expect(store.readJson("voids/hilo/1.json")).toEqual({ reason: "x" });
    expect(store.pruneBundles(72 * 3_600_000, now, 0)).toBe(1 + 0);
  });
});
