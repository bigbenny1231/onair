/**
 * The creator's signed scoreboard (Grade F cross-check feed, zero-residual round).
 *
 * A Bridge signs every game event with the creator's feed key (docs/build/BRIDGE_FEED.md). Two kinds carry a scoreboard:
 * Rocket League `match_end` (`score: [blue, orange]`) and CS2 `round_end` / `match_end` (`ct`, `t`). The relay hands the
 * indexer the latest such event at or before a settle (message + signature, exactly as the Bridge signed them). The indexer
 * parses the scoreboard OUT OF THE SIGNED MESSAGE itself (never from a field the relay wrote) and, when it serves the value,
 * verifies the signature under the key that signed the on-chain settle_feed (feed_sigs.feed_key, which onair_proof checked
 * against the creator's feed_key). Agents compare that value with the frame's scoreboard (crossCheckFeed).
 *
 * The event layout is the one in apps/bridge/src/protocol.ts (eventMessage); the relay selects with the same rules
 * (services/relay/src/feed-value.ts) and both are covered by tests on the same fixture.
 */
import { createPublicKey, verify as edVerify } from "node:crypto";
import { base58Decode } from "./chain/idl-codec.ts";

const EVENT_TAG = "ONAIR/BRIDGE/EVENT/v1";
const GAMES = ["lichess", "rocket-league", "cs2"] as const;
const KIND_NAMES: Record<number, string> = { 24: "match_end", 30: "round_start", 31: "round_end" };

export interface FeedScore {
  home: number;
  away: number;
  /** what home and away mean in this game: "blue-orange" (Rocket League) or "ct-t" (CS2) */
  label: string;
  game: string;
  kind: string;
  seq: number;
  atMs: number;
  /** a match that was abandoned still carries its last score, but it is no verdict-time final */
  abandoned: boolean;
}

/** Parses an event message (hex) into its fields and scoreboard, or null when it is not a well-formed score-bearing event. */
export function parseFeedEvent(messageHex: string): FeedScore | null {
  if (!/^[0-9a-f]+$/i.test(messageHex) || messageHex.length % 2 || messageHex.length > 16 * 1024) return null;
  const m = Buffer.from(messageHex, "hex");
  const tag = Buffer.from(EVENT_TAG, "utf8");
  if (m.length < tag.length + 16 + 8 + 8 + 1 + 1 + 32 + 2 || !m.subarray(0, tag.length).equals(tag)) return null;
  let o = tag.length + 16;
  const seq = m.readBigUInt64LE(o); o += 8;
  const atMs = m.readBigInt64LE(o); o += 8;
  const game = m[o++]!;
  const kindCode = m[o++]!;
  o += 32;
  const len = m.readUInt16LE(o); o += 2;
  if (o + len !== m.length) return null;
  const kind = KIND_NAMES[kindCode];
  const gameName = GAMES[game];
  if (!kind || !gameName || seq > BigInt(Number.MAX_SAFE_INTEGER) || atMs < 0n || atMs > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(m.subarray(o).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!p || typeof p !== "object") return null;
  const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v < 1000 ? v : null);
  let home: number | null = null;
  let away: number | null = null;
  let label = "";
  if (gameName === "rocket-league" && kind === "match_end" && Array.isArray(p.score) && p.score.length === 2) {
    home = int(p.score[0]); away = int(p.score[1]); label = "blue-orange";
  } else if (gameName === "cs2" && (kind === "round_end" || kind === "match_end")) {
    home = int(p.ct); away = int(p.t); label = "ct-t";
  }
  if (home === null || away === null) return null;
  return { home, away, label, game: gameName, kind, seq: Number(seq), atMs: Number(atMs), abandoned: p.abandoned === true };
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Ed25519 check of `sigHex` over `messageHex` under the base58 key; false on any malformed input. */
export function verifyFeedSig(feedKeyB58: string, messageHex: string, sigHex: string): boolean {
  try {
    const key = Buffer.from(base58Decode(feedKeyB58));
    if (key.length !== 32 || !/^[0-9a-f]{128}$/i.test(sigHex) || !/^[0-9a-f]+$/i.test(messageHex)) return false;
    const pub = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, key]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(messageHex, "hex"), pub, Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
}
