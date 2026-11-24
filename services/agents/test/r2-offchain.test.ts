// R2 off-chain fixes in the agents: RT-C-11 (contentAddressed only for bytes that hash to the CID), RT-D-15 (audience required in production).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AgentKey } from "../src/keys.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { bareCidOf, bytesMatchUriCid, parseCid } from "../src/screening/cid.js";
import { createMetaFetcher } from "../src/screening/metadata.js";
import { ScreeningSwarm } from "../src/screening/swarm.js";
import { resolveStudioAudience } from "../src/studio.js";
import { FakeGateway } from "./helpers.js";

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function b32(b: Buffer): string {
  let bits = 0, acc = 0, out = "";
  for (const x of b) {
    acc = (acc << 8) | x; bits += 8;
    while (bits >= 5) { bits -= 5; out += B32[(acc >> bits) & 31]; acc &= (1 << bits) - 1; }
  }
  if (bits) out += B32[(acc << (5 - bits)) & 31];
  return out;
}
const rawCid = (bytes: Buffer) => "b" + b32(Buffer.concat([Buffer.from([1, 0x55, 0x12, 0x20]), createHash("sha256").update(bytes).digest()]));

const pass = { coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } };
const wallet = () => "So11111111111111111111111111111111111111112";

describe("RT-C-11 (R2): contentAddressed only when the bytes hash to the CID", () => {
  it("verifies a real dag-pb vector and a raw-leaf CID; refuses other bytes, paths and mutable hosts", () => {
    const hello = Buffer.from("hello world\n");
    // `echo "hello world" | ipfs add` -> this CIDv0 (single UnixFS leaf)
    const v0 = "QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o";
    expect(parseCid(v0)?.codec).toBe(0x70);
    expect(bytesMatchUriCid(`https://ipfs.io/ipfs/${v0}`, hello)).toBe(true);
    expect(bytesMatchUriCid(`https://ipfs.io/ipfs/${v0}`, Buffer.from("something else"))).toBe(false);
    const meta = Buffer.from(JSON.stringify({ name: "A", symbol: "A" }));
    const raw = rawCid(meta);
    expect(bytesMatchUriCid(`ipfs://${raw}`, meta)).toBe(true);
    expect(bytesMatchUriCid(`https://${raw}.ipfs.dweb.link/`, meta)).toBe(true);
    expect(bytesMatchUriCid(`https://dweb.link/ipfs/${raw}`, Buffer.from("{}"))).toBe(false);
    // a path inside the CID names a different object than the bytes of the CID itself
    expect(bareCidOf(`https://dweb.link/ipfs/${raw}/m.json`)).toBeNull();
    expect(bytesMatchUriCid(`https://dweb.link/ipfs/${raw}/m.json`, meta)).toBe(false);
    // looks like a CID but the host serves other bytes
    expect(bytesMatchUriCid(`https://evil.example/ipfs/${raw}`, Buffer.from("other"))).toBe(false);
    expect(bytesMatchUriCid("https://evil.example/m.json", meta)).toBe(false);
    expect(bytesMatchUriCid("ar://abc", meta)).toBe(false);
    expect(bytesMatchUriCid("https://arweave.net/" + "a".repeat(43), meta)).toBe(false);
  });

  it("the screening result flags contentAddressed only for verified bytes", async () => {
    const meta = Buffer.from(JSON.stringify({ name: "Robo Rally", symbol: "RALLY" }));
    const cid = rawCid(meta);
    const run = async (uri: string, served: Buffer) => {
      const get = (async () => ({ status: 200, headers: {}, body: served })) as never;
      const swarm = new ScreeningSwarm(AgentKey.generate(), new FakeGateway(pass), new LoggingChainAdapter(), () => new Set(), [], undefined, createMetaFetcher({}, get));
      return swarm.screenCoin({ mint: wallet(), name: "Robo Rally", symbol: "RALLY", creator: wallet(), creatorBonded: true, creatorExcluded: false, uri });
    };
    const ok = await run(`https://dweb.link/ipfs/${cid}`, meta);
    expect(ok.status).toBe("passed");
    expect(ok.bound?.contentAddressed).toBe(true);
    // an attacker host serving other bytes under a CID-shaped path (same name and symbol, so it still screens)
    const evil = await run(`https://evil.example/ipfs/${cid}`, Buffer.from(JSON.stringify({ name: "Robo Rally", symbol: "RALLY", description: "swapped" })));
    expect(evil.bound?.contentAddressed).toBe(false);
    const plain = await run("https://h.example/m.json", meta);
    expect(plain.bound?.contentAddressed).toBe(false);
  });
});

describe("RT-D-15 (R2): the studio audience is required in production mode", () => {
  it("refuses solana mode without AGENTS_STUDIO_AUDIENCE, accepts it with, warns in logging mode", () => {
    expect(resolveStudioAudience({}, "solana").error).toMatch(/AGENTS_STUDIO_AUDIENCE/);
    expect(resolveStudioAudience({ AGENTS_STUDIO_AUDIENCE: "  " }, "solana").error).toBeTruthy();
    expect(resolveStudioAudience({ AGENTS_STUDIO_AUDIENCE: "https://onair.example/studio" }, "solana")).toEqual({ audience: "https://onair.example/studio" });
    const dry = resolveStudioAudience({}, "logging");
    expect(dry.error).toBeUndefined();
    expect(dry.warn).toBeTruthy();
  });
});

describe("RT-D-15 (R2): compose wires the audience", () => {
  it("passes AGENTS_STUDIO_AUDIENCE with a default derived from the public domain", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const compose = readFileSync(resolve(import.meta.dirname, "../../../deploy/docker-compose.yml"), "utf8");
    const b = new RegExp("\\n  agents:\\n([\\s\\S]*?)(?=\\n  [a-z0-9-]+:\\n|\\n# |$)").exec(compose)?.[1] ?? "";
    expect(b).toMatch(/AGENTS_STUDIO_AUDIENCE: \$\{AGENTS_STUDIO_AUDIENCE:-https:\/\/\$\{ONAIR_DOMAIN[^}]*\}\/studio\}/);
  });
});
