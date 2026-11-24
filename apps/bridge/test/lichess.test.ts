import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { LichessMapper, LichessSource } from "../src/sources/lichess.ts";
import type { FeedEvent, RawRecord } from "../src/sources/source.ts";
import { fixtureLines } from "./helpers.ts";

const GAME = fixtureLines("lichess-game.ndjson");
const ACCOUNT: RawRecord = { atMs: 0, ch: "account", data: JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow" }) };

/** Feed the fixture through a mapper, one line per second. */
function run(delayPlies: number): { evs: FeedEvent[]; m: LichessMapper; marks: number[] } {
  const m = new LichessMapper({ delayPlies });
  const evs: FeedEvent[] = [...m.map(ACCOUNT)];
  const marks: number[] = [];
  GAME.forEach((line, i) => {
    evs.push(...m.map({ atMs: 1000 * (i + 1), ch: "game:bgFx7Kq2", data: line }));
    marks.push(m.watermark());
  });
  return { evs, m, marks };
}

describe("Lichess mapper", () => {
  it("maps moves, captures, checks, queen trade and the flag into feed events", () => {
    const { evs } = run(3);
    const kinds = evs.map((e) => e.kind);
    expect(kinds[0]).toBe("game_start");
    expect(evs[0]!.payload).toMatchObject({ gameId: "bgFx7Kq2", color: "white", white: "PixelMarrow", black: "Rookbreaker", queens: 2 });
    const moves = evs.filter((e) => e.kind === "move");
    expect(moves).toHaveLength(20);
    expect(moves.map((e) => e.payload.san).slice(0, 9)).toEqual(["e4", "d5", "exd5", "Qxd5", "Nc3", "Qe5+", "Qe2", "Qxe2+", "Bxe2"]);
    expect(moves[2]!.payload).toMatchObject({ capture: "p", by: "streamer", color: "white" });
    expect(moves[3]!.payload).toMatchObject({ capture: "p", by: "opponent" });
    expect(moves[5]!.payload).toMatchObject({ check: true, by: "opponent", queens: 2 });
    expect(moves[7]!.payload).toMatchObject({ capture: "q", check: true, queens: 1 });
    expect(moves[8]!.payload).toMatchObject({ capture: "q", queens: 0, by: "streamer" });
    expect(moves[12]!.payload.castle).toBe("king");
    expect(moves[19]!.payload.castle).toBe("queen");
    expect(evs.filter((e) => e.kind === "check")).toHaveLength(2);
    expect(evs.filter((e) => e.kind === "capture").map((e) => e.payload.piece)).toEqual(["p", "p", "q", "q"]);
    const end = evs.at(-1)!;
    expect(end.kind).toBe("game_end");
    expect(end.payload).toMatchObject({ status: "outoftime", winner: "black", color: "white", result: "loss", ply: 20 });
  });

  it("dates each move by the line that arrived 3 plies earlier and holds the watermark back", () => {
    const { evs, marks } = run(3);
    const moves = evs.filter((e) => e.kind === "move");
    // file line j (0-based) arrives at (j+1)*1000; ply k is file line k+1, so it arrives at (k+2)*1000
    expect(moves[0]!.tMs).toBeUndefined(); // the first 3 plies after joining are not dated
    expect(moves[2]!.tMs).toBeUndefined();
    expect(moves[3]!.tMs).toBe(3000); // ply 4 was played when ply 1's line arrived
    expect(moves[10]!.tMs).toBe(10_000);
    // watermark after ply n's line = arrival of the line for ply n+1-3
    expect(marks[11]).toBe(10_000); // after ply 10: ply 11 was played when ply 8's line arrived (10 s)
    expect(marks.at(-1)).toBe(23_000); // final description: every move is in
    expect(marks.every((m, i) => i === 0 || m >= marks[i - 1]!)).toBe(true);
  });

  it("with no delay, event time is arrival time and the watermark is the last record", () => {
    const { evs, marks } = run(0);
    const moves = evs.filter((e) => e.kind === "move");
    expect(moves[0]!.tMs).toBe(3000);
    expect(marks[5]).toBe(6000);
  });

  it("resyncs on a line it cannot follow and on a mid-game reconnect", () => {
    const m = new LichessMapper({ delayPlies: 3 });
    m.map(ACCOUNT);
    m.map({ atMs: 1, ch: "game:bgFx7Kq2", data: GAME[0]! });
    m.map({ atMs: 2, ch: "game:bgFx7Kq2", data: GAME[2]! }); // e4
    const skip = m.map({ atMs: 3, ch: "game:bgFx7Kq2", data: GAME[5]! }); // jumps 2 plies ahead
    expect(skip.map((e) => e.kind)).toEqual(["resync"]);
    expect(skip[0]!.payload).toMatchObject({ fromPly: 1, toPly: 4 });
    const next = m.map({ atMs: 4, ch: "game:bgFx7Kq2", data: GAME[6]! });
    expect(next[0]!.payload).toMatchObject({ san: "Nc3", ply: 5 });
    const desc = JSON.parse(GAME[0]!) as Record<string, unknown>;
    const re = m.map({ atMs: 5, ch: "game:bgFx7Kq2", data: JSON.stringify({ ...desc, fen: JSON.parse(GAME[10]!).fen, turns: 8 }) });
    expect(re.map((e) => e.kind)).toEqual(["resync"]);
  });

  it("ends a game from the event stream's gameFinish and reports void results", () => {
    const m = new LichessMapper();
    m.map(ACCOUNT);
    m.map({ atMs: 1, ch: "game:bgFx7Kq2", data: GAME[0]! });
    const ev = m.map({ atMs: 2, ch: "event", data: JSON.stringify({ type: "gameFinish", game: { gameId: "bgFx7Kq2", color: "white", status: { id: 25, name: "aborted" } } }) });
    expect(ev[0]!.payload).toMatchObject({ result: "void", status: "aborted" });
    // the stream's final description does not report it twice
    expect(m.map({ atMs: 3, ch: "game:bgFx7Kq2", data: GAME.at(-1)! }).filter((e) => e.kind === "game_end")).toHaveLength(0);
  });
});

/* ---------------- source against a local HTTP server ---------------- */

let server: Server | null = null;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

function serve(opts: { eventStatus?: number; seenAuth: string[] }): Promise<string> {
  server = createServer((req, res) => {
    opts.seenAuth.push(`${req.url} ${req.headers.authorization ?? "-"}`);
    if (req.url === "/api/account") {
      if (req.headers.authorization !== "Bearer lip_testtoken123456") return void res.writeHead(401).end();
      return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: "pixelmarrow", username: "PixelMarrow", email: "never@recorded" }));
    }
    if (req.url === "/api/stream/event") {
      if (opts.eventStatus) return void res.writeHead(opts.eventStatus).end();
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(JSON.stringify({ type: "challenge", challenge: { id: "x" } }) + "\n");
      res.write("\n");
      res.write(JSON.stringify({ type: "gameStart", game: { gameId: "bgFx7Kq2", color: "white" } }) + "\n");
      return; // stays open like the real stream
    }
    if (req.url?.startsWith("/api/account/playing")) {
      return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ nowPlaying: [{ gameId: "bgFx7Kq2", color: "white", speed: "bullet" }] }));
    }
    if (req.url === "/api/stream/game/bgFx7Kq2") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      let i = 0;
      const t = setInterval(() => {
        // split lines across chunks to exercise the NDJSON reader
        const line = GAME[i++]! + "\n";
        res.write(line.slice(0, 10));
        res.write(line.slice(10));
        if (i === GAME.length) {
          clearInterval(t);
          res.end();
        }
      }, 5);
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((r) => server!.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(server!.address() as { port: number }).port}`)));
}

async function collect(src: LichessSource, until: (raws: RawRecord[]) => boolean): Promise<RawRecord[]> {
  const raws: RawRecord[] = [];
  let t = 0;
  await src.start({ raw: (r) => raws.push(r), log: () => undefined, now: () => ++t });
  const end = Date.now() + 5000;
  while (!until(raws) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  await src.stop();
  return raws;
}

describe("Lichess source", () => {
  it("reads the account, the event stream and the game stream; only game events are recorded", async () => {
    const seen: string[] = [];
    const base = await serve({ seenAuth: seen });
    const src = new LichessSource({ token: "lip_testtoken123456", baseUrl: base, reconnectMs: 50 });
    const raws = await collect(src, (r) => r.some((x) => x.ch === "game:bgFx7Kq2" && x.data.includes("outoftime")));
    expect(raws[0]).toMatchObject({ ch: "account" });
    expect(raws[0]!.data).not.toContain("email");
    expect(raws.some((r) => r.data.includes("challenge"))).toBe(false);
    expect(raws.filter((r) => r.ch === "game:bgFx7Kq2")).toHaveLength(GAME.length);
    // the token goes to the authenticated endpoints only, never to the public game stream
    expect(seen.find((s) => s.startsWith("/api/stream/game/"))).toMatch(/ -$/);
    expect(raws.map((r) => r.data).join("")).not.toContain("lip_");
    // the recorded raw lines map to the same game
    const m = new LichessMapper();
    const evs = raws.flatMap((r) => m.map(r));
    expect(evs.filter((e) => e.kind === "move")).toHaveLength(20);
    expect(evs.find((e) => e.kind === "game_end")!.payload.result).toBe("loss");
  });

  it("falls back to polling /api/account/playing when the token lacks challenge:read", async () => {
    const seen: string[] = [];
    const base = await serve({ eventStatus: 403, seenAuth: seen });
    const src = new LichessSource({ token: "lip_testtoken123456", baseUrl: base, pollMs: 20, reconnectMs: 50 });
    const raws = await collect(src, (r) => r.some((x) => x.data.includes("outoftime")));
    expect(raws.some((r) => r.ch === "playing")).toBe(true);
    expect(raws.filter((r) => r.ch === "game:bgFx7Kq2").length).toBe(GAME.length);
    expect(seen.some((s) => s.startsWith("/api/account/playing"))).toBe(true);
  });

  it("refuses a bad token with a clear message", async () => {
    const base = await serve({ seenAuth: [] });
    const src = new LichessSource({ token: "lip_wrongwrongwrong", baseUrl: base });
    await expect(src.start({ raw: () => undefined, log: () => undefined, now: () => 0 })).rejects.toThrow(/refused the token/);
  });
});
