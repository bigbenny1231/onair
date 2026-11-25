import type { Mode, PerkTier } from "@/data/types";
import { GRADUATION_M, GRADUATION_PTS, GRADUATION_SOL } from "@/data/math";

/** Pure helpers for the Show Coin launch wizard and perk editor. No React and no data layer imports. */

const VOWELS = /[AEIOU]/g;

/** A ticker from a creator's name: uppercase letters and digits, 3 to 8 characters. Vowels are dropped only when the name is longer than 8. */
export function suggestTicker(name: string): string {
  const s = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (s.length <= 8) return s;
  return (s[0] + s.slice(1).replace(VOWELS, "")).slice(0, 8);
}

export interface CoinDraft { sym: string; name: string; pitch: string }
export type CoinErrors = Partial<Record<keyof CoinDraft, string>>;

/** Checks the ticker, name and pitch of a coin before it is screened. `existing` are the tickers already taken. */
export function validateCoin(d: CoinDraft, existing: string[]): CoinErrors {
  const e: CoinErrors = {};
  if (!/^[A-Z0-9]{3,8}$/.test(d.sym)) e.sym = "Use 3 to 8 letters or digits";
  else if (existing.includes(d.sym)) e.sym = `$${d.sym} is already taken`;
  const name = d.name.trim();
  if (name.length < 2 || name.length > 32) e.name = "Use 2 to 32 characters";
  const pitch = d.pitch.trim();
  if (pitch.length < 8 || pitch.length > 80) e.pitch = "Use 8 to 80 characters";
  return e;
}

function formatInt(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** The curve and graduation line shown beside the wizard and in the manager. Play shows points, real shows SOL. */
export function launchFacts(mode: Mode): { curve: string; graduation: string } {
  const graduation = mode === "play"
    ? `${GRADUATION_M}M tokens · ${formatInt(GRADUATION_PTS)} pts`
    : `${GRADUATION_M}M tokens · ${GRADUATION_SOL} SOL`;
  return { curve: "p = 1e-8 x s^1.6", graduation };
}

/** Both graduation prices at once, for the manager's Graduation line. */
export function graduationLine(): string {
  return `${GRADUATION_M}M tokens · ${GRADUATION_SOL} SOL / ${formatInt(GRADUATION_PTS)} pts`;
}

export const MAX_PERKS = 6;

/** Checks one perk against the other perks on the coin (the perk being edited is left out of `others`). Returns the first problem, or undefined. */
export function validatePerk(p: PerkTier, others: PerkTier[]): string | undefined {
  const name = p.name.trim();
  if (name.length < 2 || name.length > 24) return "Perk name must be 2 to 24 characters";
  if (p.desc.length > 80) return "Description must be 80 characters or fewer";
  if (!(p.hold > 0)) return "Holder level must be more than 0";
  if (others.some((o) => o.hold === p.hold)) return "Another level already uses this holder amount";
  if (others.length >= MAX_PERKS) return `A coin has at most ${MAX_PERKS} perks`;
  return undefined;
}

/** A copy of the perks, lowest holder level first. */
export function sortPerks(perks: PerkTier[]): PerkTier[] {
  return [...perks].sort((a, b) => a.hold - b.hold);
}
