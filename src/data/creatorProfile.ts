/**
 * Creator profile helpers. Pure: no imports from ./index, so the mock and chain layers can both use them.
 */
import type { Category, Coin, Creator, CreatorKind, CreatorProfile, ProfileInput, Stream } from "./types";
import { fnv } from "./math";
import { hlsUrlFor } from "@/lib/hls";

export const HANDLE_RE = /^[a-z0-9_]{3,20}$/;
export const AVATAR_MAX_CHARS = 24_576;
const KINDS: readonly CreatorKind[] = ["IRL", "Game show", "Game stream"];
const PALETTE = ["#ff4f1a", "#f2c14e", "#7d9dff", "#3ccf91", "#ff7ab6", "#b48cff", "#4fd1e6", "#ff9e4a", "#8fd14f", "#e8e8f0"];

export function validateProfile(i: ProfileInput): { ok: boolean; errors: Partial<Record<"name" | "handle" | "kind" | "avatar", string>> } {
  const errors: Partial<Record<"name" | "handle" | "kind" | "avatar", string>> = {};
  const name = (i.name ?? "").trim();
  if (name.length < 2 || name.length > 32) errors.name = "Use 2 to 32 characters";
  if (!HANDLE_RE.test(i.handle ?? "")) errors.handle = "Use 3 to 20 lowercase letters, numbers or underscores";
  if (!KINDS.includes(i.kind)) errors.kind = "Pick a kind of creator";
  if (i.avatar !== undefined && (!i.avatar.startsWith("data:image/") || i.avatar.length > AVATAR_MAX_CHARS)) errors.avatar = "Use an image under 24 KB";
  return { ok: Object.keys(errors).length === 0, errors };
}

/** A stable colour for a handle, from a 10-colour palette. */
export function hueFor(handle: string): string {
  return PALETTE[fnv(handle) % PALETTE.length];
}

export function streamCategory(kind: CreatorKind): Category {
  return kind === "IRL" ? "IRL" : kind === "Game show" ? "Game Shows" : "Gaming";
}

export const streamIdFor = (handle: string) => `me-${handle}`;

export function profileToCreator(p: CreatorProfile, bond: number, exposure: number, cap: number, coin?: Coin): Creator {
  return {
    id: streamIdFor(p.handle),
    name: p.name,
    handle: p.handle,
    hue: p.hue,
    verified: false,
    coin: coin?.sym,
    bond,
    exposure,
    exposureCap: cap,
    demo: p.demo,
  };
}

/** `streamAddress`: the creator's on-chain stream; viewers play its HLS playlist (lib/hls.ts), empty until it is known. */
export function profileToStream(p: CreatorProfile, coin?: Coin, streamAddress?: string): Stream {
  const grade = p.kind === "IRL" ? "M" : p.kind === "Game show" ? "C" : "F";
  return {
    id: streamIdFor(p.handle),
    title: `${p.name} live`,
    creatorId: streamIdFor(p.handle),
    category: streamCategory(p.kind),
    kind: "creator",
    renderer: "livekit",
    video: hlsUrlFor(streamAddress),
    poster: `${import.meta.env.BASE_URL}media/night-market.jpg`,
    viewers: 0,
    coin: coin?.sym,
    tagline: "",
    markets: 0,
    segment: "Round 1",
    grade,
  };
}
