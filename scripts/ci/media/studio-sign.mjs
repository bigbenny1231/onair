#!/usr/bin/env node
// Media rehearsal helper (no dependencies): a throwaway Ed25519 "creator wallet" that signs Studio requests exactly as the web app does
// (services/proof-worker/src/studio.ts: { domain: "onair-studio-v1", action, authority, ts, aud?, payload }, signature = 128 hex chars).
//   node studio-sign.mjs keygen <pemfile>                          writes a fresh PKCS#8 key, prints its base58 address
//   node studio-sign.mjs sign <pemfile> <action> <payload-json> [aud]  prints the signed request body { message, signature }
//   node studio-sign.mjs addr                                      prints a random base58 32-byte address (a stand-in stream address)
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = "1" + out; }
  return out;
}
const addressOf = (priv) => b58(Buffer.from(createPublicKey(priv).export({ format: "jwk" }).x, "base64url"));

const [cmd, ...a] = process.argv.slice(2);
if (cmd === "keygen") {
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(a[0], privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  console.log(addressOf(privateKey));
} else if (cmd === "sign") {
  const priv = createPrivateKey(readFileSync(a[0]));
  const msg = { domain: "onair-studio-v1", action: a[1], authority: addressOf(priv), ts: Math.floor(Date.now() / 1000), payload: JSON.parse(a[2] ?? "{}") };
  if (a[3]) msg.aud = a[3];
  const message = JSON.stringify(msg);
  console.log(JSON.stringify({ message, signature: sign(null, Buffer.from(message), priv).toString("hex") }));
} else if (cmd === "addr") {
  let x;
  do x = b58(randomBytes(32)); while (x.length < 43); // keep it the usual length of a Solana address
  console.log(x);
} else {
  console.error("usage: studio-sign.mjs keygen <pem> | sign <pem> <action> <payload-json> [aud] | addr");
  process.exit(2);
}
