/**
 * Creator profile and Show Coin perk storage for VITE_DATA=solana. A profile is metadata only: the chain's creator account (registerCreator)
 * stays the one-per-wallet identity. Profiles and perk lists live in browser storage (injectable, so tests run in node). A handle registry
 * next to them stops a second wallet on the same browser taking a handle another wallet holds. Nothing here is sent to a server.
 */
import type { CreatorProfile, PerkTier } from "../types";

export type ProfileStorage = Pick<Storage, "getItem" | "setItem">;

export const PROFILE_KEY = (wallet: string) => `onair.creator.v1:${wallet}`;
export const HANDLES_KEY = "onair.creator.handles.v1";
export const PERKS_KEY = (sym: string) => `onair.coin.perks.v1:${sym}`;
export const MAX_PERKS = 6;

/** The browser's localStorage, or null where storage is missing or blocked. */
export function browserStorage(): ProfileStorage | null {
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
}

function readJson<T>(s: ProfileStorage | null | undefined, key: string): T | undefined {
  try {
    const raw = s?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : undefined;
  } catch { return undefined; }
}

function writeJson(s: ProfileStorage, key: string, v: unknown): void {
  s.setItem(key, JSON.stringify(v));
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The profile saved for this wallet on this browser, if any. */
export function loadProfile(wallet: string, storage: ProfileStorage | null | undefined): CreatorProfile | undefined {
  const p = readJson<CreatorProfile>(storage, PROFILE_KEY(wallet));
  return p && typeof p.handle === "string" && typeof p.name === "string" && p.wallet === wallet ? p : undefined;
}

/** Writes the wallet's profile. Throws when the browser keeps nothing (the profile would be lost on reload). */
export function storeProfile(wallet: string, p: CreatorProfile, storage: ProfileStorage | null | undefined): void {
  if (!storage) return;
  try { writeJson(storage, PROFILE_KEY(wallet), p); } catch (e) { throw new Error(`This browser would not keep the creator profile (${reason(e)}). Nothing was saved.`); }
}

type Registry = Record<string, string>;
const registryOf = (s: ProfileStorage | null | undefined): Registry => readJson<Registry>(s, HANDLES_KEY) ?? {};

/** The wallet that holds this handle on this browser, if any. */
export function handleHolder(handle: string, storage: ProfileStorage | null | undefined): string | undefined {
  return registryOf(storage)[handle];
}

/** Records that `wallet` holds `handle` (and releases `release`, the wallet's previous handle). Throws when storage refuses. */
export function claimHandle(handle: string, wallet: string, storage: ProfileStorage | null | undefined, release?: string): void {
  if (!storage) return;
  const reg = registryOf(storage);
  if (release && release !== handle && reg[release] === wallet) delete reg[release];
  reg[handle] = wallet;
  try { writeJson(storage, HANDLES_KEY, reg); } catch (e) { throw new Error(`This browser would not keep the handle (${reason(e)}). Nothing was saved.`); }
}

/** The saved perk list of a coin, if its creator has edited one. */
export function loadPerks(sym: string, storage: ProfileStorage | null | undefined): PerkTier[] | undefined {
  const v = readJson<unknown>(storage, PERKS_KEY(sym));
  return Array.isArray(v) ? (v as PerkTier[]) : undefined;
}

/** A coin with its saved perk list in place of the sample one (the coin itself is not changed). */
export function withSavedPerks<T extends { sym: string; perks: PerkTier[] }>(c: T, storage: ProfileStorage | null | undefined): T {
  const perks = loadPerks(c.sym, storage);
  return perks ? { ...c, perks } : c;
}

/** Why a perk list is not allowed (undefined when it is): at most 6 levels, names 2 to 24 characters, descriptions at most 80, holds above 0 and strictly ascending. */
export function checkPerkList(list: PerkTier[]): string | undefined {
  if (list.length > MAX_PERKS) return `A coin has at most ${MAX_PERKS} perk levels`;
  for (const p of list) {
    const name = (p.name ?? "").trim();
    if (name.length < 2 || name.length > 24) return "Perk names are 2 to 24 characters";
    if ((p.desc ?? "").length > 80) return "Perk descriptions are at most 80 characters";
    if (!Number.isFinite(p.hold) || p.hold <= 0) return "Holder levels must be above zero";
  }
  for (let i = 1; i < list.length; i++) {
    if (!(list[i]!.hold > list[i - 1]!.hold)) return "Holder levels must rise from one perk to the next";
  }
  return undefined;
}

/**
 * Adds (index undefined) or replaces one perk level of a coin, validates the whole list and saves it. `base` is the list the coin has
 * before any edit. Returns the saved list. Throws with the reason when the list is not allowed or storage refuses.
 */
export function savePerkEdit(sym: string, base: PerkTier[], i: { index?: number; perk: PerkTier }, storage: ProfileStorage | null | undefined): PerkTier[] {
  const list = [...base];
  if (i.index === undefined) list.push(i.perk);
  else {
    if (!Number.isInteger(i.index) || i.index < 0 || i.index >= list.length) throw new Error("No such perk level");
    list[i.index] = i.perk;
  }
  // Holder levels are kept in ascending order, so a new level below the top tier lands where it belongs.
  list.sort((a, b) => a.hold - b.hold);
  const err = checkPerkList(list);
  if (err) throw new Error(err);
  if (!storage) throw new Error("This browser keeps nothing between visits, so the perk was not saved");
  try { writeJson(storage, PERKS_KEY(sym), list); } catch (e) { throw new Error(`This browser would not keep the perk (${reason(e)}). Nothing was saved.`); }
  return list;
}

export const OWN_COIN_KEY = (wallet: string) => `onair.creator.coin.v1:${wallet}`;
export interface OwnCoinRecord { sym: string; name: string; pitch: string }

/** The Show Coin this wallet launched from this browser (its name and pitch; the chain keeps only the ticker), so a reload still shows it. */
export function loadOwnCoin(wallet: string, storage: ProfileStorage | null | undefined): OwnCoinRecord | undefined {
  const c = readJson<OwnCoinRecord>(storage, OWN_COIN_KEY(wallet));
  return c && typeof c.sym === "string" && typeof c.name === "string" ? { sym: c.sym, name: c.name, pitch: typeof c.pitch === "string" ? c.pitch : "" } : undefined;
}

/** Remembers the launched coin's words. Never throws: the coin is on chain either way. */
export function storeOwnCoin(wallet: string, c: OwnCoinRecord, storage: ProfileStorage | null | undefined): void {
  try { if (storage) writeJson(storage, OWN_COIN_KEY(wallet), c); } catch { /* storage blocked */ }
}
