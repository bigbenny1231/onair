import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";
import { useInView } from "@/hooks";
import { cn } from "@/lib/cn";
import { streams } from "@/data/fixtures";
import { HouseScreen } from "@/components/house";
import { isHlsUrl } from "@/lib/hls";
import { playLive, type LiveState } from "@/lib/hlsPlayback";
import { loadHls } from "@/lib/hlsLoader";

/** Resolves once the page has loaded and the main thread has had a breather. */
let loaded: Promise<void> | null = null;
function afterLoad() {
  if (!loaded) loaded = new Promise((res) => {
    const go = () => setTimeout(res, 600);
    if (document.readyState === "complete") go(); else window.addEventListener("load", go, { once: true });
  });
  return loaded;
}

/**
 * Looping, muted stream video. Nothing is fetched until the element is on screen
 * (and, for the hero, until after page load). Plays only while visible; poster
 * under reduced motion. A creator's live stream is an HLS playlist (MediaMTX, see lib/hls.ts): played natively on Safari/iOS, with
 * hls.js elsewhere, never looped, with the poster and "Off air" while the playlist is not there (retried every few seconds).
 * House channels have no video (`src` is empty): they are drawn live from the house tick feed instead.
 */
export function StreamVideo(props: { src: string; poster: string; play?: boolean; className?: string; priority?: boolean; fit?: "cover" | "contain"; bare?: boolean }) {
  if (!props.src) {
    const h = streams.find((s) => s.kind === "house" && s.poster === props.poster);
    return h ? <HouseScreen streamId={h.id} renderer={h.renderer} className={props.className} bare={props.bare} /> : <img src={props.poster} alt="" aria-hidden className={cn("h-full w-full object-cover", props.className)} />;
  }
  return isHlsUrl(props.src) ? <LiveVideoEl {...props} /> : <VideoEl {...props} />;
}

/** Off screen this long, a live player is torn down (no playlist polling, no segment downloads); it starts again when back on screen. */
const OFFSCREEN_GRACE_MS = 2000;

/**
 * A creator's live HLS stream. Attached once on screen (after page load for the hero); detached when it has been off screen for a couple of
 * seconds (so a scrolled-past or off-air tile stops loading and polling) and attached again when it comes back; detached when it goes away.
 */
function LiveVideoEl({ src, poster, play = true, className, priority, fit = "cover" }: { src: string; poster: string; play?: boolean; className?: string; priority?: boolean; fit?: "cover" | "contain" }) {
  const ref = useRef<HTMLVideoElement>(null);
  const inView = useInView(ref, 0.15);
  const [armed, setArmed] = useState(false);
  const [active, setActive] = useState(false);
  const [state, setState] = useState<LiveState>("loading");
  useEffect(() => {
    if (armed || !inView) return;
    let live = true;
    (priority ? afterLoad() : Promise.resolve()).then(() => { if (live) setArmed(true); });
    return () => { live = false; };
  }, [inView, priority, armed]);
  useEffect(() => {
    if (!armed) return;
    if (inView) { setActive(true); return; }
    const t = setTimeout(() => setActive(false), OFFSCREEN_GRACE_MS);
    return () => clearTimeout(t);
  }, [armed, inView]);
  useEffect(() => {
    const v = ref.current; if (!v || !active) return;
    const p = playLive(v, src, setState, { loadHls });
    return () => { p.stop(); setState("loading"); };
  }, [active, src]);
  useEffect(() => {
    const v = ref.current; if (!v || state !== "live") return;
    // Live video plays while it is on screen even under reduced motion (it is the content, not decoration); muted, so autoplay is allowed.
    if (play && inView) v.play().catch(() => {}); else v.pause();
  }, [play, inView, state]);
  return (
    <div className={cn("relative h-full w-full", className)}>
      <video ref={ref} poster={poster} muted playsInline preload="auto" aria-label="Live stream"
        className={cn("h-full w-full", fit === "cover" ? "object-cover" : "object-contain")} />
      {state !== "live" && (
        <div className="absolute inset-0">
          <img src={poster} alt="" aria-hidden className={cn("h-full w-full grayscale-[.6] brightness-75", fit === "cover" ? "object-cover" : "object-contain")} />
          {state === "off" && <div className="absolute left-3 top-3 rounded-[8px] bg-black/55 px-2 py-1 text-[10px] font-bold tracking-[.16em] text-white backdrop-blur-md">OFF AIR</div>}
        </div>
      )}
    </div>
  );
}
function VideoEl({ src, poster, play = true, className, priority, fit = "cover" }: { src: string; poster: string; play?: boolean; className?: string; priority?: boolean; fit?: "cover" | "contain" }) {
  const ref = useRef<HTMLVideoElement>(null);
  const inView = useInView(ref, 0.15);
  const reduce = useReducedMotion();
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (armed || reduce || !inView) return;
    let live = true;
    (priority ? afterLoad() : Promise.resolve()).then(() => { if (live) setArmed(true); });
    return () => { live = false; };
  }, [inView, priority, reduce, armed]);
  useEffect(() => {
    const v = ref.current; if (!v || !armed) return;
    if (play && inView && !reduce) v.play().catch(() => {}); else v.pause();
  }, [play, inView, reduce, armed]);
  return (
    <video ref={ref} src={armed ? src : undefined} poster={poster} muted loop playsInline preload={armed ? (priority ? "auto" : "metadata") : "none"} aria-hidden
      className={cn("h-full w-full", fit === "cover" ? "object-cover" : "object-contain", className)} />
  );
}
