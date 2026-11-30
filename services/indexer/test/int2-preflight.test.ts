// Final integration: scripts/chain/devnet-preflight.mjs checks the DAMM v2 migration config accounts (and the programs) against a cluster, before any write.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { base58Decode } from "../src/chain/onair-client.ts";

const root = new URL("../../../", import.meta.url);
const SCRIPT = new URL("scripts/chain/devnet-preflight.mjs", root).pathname;
const DAMM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const DBC = JSON.parse(readFileSync(new URL("scripts/chain/dbc-config.json", root), "utf8")).dbc_program as string;
const poolAuth = JSON.parse(readFileSync(new URL("idls/dbc.json", root), "utf8")).instructions.flatMap((i: any) => i.accounts).find((a: any) => a.name === "pool_authority" && a.address).address as string;
const lib = readFileSync(new URL("programs/onair_coins/src/lib.rs", root), "utf8");
const table = [...(/DAMM_V2_MIGRATION_CONFIGS: \[Pubkey; 7\] = \[([\s\S]*?)\];/.exec(lib)![1]!).matchAll(/pubkey!\("([A-Za-z0-9]+)"\)/g)].map((m) => m[1]!);
const MIN = 4_295_048_016n, MAX = 79_226_673_521_066_979_257_578_248_091n;

/** The hand-built Config account bytes of tests/litesvm/tests/fin_damm.rs, with a few knobs to break. collect_fee_mode defaults to 1 (OnlyB), as Meteora's
 *  FixedBps100 config on devnet has it: the Onair DBC configs collect in the quote token (DBC QuoteToken 0 -> DAMM v2 OnlyB 1). */
function config(o: { creator?: string; cliff?: bigint; activation?: number; collectMode?: number; vault?: boolean; len?: number; disc?: string } = {}): { data: [string, string]; owner: string; executable: boolean; lamports: number } {
  const d = Buffer.alloc(o.len ?? 328);
  Buffer.from(o.disc ?? "9b0caae01efacc82", "hex").copy(d, 0);
  const b = d.subarray(8);
  if (o.vault) b[0] = 1;
  if (b.length >= 240) {
    Buffer.from(base58Decode(o.creator ?? poolAuth)).copy(b, 32);
    b.writeBigUInt64LE(o.cliff ?? 10_000_000n, 64);
    b[192] = o.activation ?? 1;
    b[193] = o.collectMode ?? 1;
    b.writeBigUInt64LE(MIN, 208); b.writeBigUInt64LE(MAX & 0xffffffffffffffffn, 224); b.writeBigUInt64LE(MAX >> 64n, 232);
  }
  return { data: [d.toString("base64"), "base64"], owner: DAMM, executable: false, lamports: 1 };
}
const program = { data: ["", "base64"] as [string, string], owner: "BPFLoaderUpgradeab1e11111111111111111111111", executable: true, lamports: 1 };

let server: Server | undefined;
async function cluster(accts: Record<string, unknown>, genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"): Promise<string> {
  server = createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const { method, params, id } = JSON.parse(b);
      const result = method === "getGenesisHash" ? genesis : { context: { slot: 1 }, value: (params[0] as string[]).map((a) => accts[a] ?? null) };
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}
afterAll(() => server?.close());
const run = (rpc: string, ...extra: string[]) => new Promise<{ code: number | null; out: string }>((res) => {
  const p = spawn("node", [SCRIPT, "--rpc", rpc, ...extra]); let out = "";
  p.stdout.on("data", (c) => (out += c)); p.stderr.on("data", (c) => (out += c)); p.on("close", (code) => res({ code, out }));
});
const healthy = () => ({ [DAMM]: program, [DBC]: program, ...Object.fromEntries(table.map((a) => [a, config()])) }) as Record<string, unknown>;

describe("devnet preflight: DAMM v2 migration configs", () => {
  it("the table is the program's seven addresses; a healthy cluster passes", async () => {
    expect(table).toHaveLength(7);
    const r = await run(await cluster(healthy()));
    expect(r.out).toMatch(/preflight: ok/);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/DAMM v2 config 2 \(FixedBps100\).*flat fee 100 bps/);
    server!.close();
  });

  it("a used config with the both-token fee mode fails: the Onair DBC configs migrate into a quote-only (OnlyB) pool", async () => {
    const a = healthy(); a[table[2]!] = config({ collectMode: 0 });
    const r = await run(await cluster(a));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL .*config 2 .*collect_fee_mode 0, the Onair DBC configs \(collect_fee_mode 0\) migrate to 1 \(OnlyB\)/);
    server!.close();
  });
  it("fails, with what to do, when the config the Onair DBC configs migrate into is missing, foreign, malformed or not what DBC checks", async () => {
    const used = table[2]!; // migration_fee_option 2
    for (const [what, acct, re] of [
      ["missing", null, /does not exist on this cluster[\s\S]*update DAMM_V2_MIGRATION_CONFIGS/],
      ["owned by someone else", { ...config(), owner: "11111111111111111111111111111111" }, /not the DAMM v2 program/],
      ["wrong size", config({ len: 100 }), /a Config account has 328/],
      ["not a Config", config({ disc: "0000000000000000" }), /not a Config account/],
      ["creatable by another authority", config({ creator: "11111111111111111111111111111112" }), /pool_creator_authority/],
      ["another flat fee", config({ cliff: 20_000_000n }), /flat fee is 20000000/],
      ["wrong activation", config({ activation: 0 }), /activation_type 0/],
      ["has a vault", config({ vault: true }), /vault_config_key is set/],
    ] as const) {
      const accts = healthy(); if (acct === null) delete accts[used]; else accts[used] = acct;
      const url = await cluster(accts);
      const r = await run(url);
      expect(r.code, what).toBe(1);
      expect(r.out, what).toMatch(re);
      expect(r.out).toMatch(/Nothing was written/);
      server!.close();
    }
  });
  it("a missing config no Onair DBC config uses is only a warning; a missing DAMM v2 or DBC program fails", async () => {
    const a = healthy(); delete a[table[5]!];
    const r = await run(await cluster(a));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/warn .*config 5.*not used by the Onair DBC configs/);
    server!.close();
    const b = healthy(); delete b[DAMM];
    const r2 = await run(await cluster(b));
    expect(r2.code).toBe(1);
    expect(r2.out).toMatch(/Meteora DAMM v2.*is not on this cluster/);
    server!.close();
  });
  it("refuses mainnet's genesis hash and an unreachable RPC", async () => {
    const m = await run(await cluster(healthy(), "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"));
    expect(m.code).toBe(2);
    expect(m.out).toMatch(/mainnet/);
    server!.close();
    expect((await run("http://127.0.0.1:1")).code).toBe(2);
  });
});
