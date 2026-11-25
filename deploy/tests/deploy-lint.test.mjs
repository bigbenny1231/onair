// Lint tests of the deploy files that need no Docker (run: node --test deploy/tests/*.test.mjs). Round 2 of the zero-residual fixes:
// P5-05 (Caddy defaults and IPv6 keys), P5-03 (settler data dir), P5-11 (devnet-authority guards), P4-01 deploy wiring (attestation key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const caddy = read("deploy/Caddyfile");
const compose = read("deploy/docker-compose.yml");
const envExample = read("deploy/.env.example");

// What the services themselves allow per address (services/indexer read gate 3000/min). Caddy must not be tighter than the app.
const APP_CAPS = { RL_API_EVENTS: 3000, RL_PROOF_EVENTS: 3000, RL_LIVE_EVENTS: 1200, RL_RELAY_EVENTS: 600 };

test("P5-05 the Caddy per-address defaults carry a venue or campus NAT (raised to the app's own caps)", () => {
  for (const [name, min] of Object.entries(APP_CAPS)) {
    const c = new RegExp(`\\{\\$${name}:(\\d+)\\}`).exec(caddy);
    const d = new RegExp(`${name}: \\$\\{${name}:-(\\d+)\\}`).exec(compose);
    const e = new RegExp(`^${name}=(\\d+)$`, "m").exec(envExample);
    assert.ok(c && d && e, `${name} is defined in the Caddyfile, compose and .env.example`);
    assert.ok(Number(c[1]) >= min, `${name} default ${c[1]} in the Caddyfile is below ${min}`);
    assert.equal(c[1], d[1], `${name}: Caddyfile and compose defaults differ`);
    assert.equal(c[1], e[1], `${name}: Caddyfile and .env.example differ`);
  }
  // the wallet-signed, cheap-to-farm routes stay tight
  assert.match(caddy, /\{\$RL_PROOF_STUDIO_EVENTS:30\}/);
  assert.match(caddy, /\{\$RL_STUDIO_EVENTS:20\}/);
});

test("P5-05 every zone is keyed by the /64-reduced key, never the raw client address", () => {
  const keys = [...caddy.matchAll(/key (\{[^}]+\})/g)].map((m) => m[1]);
  assert.equal(keys.length, 6);
  assert.ok(keys.every((k) => k === "{rl_key}"), `zone keys: ${keys.join(",")}`);
  assert.match(caddy, /map \{client_ip\} \{rl_key\} \{/);
});

// The map's regexes, read from the Caddyfile so this test cannot drift from it. Same semantics as Go's regexp expansion ($1 = group 1).
function rlKey(addr) {
  const lines = [...caddy.matchAll(/^\t\t~(\S+) "(v6c?\/)\$1"$/gm)];
  assert.equal(lines.length, 2, "two IPv6 map lines");
  for (const m of lines) {
    const hit = new RegExp(m[1]).exec(addr);
    if (hit) return m[2] + hit[1];
  }
  return addr;
}

test("P5-05 IPv6 clients are keyed by their /64; IPv4 by the address", () => {
  // two addresses in one /64 (one subscriber's prefix) share a key; another /64 does not
  assert.equal(rlKey("2001:db8:abcd:12::1"), rlKey("2001:db8:abcd:12:ffff:1:2:3"));
  assert.equal(rlKey("2001:db8:abcd:12:aaaa:bbbb:cccc:dddd"), "v6/2001:db8:abcd:12");
  assert.notEqual(rlKey("2001:db8:abcd:12::1"), rlKey("2001:db8:abcd:13::1"));
  // compressed network part
  assert.equal(rlKey("2001:db8::1"), rlKey("2001:db8::2:1"));
  assert.equal(rlKey("2001:db8::1"), "v6c/2001:db8");
  assert.equal(rlKey("203.0.113.9"), "203.0.113.9");
  assert.notEqual(rlKey("203.0.113.9"), rlKey("203.0.113.10"));
});

test("P5-03 the indexer image creates and chowns /data (the settler's volume) before it drops to the node user", () => {
  const df = read("services/indexer/Dockerfile");
  const mk = df.indexOf("mkdir -p /data && chown node:node /data");
  const user = df.indexOf("USER node");
  assert.ok(mk > 0 && user > mk, "mkdir /data + chown node:node must come before USER node");
  assert.match(compose, /SETTLER_DATA_DIR: \/data/);
  assert.match(compose, /settler_data:\/data/);
});

test("P5-11 devnet-authority runs only on build/onair-v1, validates the input before it is written, and shares one concurrency group", () => {
  const wf = read(".github/workflows/devnet-authority.yml");
  assert.match(wf, /if: github\.ref == 'refs\/heads\/build\/onair-v1'/);
  assert.ok(!wf.includes('echo "NEW=$NEW"'), "the raw input is never echoed into GITHUB_ENV");
  assert.ok(wf.includes("printf 'NEW=%s\\n' \"$NEW\" >> \"$GITHUB_ENV\""));
  const check = wf.indexOf("=~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$");
  const write = wf.indexOf('>> "$GITHUB_ENV"');
  assert.ok(check > 0 && check < write, "the base58 check precedes the GITHUB_ENV write");
  for (const f of ["devnet-authority", "devnet-deploy", "devnet-bootstrap"]) {
    assert.match(read(`.github/workflows/${f}.yml`), /group: devnet-chain/, `${f} shares the chain concurrency group`);
  }
});

test("P5-11 the input check rejects a newline-injected value and accepts a real address (the snippet itself is run)", () => {
  const wf = read(".github/workflows/devnet-authority.yml");
  const marker = '>> "$GITHUB_ENV"';
  const start = wf.indexOf('          set -euo pipefail\n          [ -n "$NEW" ]');
  const end = wf.indexOf(marker) + marker.length;
  assert.ok(start > 0 && end > start);
  const snippet = wf.slice(start, end).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  const envFile = join(mkdtempSync(join(tmpdir(), "ghenv-")), "env");
  const run = (value) => {
    writeFileSync(envFile, "");
    try {
      const out = execFileSync("bash", ["-c", snippet], { cwd: ROOT, env: { ...process.env, NEW: value, GITHUB_ENV: envFile }, stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, out: readFileSync(envFile, "utf8") + String(out) };
    } catch (e) {
      return { ok: false, out: readFileSync(envFile, "utf8") + String(e.stdout ?? "") + String(e.stderr ?? "") };
    }
  };
  const good = "11111111111111111111111111111112";
  const ok = run(good);
  assert.ok(ok.ok, ok.out);
  assert.equal(ok.out, `NEW=${good}\n`);
  for (const bad of [good + "\nBASH_ENV=/tmp/evil", good + "\nNODE_OPTIONS=--require=/x", "not an address", "0OIl" + good, "", good + good, "$(id)" + good]) {
    const r = run(bad);
    assert.equal(r.ok, false, `accepted ${JSON.stringify(bad)}`);
    assert.ok(!/BASH_ENV|NODE_OPTIONS/.test(r.out.replace(/::error::[^\n]*/g, "")), "nothing of a rejected value is written to the environment file");
  }
});

test("P4-01 deploy wiring: the attestation key is a file in a read-only mount only the gateway gets, never an env value; one replica", () => {
  const gw = compose.slice(compose.indexOf("  ai-gateway:"), compose.indexOf("  agents:"));
  assert.match(gw, /GATEWAY_ATTEST_KEY_FILE: \$\{GATEWAY_ATTEST_KEY_FILE:-\}/);
  assert.match(gw, /\.\/keys\/gateway:\/run\/secrets\/gateway:ro/);
  assert.match(gw, /replicas: 1/);
  const owners = [...compose.matchAll(/^  ([a-z-]+):\n(?:(?!^  [a-z-]+:\n)[\s\S])*?\.\/keys\/gateway:/gm)].map((m) => m[1]);
  assert.deepEqual(owners.sort(), ["ai-gateway", "attest-signer"], "only the gateway and the optional signer mount the key directory");
  const signer = compose.slice(compose.indexOf("  attest-signer:"), compose.indexOf("  agents:", compose.indexOf("  attest-signer:")));
  assert.ok(!/ANTHROPIC|GEMINI/.test(signer.replace(/#.*$/gm, "")), "the signer holds no API keys");
  assert.match(signer, /networks: \[internal, llm\]/, "the signer has no route to the internet");
  assert.match(signer, /profiles: \[signer\]/);
  assert.ok(!/ATTEST_KEY(?!_FILE)[A-Z_]*: *[0-9a-f]{16,}/.test(compose), "no key material in compose");
  assert.match(compose, /HEADLINE_REAL_STREAMS: \$\{HEADLINE_REAL_STREAMS:-off\}/);
  assert.match(read("deploy/.gitignore"), /keys\/gateway\/\*/);
});

test("P5-17 Ollama: restarts are bounded until pinned, and the manifest pins are wired", () => {
  assert.match(compose, /restart: \$\{OLLAMA_RESTART:-on-failure:3\}/);
  for (const v of ["OLLAMA_GUARD_MANIFEST", "OLLAMA_HOST_MANIFEST", "OLLAMA_HEADLINE_MANIFEST"]) assert.ok(compose.includes(`${v}: \${${v}:-}`), `${v} in compose`);
  assert.match(read("deploy/ollama/pins.env"), /OLLAMA_HOST_MANIFEST=/);
});
