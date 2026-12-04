/**
 * Where viewers watch a creator's stream: MediaMTX's HLS playlist at `${VITE_HLS_BASE}/<stream address>/index.m3u8`. The stream address is
 * public (it is the on-chain account), so every viewer derives the URL from it; nothing secret is in it. Empty when no base is configured
 * (sample builds): the stream then shows its poster as before.
 */
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function hlsBase(): string {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  return (env?.VITE_HLS_BASE ?? "").trim().replace(/\/+$/, "");
}

export function hlsUrlFor(streamAddress: string | undefined, base: string = hlsBase()): string {
  const b = base.trim().replace(/\/+$/, "");
  return b && streamAddress && B58.test(streamAddress) ? `${b}/${streamAddress}/index.m3u8` : "";
}

/** True for an HLS playlist URL (a live stream), false for the sample MP4 loops. */
export function isHlsUrl(src: string): boolean {
  return /\.m3u8(?:[?#]|$)/i.test(src);
}
