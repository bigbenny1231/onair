// R2: the proof worker's Studio rate limit needs the client address from Caddy, so compose must switch on PROOF_TRUST_PROXY.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const repo = resolve(import.meta.dirname, "../../..");
const compose = readFileSync(resolve(repo, "deploy/docker-compose.yml"), "utf8");
const block = (name: string) => new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z0-9-]+:\\n|\\n# |$)`).exec(compose)?.[1] ?? "";

describe("proof worker behind Caddy keys its rate limit on the real client", () => {
  it("compose sets PROOF_TRUST_PROXY for the proof worker (default on) and the worker reads it", () => {
    const b = block("proof-worker");
    expect(b).toMatch(/PROOF_TRUST_PROXY: \$\{PROOF_TRUST_PROXY:-true\}/);
    expect(loadConfig({ PROOF_TRUST_PROXY: "true" } as never).trustProxy).toBe(true);
    expect(loadConfig({} as never).trustProxy).toBe(false);
  });
});
