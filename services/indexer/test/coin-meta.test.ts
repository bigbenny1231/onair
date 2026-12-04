/**
 * GET /v1/coin-meta/<mint>.json and .svg: the uri a Studio coin is registered with. Runs the real API over a small in-memory stand-in for the
 * database (the indexed Coin accounts and offchain_meta kind "coin").
 */
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "../src/api.ts";
import { coinHue, coinMetaJson, coinSvg } from "../src/coin-meta.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";

const MINT = "7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd";
const MINT_BARE = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"; // a coin with no creator meta yet
const UNKNOWN = "So11111111111111111111111111111111111111112";
const rows: AccountRow[] = [
  { address: "CoinA111111111111111111111111111111111111111", program: "onair_coins", name: "Coin", lamports: 1, slot: 1, data: { base_mint: MINT, creator: "x", mode: 0, symbol: "KETTLE" } },
  { address: "CoinB111111111111111111111111111111111111111", program: "onair_coins", name: "Coin", lamports: 1, slot: 1, data: { base_mint: MINT_BARE, creator: "y", mode: 0, symbol: "BARE" } },
];
const store = new Map<string, Json>([[`coin:${MINT}`, { sym: "KETTLE", name: "Kettle Club", pitch: "Tea, live, every night.", hue: "200" }]]);
let queries = 0;
const db = {
  async accountsByName(name: string, where = "", params: unknown[] = []) {
    queries++;
    const m = /data->>'(\w+)' = \$2/.exec(where);
    return rows.filter((r) => r.name === name && (!m || String(r.data[m[1]!]) === String(params[0])));
  },
  async meta(kind: string, ids?: string[]) {
    return new Map([...store].filter(([k]) => k.startsWith(`${kind}:`) && (!ids || ids.includes(k.slice(kind.length + 1)))).map(([k, v]) => [k.slice(kind.length + 1), v]));
  },
} as unknown as Db;

let base = "", baseNoCfg = "";
const closers: (() => void)[] = [];
async function start(o: Parameters<typeof createApi>[0]): Promise<string> {
  const { server } = createApi(o);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
beforeAll(async () => {
  base = await start({ db, coinMetaBase: "https://box.example/api/v1/coin-meta/" });
  baseNoCfg = await start({ db });
});
afterAll(() => closers.forEach((c) => c()));

describe("GET /v1/coin-meta/:mint.json", () => {
  it("answers Metaplex-style JSON from the creator-published meta, with the SVG as its image", async () => {
    const r = await fetch(`${base}/v1/coin-meta/${MINT}.json`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(r.headers.get("cache-control")).toMatch(/public/);
    const j = await r.json();
    expect(j).toMatchObject({ name: "Kettle Club", symbol: "KETTLE", description: "Tea, live, every night.", image: `https://box.example/api/v1/coin-meta/${MINT}.svg` });
    expect(j.properties.files[0]).toEqual({ uri: `https://box.example/api/v1/coin-meta/${MINT}.svg`, type: "image/svg+xml" });
  });

  it("a coin with no creator meta yet: the on-chain symbol as name and symbol, an empty description", async () => {
    const j = await (await fetch(`${base}/v1/coin-meta/${MINT_BARE}.json`)).json();
    expect(j).toMatchObject({ name: "BARE", symbol: "BARE", description: "" });
  });

  it("404 for a mint that is not an indexed coin, a bad mint and another extension", async () => {
    expect((await fetch(`${base}/v1/coin-meta/${UNKNOWN}.json`)).status).toBe(404);
    expect((await fetch(`${base}/v1/coin-meta/not-a-mint.json`)).status).toBe(404);
    expect((await fetch(`${base}/v1/coin-meta/${MINT}.png`)).status).toBe(404);
    expect((await fetch(`${base}/v1/coin-meta/${MINT}`)).status).toBe(404);
  });

  it("without a configured base the image URL comes from the request (Caddy-forwarded: https with /api)", async () => {
    const direct = await (await fetch(`${baseNoCfg}/v1/coin-meta/${MINT}.json`)).json();
    expect(direct.image).toBe(`${baseNoCfg}/v1/coin-meta/${MINT}.svg`);
    // fetch() will not send another Host header: a plain http request does.
    const viaCaddy = await new Promise<{ image: string }>((resolve, reject) => {
      get(`${baseNoCfg}/v1/coin-meta/${MINT}.json`, { headers: { host: "box.example", "x-forwarded-proto": "https", "x-forwarded-for": "9.9.9.9" } }, (res) => {
        let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve(JSON.parse(b)));
      }).on("error", reject);
    });
    expect(viaCaddy.image).toBe(`https://box.example/api/v1/coin-meta/${MINT}.svg`);
  });

  it("repeated reads are served from a short cache", async () => {
    await fetch(`${base}/v1/coin-meta/${MINT}.json`);
    const before = queries;
    for (let i = 0; i < 5; i++) await fetch(`${base}/v1/coin-meta/${MINT}.json`);
    expect(queries).toBe(before);
  });
});

describe("GET /v1/coin-meta/:mint.svg", () => {
  it("renders the symbol on the coin's colour, as an SVG with no script and no external reference", async () => {
    const r = await fetch(`${base}/v1/coin-meta/${MINT}.svg`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/svg+xml");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const svg = await r.text();
    expect(svg.startsWith("<svg xmlns=\"http://www.w3.org/2000/svg\"")).toBe(true);
    expect(svg).toContain(">KETTLE</text>");
    expect(svg).toContain("hsl(200,"); // the creator's published hue
    expect(svg).not.toMatch(/<script|href=|url\(http/i);
  });

  it("is deterministic per mint, and a mint with no published hue gets its own derived colour", async () => {
    const a = await (await fetch(`${base}/v1/coin-meta/${MINT_BARE}.svg`)).text();
    const b = await (await fetch(`${base}/v1/coin-meta/${MINT_BARE}.svg`)).text();
    expect(a).toBe(b);
    expect(a).toContain(`hsl(${coinHue({ mint: MINT_BARE })},`);
    expect(coinHue({ mint: MINT_BARE })).not.toBe(coinHue({ mint: UNKNOWN }));
    expect((await fetch(`${base}/v1/coin-meta/${UNKNOWN}.svg`)).status).toBe(404);
  });
});

describe("coin-meta builders", () => {
  it("strip markup and control characters from stored text, and escape the symbol in the SVG", () => {
    const j = coinMetaJson({ mint: MINT, meta: { name: "A<b>\u0007c", pitch: "x>y" } , chainSymbol: "Q&A" }, "https://i/x.svg");
    expect(j.name).toBe("Abc");
    expect(j.description).toBe("xy");
    expect(coinSvg({ mint: MINT, chainSymbol: "<s>&" })).toContain(">s</text>");
  });
});
