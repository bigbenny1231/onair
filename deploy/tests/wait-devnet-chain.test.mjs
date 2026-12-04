// scripts/ci/wait-devnet-chain.sh: one serialized order (run id), no deadlock when two chain workflows start together, and fail closed when GitHub
// cannot be asked. `gh` is a fake on PATH that serves a JSON list per workflow (or fails).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts/ci/wait-devnet-chain.sh");
const CHAIN = ["devnet-deploy.yml", "devnet-bootstrap.yml", "devnet-authority.yml"];
const WF = [...CHAIN, "devnet-topup.yml"];

function world(runs) {
  const dir = mkdtempSync(join(tmpdir(), "wait-chain-"));
  for (const w of WF) writeFileSync(join(dir, w), typeof runs[w] === "string" ? runs[w] : JSON.stringify(runs[w] ?? []));
  const gh = join(dir, "gh");
  // gh run list --repo R --workflow W --limit N --json ...
  writeFileSync(gh, `#!/usr/bin/env bash\nw=""; while [ $# -gt 0 ]; do [ "$1" = "--workflow" ] && w="$2"; shift; done\nf="${dir}/$w"\n[ -f "$f.fail" ] && exit 1\ncat "$f"\n`);
  chmodSync(gh, 0o755);
  for (const w of WF) if (runs[w] === "FAIL") writeFileSync(join(dir, `${w}.fail`), "");
  return dir;
}
const run = (dir, me, id, extra = {}) => spawnSync("bash", [SCRIPT, me], { encoding: "utf8", timeout: 20_000, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_RUN_ID: String(id), GITHUB_REPOSITORY: "o/r", WAIT_MINUTES: "0", POLL_SECONDS: "1", ...extra } });

test("nothing older and unfinished: starts", () => {
  const d = world({ "devnet-bootstrap.yml": [{ databaseId: 5, status: "completed" }, { databaseId: 99, status: "in_progress" }] }); // a NEWER run does not hold this one
  const r = run(d, "devnet-deploy.yml", 50);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("two chain workflows started together do not deadlock: the older runs, the newer waits for it only", () => {
  const both = { "devnet-deploy.yml": [{ databaseId: 100, status: "in_progress" }], "devnet-bootstrap.yml": [{ databaseId: 101, status: "in_progress" }] };
  const d = world(both);
  assert.equal(run(d, "devnet-deploy.yml", 100).status, 0, "the older (smaller id) does not wait for the newer");
  const newer = run(d, "devnet-bootstrap.yml", 101);
  assert.equal(newer.status, 1, "the newer waits for the older, and with WAIT_MINUTES=0 fails visibly");
  assert.match(newer.stdout, /older runs of: devnet-deploy\.yml/);
});

test("queued, waiting and pending older runs count, a completed one does not", () => {
  for (const status of ["queued", "waiting", "pending", "requested", "in_progress"]) {
    const d = world({ "devnet-authority.yml": [{ databaseId: 7, status }] });
    assert.equal(run(d, "devnet-deploy.yml", 50).status, 1, status);
  }
  const d = world({ "devnet-authority.yml": [{ databaseId: 7, status: "completed" }] });
  assert.equal(run(d, "devnet-deploy.yml", 50).status, 0);
});

test("a failed or unparseable gh call is UNKNOWN and treated as busy (fail closed), never as nothing running", () => {
  const failing = world({ "devnet-bootstrap.yml": "FAIL" });
  const f = run(failing, "devnet-deploy.yml", 50);
  assert.equal(f.status, 1);
  assert.match(f.stdout + f.stderr, /could not be asked about: devnet-bootstrap\.yml/);
  const garbage = world({ "devnet-bootstrap.yml": "<html>rate limited</html>" });
  assert.equal(run(garbage, "devnet-deploy.yml", 50).status, 1);
  const notList = world({ "devnet-bootstrap.yml": '{"message":"API rate limit exceeded"}' });
  assert.equal(run(notList, "devnet-deploy.yml", 50).status, 1);
});

test("it keeps waiting while the older run finishes, then starts", () => {
  const d = world({ "devnet-bootstrap.yml": [{ databaseId: 3, status: "in_progress" }] });
  // flip the fake world to "completed" shortly after the script starts polling
  const flip = spawnSync("bash", ["-c", `(sleep 2; echo '[{"databaseId":3,"status":"completed"}]' > ${d}/devnet-bootstrap.yml) & bash ${SCRIPT} devnet-deploy.yml`], { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${d}:${process.env.PATH}`, GITHUB_RUN_ID: "50", GITHUB_REPOSITORY: "o/r", WAIT_MINUTES: "1", POLL_SECONDS: "1" } });
  assert.equal(flip.status, 0, flip.stdout + flip.stderr);
  assert.match(flip.stdout, /waiting for older runs/);
});

test("without a run id the order cannot be decided: it fails", () => {
  const d = world({});
  const r = spawnSync("bash", [SCRIPT, "devnet-deploy.yml"], { encoding: "utf8", env: { ...process.env, PATH: `${d}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "" } });
  assert.notEqual(r.status, 0);
});

test("devnet-topup (not a chain workflow itself) waits for older runs of all three chain workflows", () => {
  for (const w of CHAIN) {
    const d = world({ [w]: [{ databaseId: 7, status: "in_progress" }] });
    assert.equal(run(d, "devnet-topup.yml", 50).status, 1, w);
  }
  assert.equal(run(world({}), "devnet-topup.yml", 50).status, 0);
});

test("a chain workflow waits for an older, unfinished devnet-topup run (it spends the same deployer's SOL), not for a newer or finished one", () => {
  for (const me of CHAIN) {
    const older = run(world({ "devnet-topup.yml": [{ databaseId: 7, status: "in_progress" }] }), me, 50);
    assert.equal(older.status, 1, me);
    assert.match(older.stdout, /older runs of: devnet-topup\.yml/);
    assert.equal(run(world({ "devnet-topup.yml": [{ databaseId: 99, status: "in_progress" }, { databaseId: 7, status: "completed" }] }), me, 50).status, 0, me);
  }
  // a top-up never waits for itself (its own concurrency group orders its runs)
  assert.equal(run(world({ "devnet-topup.yml": [{ databaseId: 7, status: "in_progress" }] }), "devnet-topup.yml", 50).status, 0);
});
