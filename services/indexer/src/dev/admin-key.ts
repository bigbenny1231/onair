/**
 * Local stack helper: writes a fresh Solana keypair (JSON byte array, mode 0600) to the path given and prints its address.
 * scripts/dev/fullstack.sh runs it before the validator starts: the seven Onair programs are loaded as upgradeable with
 * this key as upgrade authority, and the bootstrap (BOOTSTRAP_ADMIN_KEYPAIR) uses it as the protocol admin, because the
 * init gates only accept the upgrade authority. Local test keys only; the file lives under target/.
 *   node src/dev/admin-key.ts <out.json>
 */
import { writeFileSync } from "node:fs";
import { generateKeyPairSigner } from "@solana/kit";
import { keypairJson } from "./bootstrap.ts";

const out = process.argv[2];
if (!out) throw new Error("usage: node src/dev/admin-key.ts <out.json>");
const k = await generateKeyPairSigner(true);
writeFileSync(out, JSON.stringify(await keypairJson(k)), { mode: 0o600 });
process.stdout.write(k.address);
