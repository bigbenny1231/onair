import type { HlsCtorLike } from "./hlsPlayback";

/**
 * hls.js, loaded on first use as its own chunk (Safari never downloads it). Kept apart from hlsPlayback.ts so tests can inject a fake.
 * The specifier is a literal so Vite bundles it.
 */
export async function loadHls(): Promise<HlsCtorLike> {
  // @ts-ignore -- hls.js ships its own types once installed; only the narrow HlsCtorLike surface is used here
  const mod = await import("hls.js");
  return (mod.default ?? mod) as unknown as HlsCtorLike;
}
