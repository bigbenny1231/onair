import { useEffect, useRef, useState } from "react";
import { useReducedMotion } from "framer-motion";
import { useInView } from "@/hooks";
import { cn } from "@/lib/cn";
import { streams } from "@/data/fixtures";
import { HouseScreen } from "@/components/house";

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
 * under reduced motion. In production `src` becomes an HLS/LL-HLS URL.
 * House channels have no video (`src` is empty): they are drawn live from the house tick feed instead.
 */
export function StreamVideo(props: { src: string; poster: string; play?: boolean; className?: string; priority?: boolean; fit?: "cover" | "contain"; bare?: boolean }) {
  if (!props.src) {
    const h = streams.find((s) => s.kind === "house" && s.poster === props.poster);
    return h ? <HouseScreen streamId={h.id} renderer={h.renderer} className={props.className} bare={props.bare} /> : <img src={props.poster} alt="" aria-hidden className={cn("h-full w-full object-cover", props.className)} />;
  }
  return <VideoEl {...props} />;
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
