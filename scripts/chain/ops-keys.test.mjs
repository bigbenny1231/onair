// node --test scripts/chain/ops-keys.test.mjs  (CI job scripts-chain). Dummy files and dummy passphrases only: no real key is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "ops-keys.sh");
const PASS = { DEVNET_KEY_PASSPHRASE: "passphrase-ops-0001", DEVNET_VAULT_PASSPHRASE_ORACLE: "passphrase-oracle-02", DEVNET_VAULT_PASSPHRASE_TEMPO: "passphrase-tempo-0003", DEVNET_VAULT_PASSPHRASE_SENTINEL: "passphrase-sentinel-4", DEVNET_VAULT_PASSPHRASE_HERALD: "passphrase-herald-005" };
const FILES = ["keeper", "verdict", "house", "houseFeed", "settler", "screening", "feeRecipient0", "dbcConfigPlay", "vault_oracle_0", "vault_oracle_1", "vault_tempo_0", "vault_sentinel_0", "vault_herald_0"];

function setup() {
  const root = mkdtempSync(join(tmpdir(), "opskeys-"));
  const dev = join(root, "devnet"), keys = join(root, "keys"), out = join(root, "out");
  for (const d of [dev, keys, out]) mkdirSync(d);
  for (const f of FILES) writeFileSync(join(keys, `${f}.json`), JSON.stringify(Array.from({ length: 8 }, (_, i) => (f.length * 7 + i) % 256)));
  const run = (args, env = PASS) => spawnSync("bash", [SCRIPT, ...args], { env: { PATH: process.env.PATH, DEVNET_DIR: dev, ...env }, encoding: "utf8" });
  return { root, dev, keys, out, run };
}

test("encrypt makes one archive per group, decrypt brings every file back", () => {
  const t = setup();
  try {
    const e = t.run(["encrypt", t.keys]);
    assert.equal(e.status, 0, e.stderr);
    assert.deepEqual(readdirSync(t.dev).sort(), ["ops-keys-vault-herald.enc", "ops-keys-vault-oracle.enc", "ops-keys-vault-sentinel.enc", "ops-keys-vault-tempo.enc", "ops-keys.enc"]);
    const d = t.run(["decrypt", t.out]);
    assert.equal(d.status, 0, d.stderr);
    assert.deepEqual(readdirSync(t.out).sort(), FILES.map((f) => `${f}.json`).sort());
    for (const f of FILES) assert.equal(readFileSync(join(t.out, `${f}.json`), "utf8"), readFileSync(join(t.keys, `${f}.json`), "utf8"));
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

test("an archive opens only with its own passphrase, and the ops archive holds no vault signer", () => {
  const t = setup();
  try {
    assert.equal(t.run(["encrypt", t.keys]).status, 0);
    // only the ops passphrase: the vault archives cannot be read
    const only = t.run(["decrypt", t.out], { DEVNET_KEY_PASSPHRASE: PASS.DEVNET_KEY_PASSPHRASE });
    assert.notEqual(only.status, 0);
    assert.match(only.stderr, /DEVNET_VAULT_PASSPHRASE_/);
    // the ops archive alone lists no vault_* file
    const list = execFileSync("bash", ["-c", `openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:P -in ${t.dev}/ops-keys.enc | tar -t`], { env: { PATH: process.env.PATH, P: PASS.DEVNET_KEY_PASSPHRASE }, encoding: "utf8" });
    assert.ok(!list.includes("vault_"), list);
    assert.ok(list.includes("keeper.json") && list.includes("screening.json"));
    // a wrong passphrase for a vault archive fails
    const wrong = t.run(["decrypt", t.out], { ...PASS, DEVNET_VAULT_PASSPHRASE_ORACLE: "not-the-passphrase-1" });
    assert.notEqual(wrong.status, 0);
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

test("refuses a missing, short or shared passphrase", () => {
  const t = setup();
  try {
    const { DEVNET_VAULT_PASSPHRASE_TEMPO: _t, ...missing } = PASS;
    assert.match(t.run(["encrypt", t.keys], missing).stderr, /DEVNET_VAULT_PASSPHRASE_TEMPO is not set/);
    assert.match(t.run(["encrypt", t.keys], { ...PASS, DEVNET_VAULT_PASSPHRASE_TEMPO: "short" }).stderr, /shorter than 12/);
    assert.match(t.run(["encrypt", t.keys], { ...PASS, DEVNET_VAULT_PASSPHRASE_TEMPO: PASS.DEVNET_KEY_PASSPHRASE }).stderr, /share a passphrase/);
    assert.deepEqual(readdirSync(t.dev), []); // nothing was written by a refused run
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

test("a legacy single archive (vault keys inside) decrypts, and the next encrypt splits it", () => {
  const t = setup();
  try {
    // build the legacy archive: everything under the ops passphrase
    execFileSync("bash", ["-c", `tar -C ${t.keys} -cf - . | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:P -out ${t.dev}/ops-keys.enc`], { env: { PATH: process.env.PATH, P: PASS.DEVNET_KEY_PASSPHRASE } });
    const only = { DEVNET_KEY_PASSPHRASE: PASS.DEVNET_KEY_PASSPHRASE };
    assert.equal(t.run(["decrypt", t.out], only).status, 0);
    assert.equal(readdirSync(t.out).length, FILES.length);
    assert.equal(t.run(["encrypt", t.out], PASS).status, 0);
    const list = execFileSync("bash", ["-c", `openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass env:P -in ${t.dev}/ops-keys.enc | tar -t`], { env: { PATH: process.env.PATH, P: PASS.DEVNET_KEY_PASSPHRASE }, encoding: "utf8" });
    assert.ok(!list.includes("vault_"), "the vault keys moved out of the ops archive");
    assert.ok(readdirSync(t.dev).includes("ops-keys-vault-oracle.enc"));
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});
