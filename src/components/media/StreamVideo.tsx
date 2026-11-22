import { useEffect, useRef } from "react";
import { useReducedMotion } from "framer-motion";
import { useInView } from "@/hooks";
import { cn } from "@/lib/cn";

/**
 * Looping, muted stream video. Plays only while visible (and, for tiles, while hovered/focused),
 * falls back to the poster under reduced-motion. In production `src` becomes an HLS/LL-HLS URL.
 */
export function StreamVideo({ src, poster, play = true, className, priority, fit = "cover" }: { src: string; poster: string; play?: boolean; className?: string; priority?: boolean; fit?: "cover" | "contain" }) {
  const ref = useRef<HTMLVideoElement>(null);
  const inView = useInView(ref, 0.15);
  const reduce = useReducedMotion();
  useEffect(() => {
    const v = ref.current; if (!v) return;
    if (play && inView && !reduce) { v.play().catch(() => {}); } else v.pause();
  }, [play, inView, reduce]);
  return (
    <video ref={ref} src={src} poster={poster} muted loop playsInline preload={priority ? "auto" : "metadata"} aria-hidden
      className={cn("h-full w-full", fit === "cover" ? "object-cover" : "object-contain", className)} />
  );
}
