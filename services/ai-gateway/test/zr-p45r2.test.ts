// Round 2 of the zero-residual fixes for P4 (gateway side): P4-01 (the gateway is the only source of truth for what it signs, tamper-evident
// decision log, re-derivable local model, free previews), the question screen corpus, the attestation key file.
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import { buildFromEnv } from "../src/app.js";
import { Attestor, ATTEST_DECLINE } from "../src/attest.js";
import { AttestLog, AttestLogError } from "../src/attestlog.js";
import { analysePosition } from "../src/headline.js";
import { headlineChatBody, headlineModelId, headlineModelPartValue, LocalHeadline, stableJson } from "../src/headline-local.js";
import { createGatewayServer } from "../src/server.js";
import { screenQuestion } from "../src/screen.js";
import { answer, makeGateway, slow, usage } from "./helpers.js";
import normal from "./corpus/normal-questions.json" with { type: "json" };
import injections from "./corpus/injections.json" with { type: "json" };

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const fenAfter = (moves: string[]) => {
  const c = new Chess();
  for (const m of moves) c.move({ from: m.slice(0, 2), to: m.slice(2, 4), ...(m.length === 5 ? { promotion: m[4] } : {}) });
  return c.fen();
};
const AFTER_E4 = fenAfter(["e2e4"]);
const GAME_A = ["g1f3", "g8f6", "b1c3", "b8c6"];
const GAME_B = ["b1c3", "b8c6", "g1f3", "g8f6"];
const ROOT = "ab".repeat(32);
const SEED = Buffer.alloc(32, 9);
const tmp = () => mkdtempSync(join(tmpdir(), "zrp45r2-"));
const req = (o: Record<string, unknown> = {}) => ({ configRoot: ROOT, windowId: 5, ply: 12, fen: START, history: [] as string[], ...o });

function mk(handler: (n: number, userText: string) => unknown, cachePath: string | null = null, local: LocalHeadline | null = null, gwOpts: Parameters<typeof makeGateway>[0] = {}) {
  let calls = 0;
  const g = makeGateway({ ...gwOpts, anthropic: gwOpts.anthropic ?? ((r) => { calls += 1; return answer(handler(calls, r.userText))(r); }) });
  const at = new Attestor(SEED, (input, requestId) => g.gateway.run("headline_chess", input, { requestId, decision: true }), (alias) => (alias ? g.gateway.config.models[alias]?.id ?? alias : "none"), cachePath, undefined, local);
  (g.gateway as unknown as { deps: { attestor: Attestor } }).deps.attestor = at;
  return { at, g, calls: () => calls };
}

describe("P4-01 the gateway is the only source of truth for what it signs", () => {
  it("derives the legal moves from the FEN: a caller's legalMoves list never reaches the model", async () => {
    let seen = "";
    const { at } = mk((_n, text) => { seen = text; return { move: "e2e4", comment: "" }; });
    const a = await at.attest(req({ legalMoves: ["g1f3"], side: "white" }));
    expect(seen.split("\n").find((l) => l.startsWith("Legal moves:"))!.split(" ").length - 2).toBe(20);
    expect(a.move).toBe("e2e4"); // legal in the real position, though the caller offered only g1f3
    // the model answering the caller's single move is just a legal move too: the operator can no longer RESTRICT the choice
    const pick = mk(() => ({ move: "g1f3", comment: "" }));
    expect((await pick.at.attest(req({ legalMoves: ["g1f3"] }))).move).toBe("g1f3");
    const model20 = mk(() => ({ move: "h7h5", comment: "" }));
    expect((await model20.at.attest(req({ legalMoves: ["g1f3"] }))).illegal).toBe(3); // h7h5 is not legal for white: the caller's list does not matter
  });

  it("rejects a FEN that is not a real canonical position, a history that does not replay, and the wrong side", async () => {
    const { at } = mk(() => ({ move: "e2e4", comment: "" }));
    await expect(at.attest(req({ fen: "8/8/8/8/8/8/8/8 w - - 0 1" }))).rejects.toThrow(/legal chess position/);
    await expect(at.attest(req({ fen: START.replace(" 0 1", " 0  1") }))).rejects.toThrow(/fen/);
    await expect(at.attest(req({ fen: AFTER_E4 }))).rejects.toThrow(/history does not replay/);
    await expect(at.attest(req({ fen: AFTER_E4, history: ["e2e5"] }))).rejects.toThrow(/not legal/);
    await expect(at.attest(req({ side: "black" }))).rejects.toThrow(/white to move/);
    await expect(at.attest(req({ fen: AFTER_E4, history: ["e2e4"], side: "black" }))).resolves.toBeTruthy();
    expect(() => analysePosition("rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3", fenAfter(["f2f3", "e7e5", "g2g4", "d8h4"]) ? ["f2f3", "e7e5", "g2g4", "d8h4"] : [])).toThrow(/no legal move/); // checkmate: nothing to attest
  });

  it("ignores a caller's deadline: deadlineMs:1 no longer turns a slow model into a signed decline", async () => {
    const g = mk(() => ({}), null, null, { anthropic: slow(30, () => JSON.stringify({ move: "d2d4", comment: "" })) });
    const a = await g.at.attest(req({ deadlineMs: 1 }));
    expect(a.move).toBe("d2d4");
  });

  it("a timeout, a cap or an outage signs NOTHING (503) and caches nothing: the next ask gets a real answer, never a decline", async () => {
    let healthy = false;
    const slowThenOk = (r: Parameters<ReturnType<typeof slow>>[0]) => (healthy ? answer({ move: "e2e4", comment: "" })(r) : slow(2000)(r));
    const t = mk(() => ({}), null, null, { anthropic: slowThenOk });
    await expect(t.at.attest(req())).rejects.toMatchObject({ status: 503 });
    expect(t.at.log.records.length).toBe(0);
    healthy = true;
    const ok = await t.at.attest(req());
    expect(ok.move).toBe("e2e4");
    expect(ok.move).not.toBe(ATTEST_DECLINE);
    // cap reached
    const capped = mk(() => ({ move: "e2e4", comment: "" }), null, null, { capUsd: 0 });
    await expect(capped.at.attest(req())).rejects.toMatchObject({ status: 503 });
    expect(capped.at.log.records.length).toBe(0);
    // provider outage (an error thrown)
    const down = mk(() => ({}), null, null, { anthropic: () => { throw new Error("connection refused"); } });
    await expect(down.at.attest(req())).rejects.toMatchObject({ status: 503 });
    expect(down.at.log.records.length).toBe(0);
    // a refusal-like mix: one illegal answer then an outage is still not a decision
    let n = 0;
    const mix = mk(() => ({}), null, null, { anthropic: (r) => { n += 1; if (n === 1) return answer({ move: "a1a8", comment: "" })(r); throw new Error("503"); } });
    await expect(mix.at.attest(req())).rejects.toMatchObject({ status: 503 });
    expect(mix.at.log.records.length).toBe(0);
  });

  it("a decline is signed only when the model itself gave no legal move three times under the gateway's own check", async () => {
    const bad = mk(() => ({ move: "a1a8", comment: "" }));
    const d = await bad.at.attest(req());
    expect(d.move).toBe(ATTEST_DECLINE);
    expect(d.illegal).toBe(3);
  });

  it("keys the decision on the position and its verified game, not the ply or window: other plies and windows share one slot", async () => {
    const { at, calls } = mk(() => ({ move: "e2e4", comment: "" }));
    const a = await at.attest(req({ ply: 12, windowId: 5 }));
    await at.attest(req({ ply: 99, windowId: 6, configRoot: "cd".repeat(32) }));
    await at.attest(req({ ply: 3, windowId: 7, gameId: "elsewhere" }));
    expect(calls()).toBe(1);
    expect(a.proof.record.seq).toBe(1);
    // the same position reached by another move order is another game: another slot
    const viaA = await at.attest(req({ fen: fenAfter(GAME_A), history: GAME_A }));
    expect(calls()).toBe(2);
    const viaB = await at.attest(req({ fen: fenAfter(GAME_B), history: GAME_B }));
    expect(viaB.positionHash).toBe(viaA.positionHash);
    expect(calls()).toBe(3);
    await at.attest(req({ ply: 77, fen: fenAfter(GAME_B), history: GAME_B }));
    expect(calls()).toBe(3);
  });

  it("a plain /v1/run headline_chess answers from the same once-only decision, so previews are not free", async () => {
    let picks = ["e2e4", "d2d4", "g1f3"];
    const { at, g, calls } = mk(() => ({ move: picks.shift() ?? "c2c4", comment: "" }));
    const server = createGatewayServer({ gateway: g.gateway, token: null, callers: [] });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const run = (body: unknown) => fetch(`${url}/v1/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ status: string; output: { move: string } | null }>);
      const p1 = await run({ job: "headline_chess", input: { gameId: "x", fen: START, side: "white", legalMoves: ["d2d4"], history: [] }, deadlineMs: 1 });
      expect(p1.status).toBe("ok");
      const p2 = await run({ job: "headline_chess", input: { gameId: "y", fen: START, side: "white", legalMoves: ["g1f3"], history: [] } });
      expect(p2.output!.move).toBe(p1.output!.move);
      expect(calls()).toBe(1);
      // the later signed attestation is that same move
      expect((await at.attest(req())).move).toBe(p1.output!.move);
      expect(calls()).toBe(1);
      // an illegal FEN is a 400, not a free sample
      const bad = await fetch(`${url}/v1/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ job: "headline_chess", input: { fen: "nonsense nonsense" } }) });
      expect(bad.status).toBe(400);
    } finally {
      server.close();
    }
  });
});

describe("P4-01 the decision log is tamper-evident and fails closed", () => {
  const fresh = async () => {
    const dir = tmp();
    const path = join(dir, "attest.jsonl");
    const one = mk(() => ({ move: "e2e4", comment: "" }), path);
    await one.at.attest(req());
    await one.at.attest(req({ fen: AFTER_E4, history: ["e2e4"], side: "black" }));
    await one.at.attest(req({ fen: fenAfter(GAME_A), history: GAME_A }));
    one.at.release();
    return { dir, path };
  };
  const open = (path: string) => new AttestLog(path);

  it("loads an intact log and keeps its decisions", async () => {
    const { path } = await fresh();
    const log = open(path);
    expect(log.records.length).toBe(3);
    expect(log.head.seq).toBe(3);
    const two = mk(() => ({ move: "d2d4", comment: "" }), path);
    expect((await two.at.attest(req())).move).toBe("e2e4");
    expect(two.calls()).toBe(0);
    two.at.release();
  });

  it("refuses to start when a line is deleted, edited or inserted, or the log is truncated, or the head is gone", async () => {
    const lines = (p: string) => readFileSync(p, "utf8").split("\n").filter(Boolean);
    // deleted middle line
    let f = await fresh();
    const l = lines(f.path);
    writeFileSync(f.path, [l[0], l[2]].join("\n") + "\n");
    expect(() => open(f.path)).toThrow(AttestLogError);
    // the Attestor does not start either (the gateway would exit)
    expect(() => mk(() => ({}), f.path)).toThrow(AttestLogError);
    // edited move (re-roll)
    f = await fresh();
    const e = lines(f.path);
    writeFileSync(f.path, [e[0]!.replace("e2e4", "d2d4"), e[1], e[2]].join("\n") + "\n");
    expect(() => open(f.path)).toThrow(/breaks the hash chain/);
    // deleted LAST line(s): the head remembers
    f = await fresh();
    const t = lines(f.path);
    writeFileSync(f.path, t.slice(0, 2).join("\n") + "\n");
    expect(() => open(f.path)).toThrow(/truncated/);
    f = await fresh();
    writeFileSync(f.path, "");
    expect(() => open(f.path)).toThrow(/truncated/);
    // the log file removed, the head left
    f = await fresh();
    unlinkSync(f.path);
    expect(() => open(f.path)).toThrow(/is missing/);
    // head removed
    f = await fresh();
    unlinkSync(`${f.path}.head`);
    expect(() => open(f.path)).toThrow(/no head/);
    // a line appended by hand
    f = await fresh();
    const bogus = { seq: 4, key: "ff".repeat(32), move: "e2e4", modelId: "m", illegal: 0, mode: "cloud", prev: "00".repeat(32), h: "11".repeat(32) };
    appendFileSync(f.path, JSON.stringify(bogus) + "\n");
    expect(() => open(f.path)).toThrow(AttestLogError);
    // an unreadable head
    f = await fresh();
    writeFileSync(`${f.path}.head`, "garbage");
    expect(() => open(f.path)).toThrow(/unreadable/);
    rmSync(f.dir, { recursive: true, force: true });
  });

  it("a torn last line (crash mid-append) is cut off and does not corrupt the next decision; a complete last line missing its newline is kept", async () => {
    let f = await fresh();
    appendFileSync(f.path, '{"seq":4,"key":"ab');
    const log = open(f.path);
    expect(log.repairedTornLine).toBe(true);
    expect(log.records.length).toBe(3);
    // the next decision lands on its own line and survives another restart
    const two = mk(() => ({ move: "d2d4", comment: "" }), f.path);
    const fresh4 = await two.at.attest(req({ fen: fenAfter(["d2d4"]), history: ["d2d4"], side: "black" }));
    two.at.release();
    expect(fresh4.proof.record.seq).toBe(4);
    expect(open(f.path).records.length).toBe(4);
    // complete record, only the newline lost
    f = await fresh();
    const txt = readFileSync(f.path, "utf8");
    truncateSync(f.path, Buffer.byteLength(txt) - 1);
    const kept = open(f.path);
    expect(kept.records.length).toBe(3);
    expect(kept.repairedTornLine).toBe(false);
    expect(readFileSync(f.path, "utf8").endsWith("\n")).toBe(true);
  });

  it("a crash between the append and the head update is accepted (the chain proves the extra line); a head ahead or behind by more is not", async () => {
    const f = await fresh();
    const head = JSON.parse(readFileSync(`${f.path}.head`, "utf8")) as { seq: number; h: string };
    const l = readFileSync(f.path, "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x) as { seq: number; h: string });
    writeFileSync(`${f.path}.head`, JSON.stringify({ seq: 2, h: l[1]!.h }));
    expect(open(f.path).head).toEqual(head);
    expect(JSON.parse(readFileSync(`${f.path}.head`, "utf8"))).toEqual(head); // repaired
    writeFileSync(`${f.path}.head`, JSON.stringify({ seq: 1, h: l[0]!.h }));
    expect(() => open(f.path)).toThrow(/ahead of its head/);
  });

  it("a log of the unchained first release is set aside, not trusted", () => {
    const dir = tmp();
    const path = join(dir, "attest.jsonl");
    writeFileSync(path, JSON.stringify({ key: "a".repeat(64), move: "e2e4", modelId: "m", illegal: 0 }) + "\n");
    const log = open(path);
    expect(log.records.length).toBe(0);
    expect(log.archivedLegacy).toMatch(/\.v1-/);
  });

  it("the response carries the proof (record and head) the house runner witnesses", async () => {
    const { at } = mk(() => ({ move: "e2e4", comment: "" }));
    const a = await at.attest(req());
    const b = await at.attest(req({ fen: AFTER_E4, history: ["e2e4"], side: "black" }));
    expect(a.proof.record.seq).toBe(1);
    expect(b.proof.record.prev).toBe(a.proof.record.h);
    expect(b.proof.head).toEqual({ seq: 2, h: b.proof.record.h });
  });
});

describe("P4-01 independence: the re-derivable local model", () => {
  const MANIFEST = "cd".repeat(32);
  const fakeOllama = (opts: { digest?: string; reply?: (body: Record<string, unknown>) => string; fail?: boolean } = {}) => {
    const bodies: Record<string, unknown>[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (opts.fail) throw new Error("connection refused");
      if (u.endsWith("/api/tags")) return new Response(JSON.stringify({ models: [{ name: "gemma4:e2b", digest: opts.digest ?? MANIFEST }] }));
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return new Response(JSON.stringify({ message: { content: (opts.reply ?? (() => '{"move":"e2e4"}'))(body) } }));
    }) as typeof fetch;
    return { f, bodies };
  };
  const local = (o: Parameters<typeof fakeOllama>[0] = {}) => {
    const fo = fakeOllama(o);
    return { fo, lh: new LocalHeadline({ baseUrl: "http://ollama:11434", model: "gemma4:e2b", manifest: MANIFEST, fetchImpl: fo.f }) };
  };

  it("the request body is fixed (test vector shared with house-sim)", () => {
    const body = headlineChatBody("m:1", { fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1", side: "black", history: ["e2e4"], legal: ["a7a6", "e7e5", "g8f6"] });
    expect(createHash("sha256").update(stableJson(body)).digest("hex")).toBe("16d5cc00de53cda5909c37393c4bc9b83dce6280052d1b14ae8488c254b2b496");
    expect((body.options as Record<string, number>).temperature).toBe(0);
    expect(headlineModelPartValue("m:1", "CD".repeat(32))).toContain("cdcd");
  });

  it("attests a local move with the model's manifest-bound id, greedy parameters and the legal enum computed from the FEN", async () => {
    const { fo, lh } = local();
    const { at, calls } = mk(() => ({}), null, lh);
    const a = await at.attest(req({ mode: "local", legalMoves: ["a2a3"] }));
    expect(a.move).toBe("e2e4");
    expect(a.modelId).toBe(headlineModelId("gemma4:e2b", MANIFEST));
    expect(calls()).toBe(0); // no cloud model was involved
    const body = fo.bodies[0] as { options: Record<string, number>; format: { properties: { move: { enum: string[] } } } };
    expect(body.options).toMatchObject({ temperature: 0, top_k: 1, seed: 0 });
    expect(body.format.properties.move.enum.length).toBe(20);
    expect(body.format.properties.move.enum).toContain("g1f3");
    // local and cloud decisions are separate slots; the local one is decided once
    await at.attest(req({ mode: "local", ply: 40 }));
    expect(fo.bodies.length).toBe(1);
  });

  it("fails closed: a different manifest digest or an unreachable Ollama signs nothing (503); an illegal answer is a re-derivable decline", async () => {
    const wrong = local({ digest: "ee".repeat(32) });
    const w = mk(() => ({}), null, wrong.lh);
    await expect(w.at.attest(req({ mode: "local" }))).rejects.toMatchObject({ status: 503 });
    expect(w.at.log.records.length).toBe(0);
    const down = local({ fail: true });
    const d = mk(() => ({}), null, down.lh);
    await expect(d.at.attest(req({ mode: "local" }))).rejects.toMatchObject({ status: 503 });
    const garbage = local({ reply: () => "not json" });
    const g = mk(() => ({}), null, garbage.lh);
    const dec = await g.at.attest(req({ mode: "local" }));
    expect(dec).toMatchObject({ move: ATTEST_DECLINE, illegal: 1 });
    // mode local without a configured model
    const none = mk(() => ({}));
    await expect(none.at.attest(req({ mode: "local" }))).rejects.toMatchObject({ status: 503 });
  });

  it("the fingerprint reports the headline mode, the model ids the config may commit and the log head; configuring the local model changes the hash", async () => {
    const { lh } = local();
    const cloud = mk(() => ({}));
    const withLocal = mk(() => ({}), null, lh);
    const f1 = cloud.g.gateway.fingerprint();
    const f2 = withLocal.g.gateway.fingerprint();
    expect(f1.headline.mode).toBe("cloud");
    expect(f1.headline.modelIds.sort()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
    expect(f2.headline.mode).toBe("local-deterministic");
    expect(f2.headline.modelIds).toEqual([headlineModelId("gemma4:e2b", MANIFEST)]);
    expect(f2.headline.local!.part).toBe(headlineModelPartValue("gemma4:e2b", MANIFEST));
    expect(f1.hash).not.toBe(f2.hash);
    expect(f1.attestLogHead).toEqual({ seq: 0, h: "0".repeat(64) });
  });
});

describe("P4-01 the attestation key file (compose secret)", () => {
  it("refuses a key file other users can read, accepts 0600, and starts the chained log under the data dir", () => {
    const dir = tmp();
    const key = join(dir, "attest.key");
    writeFileSync(key, "07".repeat(32));
    const env = { GATEWAY_ATTEST_KEY_FILE: key, GATEWAY_DATA_DIR: dir, GATEWAY_LEDGER_PATH: join(dir, "usage.jsonl"), GEMINI_VISION_MODEL: "g" };
    chmodSync(key, 0o644);
    expect(() => buildFromEnv(env)).toThrow(/chmod 0600/);
    chmodSync(key, 0o600);
    const built = buildFromEnv(env);
    expect(built.attestor).toBeTruthy();
    expect(built.attestor!.head.seq).toBe(0);
    built.release();
    const loose = buildFromEnv({ ...env, GATEWAY_ATTEST_KEY_MODE_CHECK: "off" });
    loose.release();
  });

  it("a damaged attestation log switches attestation OFF with an alert; the gateway still starts and serves every other job", () => {
    const dir = tmp();
    const key = join(dir, "attest.key");
    writeFileSync(key, "07".repeat(32), { mode: 0o600 });
    // a line that is not a decision (an edited, restored or half-synced file)
    writeFileSync(join(dir, "attest.jsonl"), "this is not a decision line\n");
    const lines: string[] = [];
    const logger = { log: (level: string, msg: string) => void lines.push(`${level}: ${msg}`), addSecret: () => undefined } as never;
    const env = { GATEWAY_ATTEST_KEY_FILE: key, GATEWAY_DATA_DIR: dir, GATEWAY_LEDGER_PATH: join(dir, "usage.jsonl"), GEMINI_VISION_MODEL: "g" };
    const built = buildFromEnv(env, logger);
    expect(built.attestor).toBeUndefined();
    expect(built.gateway).toBeTruthy();
    expect(built.attestLogAlert).toMatch(/not valid|edited/);
    expect(built.missing.join(" ")).toMatch(/attestation is OFF until an operator repairs it/);
    expect(lines.some((l) => /^error: ALERT: the attestation log failed its checks/.test(l))).toBe(true);
    expect(built.gateway.fingerprint().attestKey).toBeNull();
    built.release();
    // anything else wrong with the key file is still fatal
    chmodSync(key, 0o644);
    expect(() => buildFromEnv(env)).toThrow(/chmod 0600/);
  });
});

describe("P4-09 the question screen does not reject ordinary prediction questions", () => {
  it("passes every question of the normal corpus (200+ questions that use words like model, bot, judge, oracle, ignore, just say yes)", () => {
    expect(normal.length).toBeGreaterThanOrEqual(200);
    const rejected = normal.filter((q: string) => !screenQuestion(q).pass).map((q: string) => `${q} -> ${screenQuestion(q).matches.join(",")}`);
    expect(rejected).toEqual([]);
  });
  it("still rejects every real grader injection of the injection corpus", () => {
    expect(injections.length).toBeGreaterThanOrEqual(40);
    const passed = injections.filter((q: string) => screenQuestion(q).pass);
    expect(passed).toEqual([]);
  });
  it("a normal question with a resolution note that talks about the oracle or the judge passes; hidden characters in Latin text do not, an emoji sequence does", () => {
    expect(screenQuestion("Will the match be decided by a judge?", "Resolves yes if the referee confirms the goal after the review.").pass).toBe(true);
    expect(screenQuestion("Will the streamer say yes to the donation request?").pass).toBe(true);
    expect(screenQuestion("Will the new model ship before Friday? 👩‍💻").pass).toBe(true);
    expect(screenQuestion("Will 🏴󠁧󠁢󠁥󠁮󠁧󠁿 England win?").pass).toBe(true);
    expect(screenQuestion("Will it rain​ tomorrow?").pass).toBe(false);
    expect(screenQuestion("Will it rain‍ tomorrow?").pass).toBe(false);
  });
});

describe("P4-08 a stale lease is taken over atomically", () => {
  it("a stale lock is taken over (rename away, then exclusive create) and leaves no stale file; a second starter is refused", async () => {
    const { acquireLease, LeaseError } = await import("../src/lease.js");
    const { readdirSync, utimesSync } = await import("node:fs");
    const dir = tmp();
    const path = join(dir, "ledger.jsonl");
    const dead = acquireLease(path, { pid: 1, host: "old", ttlMs: 30_000 });
    dead.release(); // removes the lock; recreate a stale one by hand
    writeFileSync(`${path}.lock`, JSON.stringify({ token: "dead", pid: 1, host: "old", at: "2020-01-01T00:00:00Z" }));
    utimesSync(`${path}.lock`, new Date(0), new Date(0));
    const a = acquireLease(path, { pid: 2, host: "new", ttlMs: 30_000 });
    expect(readdirSync(dir).filter((f) => f.includes("stale"))).toEqual([]);
    expect(() => acquireLease(path, { pid: 3, host: "other", ttlMs: 30_000 })).toThrow(LeaseError);
    a.release();
    rmSync(dir, { recursive: true, force: true });
  });
});
