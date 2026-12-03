// deploy/indexer/stage-keys.mjs: lays out the service keys for the devnet box and refuses any key that is not the one
// devnet/bootstrap.json records. Throwaway keys only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const SCRIPT = new URL("../indexer/stage-keys.mjs", import.meta.url).pathname;
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (b) => { let n = 0n; for (const x of b) n = n * 256n + BigInt(x); let s = ""; while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; } for (const x of b) { if (x !== 0) break; s = "1" + s; } return s; };
const kp = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return [...Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url"), ...Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url")];
};
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "stage-keys-"));
  mkdirSync(join(dir, "ops"));
  const bootstrap = {};
  const keys = {};
  for (const [file, field] of [["keeper", "keeper"], ["settler", "settler"], ["houseFeed", "houseFeed"], ["screening", "screening"], ["verdict", "verdictKey"], ["house", "house"]]) {
    const k = kp(); keys[file] = k;
    writeFileSync(join(dir, "ops", `${file}.json`), JSON.stringify(k));
    bootstrap[field] = b58(k.slice(32));
  }
  writeFileSync(join(dir, "bootstrap.json"), JSON.stringify(bootstrap));
  return { dir, bootstrap, keys };
}
const run = (dir, env = {}) => spawnSync(process.execPath, [SCRIPT, join(dir, "ops"), join(dir, "bootstrap.json"), join(dir, "out")], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });

test("lays out each service's keys, mode 600, feed key as a 32-byte hex seed", () => {
  const { dir, keys } = fixture();
  try {
    const r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    const out = join(dir, "out");
    assert.deepEqual(JSON.parse(readFileSync(join(out, "house/house-keeper.json"), "utf8")), keys.keeper);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "keeper/keeper.json"), "utf8")), keys.keeper);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "settler/settler.json"), "utf8")), keys.settler);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "proof/payer.json"), "utf8")), keys.keeper);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "agents/screening.json"), "utf8")), keys.screening);
    assert.equal(readFileSync(join(out, "house/house-feed.hex"), "utf8"), Buffer.from(keys.houseFeed.slice(0, 32)).toString("hex"));
    assert.equal(statSync(join(out, "house/house-feed.hex")).mode & 0o777, 0o600);
    assert.ok(existsSync(join(out, "gateway")));
    assert.ok(!existsSync(join(out, "env/anthropic")), "no AI key file without ANTHROPIC_API_KEY");
    assert.ok(!r.stdout.includes(JSON.stringify(keys.keeper).slice(1, 20)), "no key material printed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stages the AI key only when given, and only a key-shaped value", () => {
  const { dir } = fixture();
  try {
    assert.equal(run(dir, { ANTHROPIC_API_KEY: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz" }).status, 0);
    assert.equal(readFileSync(join(dir, "out/env/anthropic"), "utf8"), "sk-ant-api03-abcdefghijklmnopqrstuvwxyz");
    rmSync(join(dir, "out"), { recursive: true });
    const bad = run(dir, { ANTHROPIC_API_KEY: "sk-ant-x\nINJECTED=1 abcdefghijklmnop" });
    assert.notEqual(bad.status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("refuses a key that is not the one bootstrap.json records", () => {
  const { dir, bootstrap } = fixture();
  try {
    writeFileSync(join(dir, "bootstrap.json"), JSON.stringify({ ...bootstrap, settler: "11111111111111111111111111111111" }));
    const r = run(dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /settler\.json is .* but devnet\/bootstrap\.json records settler/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("only indexer-deploy may read the site's AI key", async () => {
  const { readdirSync } = await import("node:fs");
  const dir = new URL("../../.github/workflows/", import.meta.url).pathname;
  const readers = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && /ONAIR_SITE_ANTHROPIC_KEY|ANTHROPIC_API_KEY\s*:\s*\$\{\{\s*secrets\./.test(readFileSync(join(dir, f), "utf8")));
  assert.deepEqual(readers, ["indexer-deploy.yml"], "the site's Anthropic key is for the box only: no CI, review or other workflow may reference it");
});
