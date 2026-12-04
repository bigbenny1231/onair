/**
 * Live HLS playback for a <video>: Safari and iOS play the playlist natively; everywhere else hls.js (loaded only when needed) feeds it
 * through Media Source Extensions. A playlist that is not there (404: the creator is not publishing) or a stream that drops shows "off air",
 * and the player tries again every few seconds. Every browser object is injectable so this runs in node tests.
 */

export type LiveState = "loading" | "live" | "off";

export interface VideoLike {
  canPlayType(type: string): string;
  src: string;
  removeAttribute(name: string): void;
  load(): void;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
}

/** The part of hls.js this uses (its default export). */
export interface HlsInstanceLike {
  loadSource(url: string): void;
  attachMedia(video: unknown): void;
  on(event: string, fn: (event: string, data: { fatal?: boolean; type?: string; details?: string }) => void): void;
  destroy(): void;
}
export interface HlsCtorLike {
  isSupported(): boolean;
  Events: { ERROR: string; MANIFEST_PARSED: string };
  new (config?: Record<string, unknown>): HlsInstanceLike;
}

export interface LiveDeps {
  /** Lazily loads hls.js (only called off Safari). */
  loadHls: () => Promise<HlsCtorLike>;
  /** Probes the playlist before attaching (a 404 means off air). */
  fetch?: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number }>;
  userAgent?: string;
  retryMs?: number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
}

const HLS_MIME = "application/vnd.apple.mpegurl";

/** Safari (macOS) or any iOS browser: WebKit with native HLS. Chrome and Android browsers that answer canPlayType "maybe" get hls.js. */
export function isAppleWebKit(ua: string): boolean {
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Safari\//.test(ua) && /Version\//.test(ua) && !/Chrome|Chromium|CriOS|Edg|Android/.test(ua);
}

/**
 * Which player: "native" on Apple WebKit with HLS support (no hls.js download); otherwise "hlsjs" when hls.js can run (MSE), else "native"
 * if the browser claims HLS, else "none".
 */
export async function choosePlayer(video: Pick<VideoLike, "canPlayType">, deps: Pick<LiveDeps, "loadHls" | "userAgent">): Promise<{ kind: "native" } | { kind: "hlsjs"; Hls: HlsCtorLike } | { kind: "none" }> {
  const native = !!video.canPlayType(HLS_MIME);
  const ua = deps.userAgent ?? (globalThis.navigator?.userAgent ?? "");
  if (native && isAppleWebKit(ua)) return { kind: "native" };
  let Hls: HlsCtorLike | undefined;
  try { Hls = await deps.loadHls(); } catch { Hls = undefined; }
  if (Hls?.isSupported()) return { kind: "hlsjs", Hls };
  return native ? { kind: "native" } : { kind: "none" };
}

/** Plays `url` live in `video`, calling `onState` as it goes. `stop()` detaches and cancels the retries. */
export function playLive(video: VideoLike, url: string, onState: (s: LiveState) => void, deps: LiveDeps): { stop(): void } {
  const retryMs = deps.retryMs ?? 4000;
  const doFetch = deps.fetch ?? ((u: string, i?: RequestInit) => globalThis.fetch(u, i));
  const later = deps.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const cancel = deps.clearTimeout ?? ((t: unknown) => globalThis.clearTimeout(t as ReturnType<typeof setTimeout>));
  let stopped = false;
  let timer: unknown;
  let detach: (() => void) | undefined;

  const retry = () => {
    detach?.();
    detach = undefined;
    if (stopped) return;
    onState("off");
    timer = later(() => void attempt(), retryMs);
  };

  const attempt = async () => {
    if (stopped) return;
    try {
      const r = await doFetch(url, { method: "GET", cache: "no-store" });
      if (!r.ok) return retry();
    } catch {
      return retry();
    }
    if (stopped) return;
    const player = await choosePlayer(video, deps);
    if (stopped) return;
    if (player.kind === "none") { onState("off"); return; } // nothing here can play HLS: the poster stays
    if (player.kind === "native") {
      const onMeta = () => onState("live");
      const onErr = () => retry();
      video.addEventListener("loadedmetadata", onMeta);
      video.addEventListener("error", onErr);
      video.addEventListener("ended", onErr);
      video.src = url;
      video.load();
      detach = () => {
        video.removeEventListener("loadedmetadata", onMeta);
        video.removeEventListener("error", onErr);
        video.removeEventListener("ended", onErr);
        video.removeAttribute("src");
        video.load();
      };
      return;
    }
    const hls = new player.Hls({ lowLatencyMode: false, liveDurationInfinity: true, manifestLoadingMaxRetry: 2, levelLoadingMaxRetry: 4, fragLoadingMaxRetry: 4 });
    hls.on(player.Hls.Events.MANIFEST_PARSED, () => onState("live"));
    hls.on(player.Hls.Events.ERROR, (_e, data) => { if (data?.fatal) retry(); });
    hls.loadSource(url);
    hls.attachMedia(video);
    detach = () => hls.destroy();
  };

  onState("loading");
  void attempt();
  return {
    stop() {
      stopped = true;
      if (timer !== undefined) cancel(timer);
      detach?.();
      detach = undefined;
    },
  };
}
