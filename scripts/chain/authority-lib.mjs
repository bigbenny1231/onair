// Pure checks for the upgrade-authority handover (P5-11, P5-12e). No network, no keys: addresses and CLI output in, a verdict out.
// Used by set-authority.sh and the devnet workflows; unit tested in authority-lib.test.mjs and against a real validator by
// test-set-authority.sh.

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Decodes base58; null on any character outside the alphabet. */
export function base58Decode(s) {
  if (typeof s !== "string" || !s) return null;
  let n = 0n;
  for (const ch of s) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) return null;
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) { bytes.push(Number(n & 0xffn)); n >>= 8n; }
  for (const ch of s) { if (ch === "1") bytes.push(0); else break; }
  return Uint8Array.from(bytes.reverse());
}

/** True for a base58 string that decodes to exactly 32 bytes (a Solana address). */
export function isAddress(s) {
  const b = base58Decode(s);
  return !!b && b.length === 32;
}

const SYSTEM = "11111111111111111111111111111111";

/**
 * The upgrade authority out of `solana program show <id> --output json`. Fails closed: anything but a valid address in the
 * `authority` field (no field, "none" for an immutable program, a name, an empty string, bad JSON) is an error, never a guess.
 * Returns { authority } or { error }.
 */
export function parseProgramAuthority(text) {
  let j;
  try { j = JSON.parse(text); } catch { return { error: "program show output is not JSON" }; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { error: "program show output is not an object" };
  if (!("authority" in j)) return { error: 'program show output has no "authority" field' };
  const a = j.authority;
  if (typeof a !== "string" || !a.trim()) return { error: "authority is empty" };
  if (a === "none" || a === "None") return { error: "the program is immutable (authority: none)" };
  if (!isAddress(a)) return { error: `authority "${a.slice(0, 60)}" is not an address` };
  return { authority: a };
}

/**
 * Whether `next` may become the upgrade authority of the programs now held by `current`. The handover is one-way and the
 * hot key can no longer fix a wrong address, so every doubtful input is refused.
 * `programIds` are the ids being handed over; `forbidden` extra addresses that must never receive it.
 */
export function checkNewAuthority({ next, current, programIds = [], forbidden = [] }) {
  const errs = [];
  if (!isAddress(next)) errs.push("the new authority is not a valid base58 address of 32 bytes");
  if (next === SYSTEM) errs.push("the new authority is the System program address (nobody can sign for it: the programs would be stuck)");
  if (next === current) errs.push("the new authority is the current authority (nothing to hand over)");
  if (programIds.includes(next)) errs.push("the new authority is one of the programs themselves");
  if (forbidden.includes(next)) errs.push("the new authority is an address that must not hold the authority");
  return errs;
}

/** What a dry run prints: one line per program with where its authority stands. */
export function planTransfer({ programs, current, next, shows }) {
  return programs.map((p) => {
    const r = parseProgramAuthority(shows[p.name] ?? "");
    if (r.error) return { name: p.name, id: p.id, ok: false, why: r.error };
    if (r.authority === next) return { name: p.name, id: p.id, ok: true, state: "already", authority: r.authority };
    if (r.authority !== current) return { name: p.name, id: p.id, ok: false, why: `authority is ${r.authority}, not the current ${current}` };
    return { name: p.name, id: p.id, ok: true, state: "pending", authority: r.authority };
  });
}
