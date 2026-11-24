import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { Cs2Mapper, Cs2Source, gsiConfigFile } from "../src/sources/cs2.ts";
import { RocketLeagueMapper, RocketLeagueSource } from "../src/sources/rocket-league.ts";
import type { FeedEvent, RawRecord } from "../src/sources/source.ts";
import { fixtureLines, waitFor } from "./helpers.ts";

const RL = fixtureLines("rocket-league.jsonl").map((l) => JSON.parse(l) as { dt: number; msg: unknown });
const CS = fixtureLines("cs2-gsi.jsonl").map((l) => JSON.parse(l) as { dt: number; body: Record<string, unknown> });

function rlRaws(): RawRecord[] {
  let t = 1000;
  return RL.map((x) => ({ atMs: (t += x.dt), ch: "ws", data: JSON.stringify(x.msg) }));
}

describe("Rocket League mapper", () => {
  it("maps match start, saves, goals (Data as a JSON string too), demos and the result; ignores replays", () => {
    const m = new RocketLeagueMapper({ playerName: "Boostline" });
    const evs = rlRaws().flatMap((r) => m.map(r));
    expect(evs.map((e) => e.kind)).toEqual(["match_start", "round_start", "shot", "save", "goal", "demo", "match_end"]);
    const by = (k: string) => evs.find((e) => e.kind === k)!.payload;
    expect(by("save")).toMatchObject({ team: 0, teamName: "blue", side: "streamer", player: "Boostline", byStreamer: true, epic: false });
    expect(by("goal")).toMatchObject({ team: 0, scorer: "Boostline", assister: "Mate", byStreamer: true, side: "streamer", speed: 91.4 });
    expect(by("demo")).toMatchObject({ team: 1, side: "opponent", player: "Kestrel", victim: "Mate" });
    expect(by("match_end")).toMatchObject({ winnerTeam: 0, side: "streamer", score: [1, 0], abandoned: false });
  });

  it("reports gaps inside a match and an abandoned match", () => {
    const m = new RocketLeagueMapper({ maxGapMs: 3000 });
    const raws = rlRaws().slice(0, 7);
    const evs: FeedEvent[] = raws.flatMap((r) => m.map(r));
    const last = raws.at(-1)!.atMs;
    const gap = m.map({ atMs: last + 5000, ch: "ws", data: JSON.stringify(RL[6]!.msg) });
    expect(gap[0]).toMatchObject({ kind: "status", payload: { state: "gap", fromMs: last, toMs: last + 5000 } });
    const left = m.map({ atMs: last + 5100, ch: "ws", data: JSON.stringify({ Event: "MatchDestroyed", Data: { MatchGuid: "A1B2C3D4E5F6" } }) });
    expect(left[0]).toMatchObject({ kind: "match_end", payload: { abandoned: true } });
    expect(evs.some((e) => e.kind === "match_start")).toBe(true);
  });

  it("notices a match already under way when the Bridge joins late", () => {
    const m = new RocketLeagueMapper({ playerName: "Boostline" });
    const evs = m.map({ atMs: 1, ch: "ws", data: JSON.stringify(RL[5]!.msg) });
    expect(evs[0]).toMatchObject({ kind: "match_start", payload: { joined: true } });
  });
});

describe("Rocket League source (fake Stats API WebSocket replaying fixtures)", () => {
  it("connects, records every message, reports up/down and reconnects", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => wss.once("listening", r));
    const port = (wss.address() as { port: number }).port;
    let conns = 0;
    wss.on("connection", async (ws) => {
      conns++;
      if (conns === 1) {
        for (const x of RL) {
          await new Promise((r) => setTimeout(r, Math.min(x.dt, 5)));
          ws.send(typeof x.msg === "string" ? x.msg : JSON.stringify(x.msg));
        }
        ws.close(); // game closed
      }
    });
    const raws: RawRecord[] = [];
    let t = 0;
    const src = new RocketLeagueSource({ url: `ws://127.0.0.1:${port}`, reconnectMs: 30 });
    await src.start({ raw: (r) => raws.push(r), log: () => undefined, now: () => ++t });
    await waitFor(() => conns >= 2 && raws.filter((r) => r.ch === "status").length >= 3, 5000, "reconnect");
    await src.stop();
    await new Promise<void>((r) => wss.close(() => r()));
    expect(raws.filter((r) => r.ch === "ws")).toHaveLength(RL.length);
    expect(raws.filter((r) => r.ch === "status").map((r) => JSON.parse(r.data).state).slice(0, 3)).toEqual(["up", "down", "up"]);
    const m = new RocketLeagueMapper({ playerName: "Boostline" });
    const evs = raws.flatMap((r) => m.map(r));
    expect(evs.filter((e) => e.kind === "goal")).toHaveLength(1);
  });
});

describe("CS2 game state integration (off by default)", () => {
  it("refuses to start unless switched on, and needs a real auth token", () => {
    expect(() => new Cs2Source({ enabled: false, authToken: "TESTTOKEN0123456789abcdef" })).toThrow(/switched off/);
    expect(() => new Cs2Source({ enabled: true, authToken: "short" })).toThrow(/16 characters/);
  });

  it("maps rounds, the streamer's kills (not a spectated player's), bomb events and the match end", () => {
    const m = new Cs2Mapper();
    let t = 0;
    const evs = CS.flatMap((x) => {
      const { auth: _a, ...body } = x.body;
      return m.map({ atMs: (t += x.dt), ch: "gsi", data: JSON.stringify(body) });
    });
    expect(evs.map((e) => e.kind)).toEqual(["match_start", "round_start", "kill", "bomb_planted", "bomb_defused", "kill", "round_end", "match_end"]);
    expect(evs.filter((e) => e.kind === "kill").map((e) => e.payload.count)).toEqual([1, 1]);
    expect(evs.find((e) => e.kind === "round_end")!.payload).toMatchObject({ winTeam: "CT", side: "streamer" });
    expect(evs.at(-1)!.payload).toMatchObject({ winTeam: "CT", side: "streamer", ct: 13, t: 1 });
  });

  it("the receiver checks the token, never records it, and turns posts into raw records", async () => {
    const src = new Cs2Source({ enabled: true, authToken: "TESTTOKEN0123456789abcdef", port: 0 });
    const raws: RawRecord[] = [];
    let t = 0;
    await src.start({ raw: (r) => raws.push(r), log: () => undefined, now: () => ++t });
    const url = `http://127.0.0.1:${src.port}/`;
    const bad = await fetch(url, { method: "POST", body: JSON.stringify({ ...CS[0]!.body, auth: { token: "nope" } }) });
    expect(bad.status).toBe(401);
    for (const x of CS) expect((await fetch(url, { method: "POST", body: JSON.stringify(x.body) })).status).toBe(200);
    await src.stop();
    expect(raws.filter((r) => r.ch === "gsi")).toHaveLength(CS.length);
    expect(raws.map((r) => r.data).join("")).not.toContain("TESTTOKEN");
    expect(src.status().info).toMatchObject({ posts: CS.length, rejected: 1 });
    expect(gsiConfigFile(3000, "abc")).toContain('"uri" "http://127.0.0.1:3000/"');
  });
});
