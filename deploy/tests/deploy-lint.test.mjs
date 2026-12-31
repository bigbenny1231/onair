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
  assert.equal(keys.length, 16); // eleven route families (incl. /studio/ai-status and /api/v1/creator-meta), MediaMTX's /whip and /hls, plus the devnet box's /rpc, /faucet and /faucet/status
  assert.ok(keys.every((k) => k === "{rl_key}"), `zone keys: ${keys.join(",")}`);
  assert.match(caddy, /map \{client_ip\} \{rl_key\} \{/);
});

// The map's regexes, read from the Caddyfile so this test cannot drift from it. Same semantics as Go's regexp expansion ($1 = group 1).
function rlKey(addr) {
  // IPv4-mapped IPv6 clients are the IPv4 client (never the shared v6c/ bucket)
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
  if (dotted && caddy.includes('~^::ffff:(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3})$ "$1"')) return dotted[1];
  const hexm = /^::ffff:([0-9a-f]{1,4}:[0-9a-f]{1,4})$/.exec(addr);
  if (hexm && caddy.includes('"v4m/$1"')) return `v4m/${hexm[1]}`;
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

test("P5-11 devnet-authority runs only on main, validates the input before it is written, and the three chain workflows exclude each other without dropping a queued run", () => {
  const wf = read(".github/workflows/devnet-authority.yml");
  assert.match(wf, /if: github\.ref == 'refs\/heads\/main'/);
  assert.ok(!wf.includes('echo "NEW=$NEW"'), "the raw input is never echoed into GITHUB_ENV");
  assert.ok(wf.includes("printf 'NEW=%s\\n' \"$NEW\" >> \"$GITHUB_ENV\""));
  const check = wf.indexOf("=~ ^[1-9A-HJ-NP-Za-km-z]{32,44}$");
  const write = wf.indexOf('>> "$GITHUB_ENV"');
  assert.ok(check > 0 && check < write, "the base58 check precedes the GITHUB_ENV write");
  // One shared group keeps ONE pending run: a newer queued request of another kind cancelled an older one. Own groups plus a wait step instead.
  const groups = new Set();
  for (const f of ["devnet-authority", "devnet-deploy", "devnet-bootstrap"]) {
    const w = read(`.github/workflows/${f}.yml`);
    const g = /concurrency:\n  group: (\S+)\n  cancel-in-progress: false/.exec(w);
    assert.ok(g, `${f} has a concurrency group that never cancels a running job`);
    groups.add(g[1]);
    assert.match(w, new RegExp(`scripts/ci/wait-devnet-chain\\.sh ${f}\\.yml`), `${f} waits for the other chain workflows`);
    assert.match(w, /actions: read/);
  }
  assert.equal(groups.size, 3, "each chain workflow has its own group, so a queued request of one kind is never replaced by another kind's");
  const wait = read("scripts/ci/wait-devnet-chain.sh");
  assert.match(wait, /^OTHERS=\(devnet-deploy\.yml devnet-bootstrap\.yml devnet-authority\.yml devnet-topup\.yml\)$/m, "the chain workflows also wait for an older top-up");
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
  const owners = [...compose.matchAll(/^  ([a-z-]+):\n(?:(?!^  [a-z-]+:\n)[\s\S])*?\.\/keys\/(?:gateway|signer):/gm)].map((m) => m[1]);
  assert.deepEqual(owners.sort(), ["ai-gateway", "attest-signer"], "only the gateway and the optional signer mount a key directory");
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

test("IPv4-mapped IPv6 clients are keyed as IPv4, not pooled in the v6c/ bucket (every IPv4 client would share one budget)", () => {
  assert.equal(rlKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.notEqual(rlKey("::ffff:203.0.113.7"), rlKey("::ffff:203.0.113.8"));
  assert.equal(rlKey("::ffff:cb00:7107"), "v4m/cb00:7107");
  assert.notEqual(rlKey("::ffff:cb00:7107"), rlKey("::ffff:cb00:7108"));
  assert.ok(!rlKey("::ffff:203.0.113.7").startsWith("v6c/"));
});

// ---- routing: every route the web app calls on a service must be answered by a Caddy handle, and the internal ones must not be ----
// A small evaluator of the Caddyfile's named matchers (path, path_regexp, method, query) and its top-level handle blocks, in order (Caddy
// tries `handle` blocks in the order written and runs the first match).
function parseCaddy(text) {
  const site = text.slice(text.indexOf("{$ONAIR_DOMAIN} {"));
  const matchers = new Map();
  for (const m of site.matchAll(/^\t@(\w+)(?: (path .+))?(?: \{\n([\s\S]*?)\n\t\})?$/gm)) {
    const body = (m[2] ? m[2] + "\n" : "") + (m[3] ?? "");
    const spec = { paths: [], re: [], methods: [], query: [] };
    for (const line of body.split("\n").map((l) => l.trim())) {
      const [k, ...rest] = line.split(/\s+/);
      if (k === "path") spec.paths.push(...rest);
      else if (k === "path_regexp") spec.re.push(new RegExp(rest.slice(1).join(" ")));
      else if (k === "method") spec.methods.push(...rest);
      else if (k === "query") spec.query.push(...rest);
    }
    matchers.set(m[1], spec);
  }
  const handles = [];
  for (const m of site.matchAll(/^\t(handle|handle_path) (@\w+|\/\S+) \{\n([\s\S]*?)\n\t\}$/gm)) {
    const proxy = /reverse_proxy (\S+)/.exec(m[3]);
    const respond = /respond "([^"]*)" (\d+)/.exec(m[3]);
    handles.push({ kind: m[1], on: m[2], upstream: proxy ? proxy[1] : null, status: respond ? Number(respond[2]) : null });
  }
  handles.push({ kind: "handle", on: "*", upstream: null, status: 404 });
  return { matchers, handles };
}
const globMatch = (pattern, path) => (pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : pattern === path);
function route(method, fullPath) {
  const { matchers, handles } = parseCaddy(caddy);
  const [path, qs = ""] = fullPath.split("?");
  const query = new URLSearchParams(qs);
  for (const h of handles) {
    let hit;
    if (h.on === "*") hit = true;
    else if (h.on.startsWith("@")) {
      const m = matchers.get(h.on.slice(1));
      assert.ok(m, `matcher ${h.on} is defined`);
      hit = (m.paths.length === 0 && m.re.length === 0 ? true : m.paths.some((p) => globMatch(p, path)) || m.re.some((r) => r.test(path)))
        && (m.methods.length === 0 || m.methods.includes(method))
        && m.query.every((q) => { const [k, v] = q.split("="); return v === "*" ? query.has(k) : query.get(k) === v; });
    } else hit = h.kind === "handle_path" ? globMatch(h.on, path) : h.on === path;
    if (hit) return { upstream: h.upstream, status: h.status };
  }
  throw new Error("unreachable");
}
const HASH = "ab".repeat(32);
const MINT = "7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd";

// Every service route the web app calls, by upstream. (method, path) -> the compose service that must answer it.
const WEB_ROUTES = [
  ["POST", "/studio/screen-coin", "agents:8788"],
  ["POST", "/studio/text", "agents:8788"],
  ["OPTIONS", "/studio/text", "agents:8788"],
  ["GET", `/text/${HASH}`, "agents:8788"],
  ["GET", `/studio/screening/${MINT}?recheck=1`, "agents:8788"],
  ["GET", "/studio/ai-status", "agents:8788"],
  ["GET", "/api/v1/streams", "indexer:8080"],
  ["POST", "/api/v1/follows", "indexer:8080"],
  ["DELETE", "/api/v1/follows", "indexer:8080"],
  ["GET", "/api/v1/follows/me", "indexer:8080"],
  ["POST", "/api/v1/follows/session", "indexer:8080"],
  ["POST", "/api/v1/questions", "indexer:8080"],
  ["GET", "/api/v1/events?name=VerdictSettled", "indexer:8080"],
  ["GET", "/relay/house/bundle/" + MINT, "relay:8795"],
  ["GET", "/live/status", "house-runner:8090"],
  ["GET", `/proof/calls/${MINT}/frames`, "proof-worker:8791"],
  ["GET", `/proof/frames/${HASH}`, "proof-worker:8791"],
  ["POST", "/proof/studio/streams", "proof-worker:8791"],
  ["POST", "/proof/studio/calls", "proof-worker:8791"],
  ["POST", "/proof/studio/streams/stop", "proof-worker:8791"],
  ["POST", "/proof/studio/credit", "proof-worker:8791"],
  ["POST", "/api/v1/creator-meta", "indexer:8080"],
  ["OPTIONS", "/api/v1/creator-meta", "indexer:8080"],
  // Show Coin metadata: the uri a Studio coin is registered with (VITE_COIN_URI_BASE) and its image, read by wallets and explorers.
  ["GET", `/api/v1/coin-meta/${MINT}.json`, "indexer:8080"],
  ["GET", `/api/v1/coin-meta/${MINT}.svg`, "indexer:8080"],
  // MediaMTX: the phone's WHIP publish to the hidden path src/<address> (offer, ICE PATCH and DELETE on the session resource) and the viewers' HLS
  ["POST", `/whip/src/${MINT}/whip`, "mediamtx:8889"],
  ["OPTIONS", `/whip/src/${MINT}/whip`, "mediamtx:8889"],
  ["PATCH", `/whip/src/${MINT}/whip/3f2a9c1e-0b7d-4e55-9a10-77c2d1e0f4ab`, "mediamtx:8889"],
  ["DELETE", `/whip/src/${MINT}/whip/3f2a9c1e-0b7d-4e55-9a10-77c2d1e0f4ab`, "mediamtx:8889"],
  ["GET", `/hls/${MINT}/index.m3u8`, "mediamtx:8888"],
  ["GET", `/hls/${MINT}/video1_stream.m3u8`, "mediamtx:8888"],
  ["GET", `/hls/${MINT}/9b1d_video1_seg12.mp4`, "mediamtx:8888"],
];
test("house-runner: its stop grace period outlasts the runner's drain cap, so a deploy never kills it mid-window (STOP_DRAIN_MS 110 s + 10 s to close), on the box too", () => {
  const box = read("deploy/indexer/compose.box.yml");
  for (const [name, text] of [["docker-compose.yml", compose], ["compose.box.yml", box]]) {
    const m = /\n  house-runner:[\s\S]*?stop_grace_period: (\d+)s/.exec(text);
    assert.ok(m, `${name}: house-runner sets stop_grace_period`);
    assert.ok(Number(m[1]) >= 150, `${name}: stop_grace_period ${m[1]}s must be at least 150 s`);
    assert.match(text, /STOP_DRAIN_MS: \$\{STOP_DRAIN_MS:-110000\}/, `${name}: the drain default is 110000 ms`);
    assert.match(text, /HOUSE_IDLE_PAUSE_MS: \$\{HOUSE_IDLE_PAUSE_MS:-300000\}/, `${name}: idle pause default 300000 ms is passed to the runner`);
  }
});
test("the viewer heartbeat: the relay and the house runner share HOUSE_VIEWERS_TOKEN, generated once on the box and never printed", () => {
  const box = read("deploy/indexer/compose.box.yml");
  const relay = compose.slice(compose.indexOf("\n  relay:"));
  assert.match(relay, /HOUSE_VIEWERS_TOKEN: \$\{HOUSE_VIEWERS_TOKEN:-\}/);
  assert.match(relay, /HOUSE_HTTP_URL: http:\/\/house-runner:8090/);
  for (const [name, text] of [["docker-compose.yml", compose], ["compose.box.yml", box]]) {
    assert.match(text, /HOUSE_VIEWERS_TOKEN: \$\{HOUSE_VIEWERS_TOKEN:-\}/, `${name}: the token reaches the house runner`);
    assert.match(text, /HOUSE_STAGGER_MS: \$\{HOUSE_STAGGER_MS:-\}/);
    assert.match(text, /HOUSE_SETTLE_PRIORITY_FEE: \$\{HOUSE_SETTLE_PRIORITY_FEE:-\}/);
    assert.match(text, /HOUSE_KEEPER_MIN_LAMPORTS: \$\{HOUSE_KEEPER_MIN_LAMPORTS:-\}/);
    assert.match(text, /HOUSE_BUNDLE_RETENTION_HOURS: \$\{HOUSE_BUNDLE_RETENTION_HOURS:-\}/);
  }
  assert.match(envExample, /^HOUSE_VIEWERS_TOKEN=$/m);
  assert.match(box, /relay:\n    environment:\n      HOUSE_VIEWERS_TOKEN/);
  const sh = read("deploy/indexer/remote-setup.sh");
  assert.match(sh, /grep -q '\^HOUSE_VIEWERS_TOKEN=' "\$SECRETS" \|\| echo "HOUSE_VIEWERS_TOKEN=\$\(openssl rand -hex 32\)" >> "\$SECRETS"/);
  assert.ok(!/echo[^\n]*\$HOUSE_VIEWERS_TOKEN/.test(sh), "the token is never echoed to the log");
});
test("devnet box: the proof payer covers Play bonds (no minimum bond, no bond-weighted allowance)", () => {
  const sh = read("deploy/indexer/remote-setup.sh");
  assert.match(sh, /echo "PROOF_PAYER_MIN_BOND_LAMPORTS=0"\n\s+echo "PROOF_PAYER_BOND_MULTIPLE=0"/);
});
test("Caddy: POST /api/v1/creator-meta has its own tight zone and body cap; /studio/screen-coin keeps a zone no read route shares", () => {
  const zone = (path) => { const i = caddy.indexOf(path); return /zone (\w+)/.exec(caddy.slice(i, i + 400))?.[1]; };
  const cm = /@creatormeta \{[\s\S]*?\n\t\}\n\thandle @creatormeta \{([\s\S]*?)\n\t\}/.exec(caddy);
  assert.ok(cm, "creator-meta matcher and handle");
  assert.match(cm[1], /zone creatormeta/);
  assert.match(cm[1], /RL_CREATOR_META_EVENTS:300/);
  assert.match(cm[1], /max_size 8KB/);
  assert.match(cm[1], /uri strip_prefix \/api/);
  assert.match(compose, /RL_CREATOR_META_EVENTS: \$\{RL_CREATOR_META_EVENTS:-300\}/);
  assert.match(envExample, /^RL_CREATOR_META_EVENTS=300$/m);
  assert.ok(caddy.indexOf("handle @creatormeta") < caddy.indexOf("handle_path /api/*"), "the creator-meta handle comes before the /api read handle");
  const zones = [...caddy.matchAll(/zone (\w+)/g)].map((m) => m[1]);
  assert.equal(new Set(zones).size, zones.length, "no two routes share a rate-limit zone");
  assert.notEqual(zone("handle @studio {"), zone("handle @textread {"));
  assert.notEqual(zone("handle @studio {"), zone("handle @screeningread {"));
});
test("routing: every route the web app calls is proxied to the service that serves it", () => {
  for (const [method, path, upstream] of WEB_ROUTES) {
    const r = route(method, path);
    assert.equal(r.upstream, upstream, `${method} ${path} -> ${r.upstream ?? r.status}`);
  }
});
test("routing: internal routes and the agents' other routes are never reachable from outside", () => {
  for (const [method, path] of [
    ["POST", "/api/v1/admin/meta"], ["POST", "/api/v1/feed-values"], ["GET", "/api/v1/vault-state"], ["GET", "/api/v1/events?kind=feed_checks"], ["GET", "/relay/settlers"],
    ["POST", "/events"], ["GET", "/log"], ["GET", "/signers"], ["GET", "/studio/text"], ["POST", `/text/${HASH}`], ["GET", "/text/short"], ["POST", `/studio/screening/${MINT}`],
    ["POST", "/proof/streams"], ["POST", "/proof/calls"], ["POST", "/studio/ai-status"], ["GET", "/studio/ai-status/x"],
    // MediaMTX's publish check is the proof worker's internal route; MediaMTX's API, other paths and methods stay internal
    ["POST", "/proof/mediamtx/auth"], ["GET", "/whip/v3/paths/list"], ["GET", `/whip/${MINT}/whip`], ["POST", `/hls/${MINT}/index.m3u8`],
    ["GET", "/hls/v3/paths/list"], ["GET", "/hls/not-an-address/index.m3u8"], ["GET", `/hls/${MINT}/../../v3/paths/list`], ["POST", "/whip/short/whip"],
    // WHIP straight to the viewers' path would skip the AAC transcode; the phone's raw src/ path (Opus) is never served as HLS
    ["POST", `/whip/${MINT}/whip`], ["PATCH", `/whip/${MINT}/whip/3f2a9c1e-0b7d-4e55-9a10-77c2d1e0f4ab`], ["POST", `/whip/src/src/${MINT}/whip`],
    ["GET", `/hls/src/${MINT}/index.m3u8`], ["GET", `/hls/src/${MINT}/video1_stream.m3u8`],
  ]) assert.equal(route(method, path).upstream, null, `${method} ${path} must not be proxied`);
});
test("routing: every agents / proof studio path the web source calls has a row in the routing table above", () => {
  const files = ["src/data/solana/studio.ts", "src/data/solana/services.ts", "src/data/solana/studioPort.ts"];
  const seen = new Set();
  for (const f of files) {
    for (const m of read(f).matchAll(/\$\{[^}]*(?:agentsUrl|textUrl)[^}]*\}(\/[A-Za-z0-9_\-/]*)/g)) seen.add(m[1]);
  }
  assert.ok(seen.size >= 3, `found the agents paths (${[...seen].join(", ")})`);
  for (const p of seen) {
    const probe = p.endsWith("/") ? p + (p.startsWith("/text") ? HASH : MINT) : p;
    const r = route(probe.startsWith("/studio/screening") || probe.startsWith("/text") ? "GET" : "POST", probe);
    assert.equal(r.upstream, "agents:8788", `web calls ${p} on the agents but Caddy does not proxy it (${r.status})`);
  }
});

test("the attestation key directory is mounted only in the container that signs (never in the API-key gateway when the signer is used)", () => {
  const svc = (name) => { const i = compose.indexOf(`\n  ${name}:`); const rest = compose.slice(i + 1); const k = rest.search(/\n  [a-z][\w-]*:/m); return k < 0 ? rest : rest.slice(0, k + 1); };
  const signer = svc("attest-signer");
  const gateway = svc("ai-gateway");
  const signerMount = /- (\.\/keys\/\w+):\/run\/secrets\/gateway:ro/.exec(signer);
  const gatewayMount = /- (\.\/keys\/\w+):\/run\/secrets\/gateway:ro/.exec(gateway);
  assert.ok(signerMount && gatewayMount, "both mount a key directory");
  assert.notEqual(signerMount[1], gatewayMount[1], "the signer and the gateway must not share a key directory");
  assert.match(signer, /ANTHROPIC_API_KEY/.test(signer) ? /^$/ : /GATEWAY_ATTEST_KEY_FILE: \/run\/secrets\/gateway\/attest\.key/);
});

test("fin-off2: the edge attaches no immutable Cache-Control to /text/<hash> (the agents service sets it on a 200 only, a 404 is never cached for a year)", () => {
  const caddy = read("deploy/Caddyfile");
  const block = /handle @textread \{[\s\S]*?\n\t\}/.exec(caddy);
  assert.ok(block, "the @textread handle exists");
  assert.doesNotMatch(block[0], /Cache-Control/i);
  assert.match(read("services/agents/src/server.ts"), /public, max-age=31536000, immutable/);
});

test("Show Coin metadata: the devnet build registers coins with the box's public /api/v1/coin-meta base, and the box tells the indexer and the screener", () => {
  const env = read(".env.devnet");
  const base = /^VITE_COIN_URI_BASE=(https:\/\/[^\s/]+)\/api\/v1\/coin-meta$/m.exec(env);
  assert.ok(base, "VITE_COIN_URI_BASE is https://<box>/api/v1/coin-meta");
  assert.equal(base[1], /^VITE_INDEXER_URL=(https:\/\/[^\s/]+)\/api$/m.exec(env)?.[1], "the same box as VITE_INDEXER_URL");
  assert.match(read("src/data/solana/studio.ts"), /\$\{d\.coinUriBase\.replace\(\/\\\/\+\$\/, ""\)\}\/\$\{mint\.address\}\.json/);
  const sh = read("deploy/indexer/remote-setup.sh");
  assert.match(sh, /echo "COIN_META_PUBLIC_BASE=https:\/\/\$DOMAIN\/api\/v1\/coin-meta"/);
  assert.match(sh, /echo "SCREENING_SKIP_URI_PREFIX=https:\/\/\$DOMAIN\/api\/v1\/coin-meta\/"/);
  const box = read("deploy/indexer/compose.box.yml");
  assert.match(box, /\n  indexer:\n    environment:\n      COIN_META_PUBLIC_BASE: \$\{COIN_META_PUBLIC_BASE:-\}/);
  assert.match(box, /\n  agents:\n    environment:\n      SCREENING_SKIP_URI_PREFIX: \$\{SCREENING_SKIP_URI_PREFIX:-\}/);
  // the screener skips that uri, so the indexer serves only screened text: the pitch is checked against the agents' digest (only when they run here)
  assert.match(box, /\n  indexer:\n    environment:\n      COIN_META_PUBLIC_BASE: \$\{COIN_META_PUBLIC_BASE:-\}\n      SCREENING_RESULTS_URL: \$\{SCREENING_RESULTS_URL:-\}/);
  assert.match(sh, /if \[ "\$HAVE_AI" = 1 \]; then echo "SCREENING_RESULTS_URL=http:\/\/agents:8788\/studio\/screening"; else echo "SCREENING_RESULTS_URL="; fi/);
});

test("devnet-topup: retired schedule, disabled job, preserved restoration security guards", () => {
  const wf = read(".github/workflows/devnet-topup.yml");
  assert.doesNotMatch(wf, /^  schedule:/m, "retired project must not schedule funding");
  assert.match(wf, /^    if: false$/m, "manual top-ups are disabled until deliberate restoration");
  assert.match(wf, /environment: devnet/);
  assert.match(wf, /scripts\/ci\/wait-devnet-chain\.sh devnet-topup\.yml/);
  assert.match(wf, /-pass env:PASS -in devnet\/keys\.enc \| tar -x -C "\$RUNNER_TEMP\/dk" --wildcards '\*deployer\.json'/);
  assert.match(wf, /node src\/devnet\/top-up\.ts "\$dk" \.\.\/\.\.\/devnet\/bootstrap\.json 3/);
  assert.match(wf, /if: always\(\)\n        run: \|\n          d="\$RUNNER_TEMP\/dk"; \[ -d "\$d" \] && find "\$d" -type f -exec shred -u \{\} \+/);
  assert.ok(wf.indexOf("npm ci") < wf.indexOf("devnet/keys.enc | tar"), "dependencies are installed before the key is decrypted");
  assert.ok(!/ssh|ship\.sh|deploy-programs|contents: write/.test(wf), "it deploys nothing and writes nothing");
  // indexer-deploy tops up with the same targets file and records the faucet's address for it
  const dep = read(".github/workflows/indexer-deploy.yml");
  assert.match(dep, /^    if: false$/m, "manual deploy is disabled until deliberate restoration");
  assert.match(dep, /node src\/devnet\/top-up\.ts "\$dk" \.\.\/\.\.\/devnet\/bootstrap\.json 3/);
  assert.match(dep, /keeper_target="\$\{KEEPER_TARGET_SOL:-10\}"/);
  assert.match(dep, /\{faucet: \$faucet\}/);
  // the two top-ups never send from the deployer at once: one job-level group, next to each workflow's own (unchanged) group
  const job = /\n    concurrency:\n      group: (\S+)\n      cancel-in-progress: false\n/;
  assert.equal(job.exec(wf)?.[1], "devnet-deployer-sol", "devnet-topup's job is in the shared group");
  assert.equal(job.exec(dep)?.[1], "devnet-deployer-sol", "indexer-deploy's job (it holds the top-up step) is in the shared group");
  assert.match(wf, /\nconcurrency:\n  group: devnet-topup\n  cancel-in-progress: false\n/);
  assert.match(dep, /\nconcurrency:\n  group: indexer-deploy\n  cancel-in-progress: false\n/);
});

test("indexer-deploy: FEEDER_ENABLED (default false) and HOUSE_IDLE_PAUSE_MS (default 300000) reach the box, checked there", () => {
  const dep = read(".github/workflows/indexer-deploy.yml");
  assert.match(dep, /FEEDER_ENABLED: \$\{\{ \(inputs\.feeder_enabled && 'true'\) \|\| vars\.FEEDER_ENABLED \|\| 'false' \}\}/);
  assert.match(dep, /HOUSE_IDLE_PAUSE_MS: \$\{\{ vars\.HOUSE_IDLE_PAUSE_MS \|\| '300000' \}\}/);
  assert.match(read("deploy/indexer/ship.sh"), /for v in [^;]*\bFEEDER_ENABLED HOUSE_IDLE_PAUSE_MS; do/);
  const sh = read("deploy/indexer/remote-setup.sh");
  assert.match(sh, /FEEDER_ENABLED=\$\{FEEDER_ENABLED:-false\}/);
  assert.match(sh, /HOUSE_IDLE_PAUSE_MS=\$\{HOUSE_IDLE_PAUSE_MS:-300000\}/);
  assert.match(sh, /echo "FEEDER_ENABLED=\$FEEDER_ENABLED"/);
  assert.match(sh, /echo "HOUSE_IDLE_PAUSE_MS=\$HOUSE_IDLE_PAUSE_MS"/);
  assert.ok(!/echo "FEEDER_ENABLED=false"/.test(sh), "no longer fixed to false");
  // the snippet itself refuses anything else
  const start = sh.indexOf("FEEDER_ENABLED=${FEEDER_ENABLED:-false}");
  const end = sh.indexOf("umask 077", start);
  const snippet = "set -euo pipefail\n" + sh.slice(start, end);
  const run = (env) => { try { execFileSync("bash", ["-c", snippet], { env: { PATH: process.env.PATH, ...env }, stdio: "pipe" }); return true; } catch { return false; } };
  assert.equal(run({}), true);
  assert.equal(run({ FEEDER_ENABLED: "true", HOUSE_IDLE_PAUSE_MS: "0" }), true);
  for (const bad of [{ FEEDER_ENABLED: "yes" }, { FEEDER_ENABLED: "true\nX=1" }, { HOUSE_IDLE_PAUSE_MS: "5m" }, { HOUSE_IDLE_PAUSE_MS: "-1" }, { HOUSE_IDLE_PAUSE_MS: "1$(id)" }]) assert.equal(run(bad), false, JSON.stringify(bad));
  // the verdict key the feeder signs with is staged for the agents and topped up
  assert.match(read("deploy/indexer/stage-keys.mjs"), /put\("agents\/verdict\.json"/);
  assert.match(read("services/indexer/src/devnet/top-up.ts"), /\{ label: "verdict", key: "verdictKey", sol: 0\.5 \}/);
});

test("devnet-bootstrap: seed_markets input (default off) adds --seed-markets; the seeded market's labels reach the indexer", () => {
  const wf = read(".github/workflows/devnet-bootstrap.yml");
  assert.match(wf, /workflow_dispatch:\n    inputs:\n      seed_markets:\n        description: [^\n]+\n        type: boolean\n        default: false/);
  assert.match(wf, /SEED_MARKETS: \$\{\{ inputs\.seed_markets && 'true' \|\| 'false' \}\}/);
  assert.match(wf, /if \[ "\$SEED_MARKETS" = true \]; then node src\/devnet\/bootstrap-devnet\.ts --seed-markets; else node src\/devnet\/bootstrap-devnet\.ts; fi/);
  const src = read("services/indexer/src/devnet/bootstrap-devnet.ts");
  assert.match(src, /seedMarkets: args\.includes\("--seed-markets"\), seedResolvers: args\.includes\("--seed-resolvers"\)/);
  assert.match(src, /ks\.get\(name\)/, "resolver keys go to the ops key dir");
  assert.match(read("scripts/chain/ops-keys.sh"), /\*\.json\) echo ops;;/, "resolver-play-*.json lands in ops-keys.enc");
  const meta = read("deploy/indexer/seed-meta.mjs");
  assert.match(meta, /items\.push\(\{ kind: "market", id: m\.link, data: \{ slug: m\.slug, question: m\.question, \.\.\.rule, \.\.\.\(m\.hidden === true \? \{ hidden: true \} : \{\}\) \} \}\)/);
  // a retired perp still on chain is hidden from the catalog; a delisted one is gone already
  assert.match(meta, /p\.hidden === true && p\.delisted !== true/);
  assert.match(meta, /items\.push\(\{ kind: "perp", id: p\.address, data: \{ hidden: true \} \}\)/);
});

test("the seeded house market's rule reaches the house runner: bootstrap.json -> ship.sh -> remote-setup.sh -> compose", () => {
  const ship = read("deploy/indexer/ship.sh");
  assert.ok(ship.includes(`HOUSE_MARKET_RULES=$(jq -r '[(.seeded.markets // [.seeded.market // empty])[] | select(.rule.id != null) | "\\(.link):\\(.rule.id)"] | join(",")' devnet/bootstrap.json)`), "every seeded market's rule, older single-market records too");
  assert.match(ship, /HOUSE_MARKET_RULES=\$\(q "\$HOUSE_MARKET_RULES"\)/);
  const setup = read("deploy/indexer/remote-setup.sh");
  assert.match(setup, /for v in [^\n]*\bHOUSE_MARKET_RULES\b[^\n]*; do/, "checked for characters deploy/.env cannot hold");
  assert.match(setup, /echo "HOUSE_MARKET_RULES=\$\{HOUSE_MARKET_RULES:-\}"/);
  assert.match(compose, /\n      HOUSE_MARKET_RULES: \$\{HOUSE_MARKET_RULES:-\}\n/);
  const sd = JSON.parse(read("devnet/bootstrap.json")).seeded;
  for (const m of sd?.markets ?? (sd?.market ? [sd.market] : [])) assert.match(`${m.link}:${m.rule.id}`, /^[1-9A-HJ-NP-Za-km-z]{32,44}:[a-z0-9.-]{1,64}$/);
});

test("MediaMTX: pinned image, bounded memory, config mounted, publish auth asked of the proof worker, ports opened on the box only", () => {
  const svc = (text, name) => { const i = text.indexOf(`\n  ${name}:`); const rest = text.slice(i + 1); const k = rest.slice(1).search(/\n  [a-z][\w-]*:/m); return k < 0 ? rest : rest.slice(0, k + 2); };
  const m = svc(compose, "mediamtx");
  // the -ffmpeg variant (Alpine + FFmpeg) of an exact version: a phone's Opus audio is re-encoded to AAC inside the container
  assert.match(m, /image: bluenviron\/mediamtx:\d+\.\d+\.\d+-ffmpeg\n/, "pinned to an exact version, FFmpeg variant");
  assert.match(m, /mem_limit: 896m/);
  assert.match(m, /cpus: 1\.0/);
  // an init as PID 1 reaps the transcode scripts' children; threads and processes are bounded
  assert.match(m, /\n    init: true\n/);
  assert.match(m, /\n    pids_limit: \d+\n/);
  assert.match(m, /- \.\/mediamtx\.yml:\/mediamtx\.yml:ro/);
  assert.match(m, /- \.\/mediamtx-aac\.sh:\/onair\/mediamtx-aac\.sh:ro/);
  assert.match(m, /ONAIR_TRANSCODER_PASS: \$\{MEDIAMTX_TRANSCODER_PASS:-\}/);
  // MediaMTX reads MTX_* as config overrides: the transcoder's password must not be one
  assert.doesNotMatch(m, /^\s+MTX_[A-Z_]*PASS\w*:/m);
  assert.match(m, /"\$\{MEDIAMTX_RTMP_BIND:-127\.0\.0\.1\}:\$\{MEDIAMTX_RTMP_PORT:-1963\}:1935"/);
  assert.match(m, /8189:8189\/udp/);
  // unset MEDIAMTX_ICE_PUBLISH keeps the loopback default; the box sets it empty to publish ICE on IPv4 and IPv6 and announces both addresses
  assert.match(m, /"\$\{MEDIAMTX_ICE_PUBLISH-\$\{MEDIAMTX_ICE_BIND:-127\.0\.0\.1\}:\}8189:8189\/udp"/);
  const setup = read("deploy/indexer/remote-setup.sh");
  assert.match(setup, /echo "MEDIAMTX_ICE_PUBLISH="/);
  assert.match(setup, /echo "MEDIAMTX_PUBLIC_HOST=\$IP\$\{IP6:\+,\$IP6\}"/);
  assert.match(m, /8189:8189\/tcp/);
  assert.match(m, /MTX_WEBRTCADDITIONALHOSTS: \$\{MEDIAMTX_PUBLIC_HOST:-127\.0\.0\.1\}/);
  const cfg = read("deploy/mediamtx.yml");
  assert.match(cfg, /^authMethod: http$/m);
  assert.match(cfg, /^authHTTPAddress: http:\/\/proof-worker:8791\/mediamtx\/auth$/m);
  assert.match(cfg, /^hlsVariant: fmp4$/m);
  assert.match(cfg, /^hlsSegmentDuration: 2s$/m);
  assert.match(cfg, /^webrtcLocalTCPAddress: :8189$/m);
  assert.match(cfg, /^rtmpAddress: :1935$/m);
  assert.match(cfg, /^rtspAddress: :8554$/m);
  assert.ok(!/all_others/.test(cfg.replace(/#.*$/gm, "")), "only base58 paths exist");
  // two paths per stream: the viewers' <address> (OBS, the transcoder) and the phone's src/<address>, whose runOnReady is the AAC transcode
  const paths = cfg.slice(cfg.indexOf("\npaths:\n")).replace(/^\s*#.*\n/gm, "");
  assert.equal(paths, [
    "\npaths:",
    '  "~^[1-9A-HJ-NP-Za-km-z]{32,44}$":',
    "    source: publisher",
    '  "~^src/([1-9A-HJ-NP-Za-km-z]{32,44})$":',
    "    source: publisher",
    "    runOnReady: sh /onair/mediamtx-aac.sh",
    "    runOnReadyRestart: yes",
    "",
  ].join("\n"));
  assert.doesNotMatch(cfg.replace(/#.*$/gm, ""), /runOnReady: [^\n]*(PASS|transcoder:)/, "no password in the config");
  // the transcode script: video copied, audio to AAC, published to G1 over loopback RTSP as transcoder, its password blanked in the log
  const aac = read("deploy/mediamtx-aac.sh");
  assert.match(aac, /-c:v copy -c:a aac -b:a 96k/);
  // a stalled RTSP read ends FFmpeg after 10 s
  assert.match(aac, /-rtsp_transport tcp -timeout 10000000 -i "rtsp:\/\/127\.0\.0\.1:\$port\/\$src"/);
  assert.match(aac, /"rtsp:\/\/transcoder:\$pass@127\.0\.0\.1:\$port\/\$addr"/);
  assert.match(aac, /-loglevel warning/);
  // POSIX sh only: the log filter is sed (the password is letters and digits), it keeps a last line without a newline, the traps come first
  assert.match(aac, /while IFS= read -r line \|\| \[ -n "\$line" \]; do printf '%s\\n' "\$line" \| sed "s\/\$pass\/\*\*\*\/g" >&2; done/);
  assert.doesNotMatch(aac, /\$\{\w+\/\//, "no bash-only ${var//...} substitution");
  assert.match(aac, /case "\$pass" in \*\[!0-9A-Za-z\]\*/, "the password is checked to be letters and digits before it becomes a sed pattern");
  assert.match(aac, /trap 'rm -rf "\$dir"' EXIT/);
  assert.ok(aac.indexOf("trap 'stop=1;") > 0 && aac.indexOf("trap 'stop=1;") < aac.indexOf("\nffmpeg "), "the signal trap is set before ffmpeg starts");
  assert.match(aac, /\[ "\$src" != "src\/\$addr" \]/);
  assert.doesNotMatch(aac, /echo[^\n]*\$pass/, "the password is never echoed");
  // reads are public and never asked (HLS plays through a proof worker restart); the control API is asked (the worker allows only itself)
  const excl = /^authHTTPExclude:\n((?:  - .*\n)+)/m.exec(cfg)?.[1] ?? "";
  assert.match(excl, /^  - action: read$/m);
  assert.doesNotMatch(excl, /action: api/, "the control API must go through the auth hook");
  assert.match(cfg, /^pathDefaults:\n(?:  .*\n)*  maxReaders: [1-9]\d*$/m, "public reads are capped per path");
  // one place sets the announced WebRTC host: the base compose file
  assert.doesNotMatch(read("deploy/indexer/compose.box.yml"), /MTX_WEBRTCADDITIONALHOSTS/);
  const pw = svc(compose, "proof-worker");
  for (const v of ["PROOF_MEDIAMTX_RTSP", "PROOF_MEDIAMTX_API", "PROOF_MEDIAMTX_API_PASS", "PROOF_PUBLIC_RTMP", "PROOF_PUBLIC_WHIP", "PROOF_PUBLIC_HLS"]) assert.ok(pw.includes(`${v}: \${${v}:-}`), `${v} reaches the proof worker`);
  // one .env value is the transcoder's password on both sides
  assert.ok(pw.includes("PROOF_MEDIAMTX_TRANSCODER_PASS: ${MEDIAMTX_TRANSCODER_PASS:-}"), "the transcoder password reaches the proof worker");
  // the cap on live phones (one AAC FFmpeg each), sized to the mediamtx mem_limit
  assert.ok(pw.includes("PROOF_MAX_LIVE_WHIP: ${PROOF_MAX_LIVE_WHIP:-10}"));
  assert.match(envExample, /^PROOF_MAX_LIVE_WHIP=10$/m);
  assert.match(envExample, /^MEDIAMTX_TRANSCODER_PASS=$/m);
  const sh = read("deploy/indexer/remote-setup.sh");
  assert.match(sh, /ufw allow 8189\/udp/);
  assert.match(sh, /ufw allow 8189\/tcp/);
  assert.match(sh, /ufw allow 1955:1962\/tcp/);
  assert.match(sh, /echo "PROOF_MEDIAMTX_RTSP=rtsp:\/\/mediamtx:8554"/);
  assert.match(sh, /echo "MEDIAMTX_RTMP_PORT=1955"/);
  // the proof worker's own Studio range moves off 1955 so MediaMTX can publish it
  assert.match(sh, /echo "PROOF_STUDIO_RTMP_BIND=127\.0\.0\.1"/);
  assert.match(sh, /echo "PROOF_STUDIO_RTMP_HOST_PORTS=21955-21962"/);
  // the API password is generated once into the box's secrets (which become .env) and never echoed on its own
  assert.match(sh, /grep -q '\^PROOF_MEDIAMTX_API_PASS=' "\$SECRETS" \|\| echo "PROOF_MEDIAMTX_API_PASS=\$\(openssl rand -hex 32\)" >> "\$SECRETS"/);
  assert.equal((sh.match(/PROOF_MEDIAMTX_API_PASS/g) ?? []).length, 3, "only the generation line (and its comment) names it");
  // so is the transcoder's password
  assert.match(sh, /grep -q '\^MEDIAMTX_TRANSCODER_PASS=' "\$SECRETS" \|\| echo "MEDIAMTX_TRANSCODER_PASS=\$\(openssl rand -hex 32\)" >> "\$SECRETS"/);
  assert.equal((sh.match(/MEDIAMTX_TRANSCODER_PASS/g) ?? []).length, 3, "only the generation line (and its comment) names it");
  // an old box's proof worker holds 1955: it is stopped before MediaMTX is recreated on that port
  const up = sh.indexOf("dc up -d --force-recreate --no-deps mediamtx");
  const stop = sh.lastIndexOf("dc stop proof-worker", up);
  assert.ok(up > 0 && stop > 0 && !/\n\s*dc (up|run|start)\b/.test(sh.slice(stop, up)), "dc stop proof-worker runs right before MediaMTX is brought up");
  assert.ok(sh.indexOf("dc up -d --build --force-recreate --no-deps proof-worker") > up, "the worker comes back after MediaMTX");
  // no IPv4 address, no deploy: OBS and WebRTC would otherwise get an unusable address
  const ip = sh.indexOf("IP=$(curl -4");
  assert.ok(ip > 0 && sh.indexOf("[[ $IP =~ ^([0-9]{1,3}\\.){3}[0-9]{1,3}$ ]] || {", ip) > ip, "the detected address is checked to be IPv4");
  const box = read("deploy/indexer/compose.box.yml");
  assert.match(box, /proof-worker:\n(?:    #.*\n)*    depends_on:\n      mediamtx:/);
});

test("indexer-deploy: before any SSH, the deployed domain's coin metadata base must equal VITE_COIN_URI_BASE in .env.devnet (the snippet itself is run)", () => {
  const wf = read(".github/workflows/indexer-deploy.yml");
  const name = "- name: Check the coin metadata base against the deployed domain";
  const at = wf.indexOf(name);
  assert.ok(at > 0, "the check exists");
  for (const ssh of ["ssh-keyscan -T", "ssh $SSH_OPTS", "deploy/indexer/ship.sh \"$HOST\""]) assert.ok(at < wf.indexOf(ssh), `the check runs before ${ssh}`);
  // the same default domain as the ship step
  assert.ok(wf.includes('export ONAIR_DOMAIN="${ONAIR_DOMAIN:-${HOST//./-}.sslip.io}"'));
  const start = wf.indexOf("          set -euo pipefail\n", at);
  const end = wf.indexOf("\n      - name:", start);
  const snippet = wf.slice(start, end).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  const run = (env, cwd = ROOT) => {
    try { return { ok: true, out: String(execFileSync("bash", ["-c", snippet], { cwd, env: { PATH: process.env.PATH, ...env }, stdio: "pipe" })) }; }
    catch (e) { return { ok: false, out: String(e.stdout ?? "") + String(e.stderr ?? "") }; }
  };
  const base = /^VITE_COIN_URI_BASE=https:\/\/([^\s/]+)\/api\/v1\/coin-meta$/m.exec(read(".env.devnet"));
  assert.ok(base, "VITE_COIN_URI_BASE is https://<box>/api/v1/coin-meta");
  const domain = base[1];
  // the committed .env.devnet and the default box agree (the sslip.io name of the host input's default)
  const def = /host:\n        description: [^\n]*\n        default: (\S+)/.exec(wf)?.[1];
  assert.equal(`${def.replaceAll(".", "-")}.sslip.io`, domain, "the default host input deploys the box .env.devnet names");
  assert.equal(run({ HOST: def }).ok, true);
  assert.equal(run({ HOST: "1.2.3.4", ONAIR_DOMAIN: domain }).ok, true, "an explicit INDEXER_DOMAIN wins over the host");
  const other = run({ HOST: "1.2.3.4" });
  assert.equal(other.ok, false, "another host with no domain: refused");
  assert.match(other.out, /::error::VITE_COIN_URI_BASE in \.env\.devnet is 'https:\/\/[^']+', but this run deploys the box as 1-2-3-4\.sslip\.io/);
  assert.equal(run({ HOST: def, ONAIR_DOMAIN: "onair.example.com" }).ok, false, "a domain .env.devnet does not name: refused");
  const empty = mkdtempSync(join(tmpdir(), "envdevnet-"));
  writeFileSync(join(empty, ".env.devnet"), "VITE_DATA=solana\n");
  assert.match(run({ HOST: def }, empty).out, /is 'unset'/);
});
