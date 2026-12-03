import { useEffect, useRef, useState, type RefObject } from "react";
import { animate, useMotionValue, useReducedMotion } from "framer-motion";

export function useMedia(q: string) {
  const [m, set] = useState(() => typeof window !== "undefined" && window.matchMedia(q).matches);
  useEffect(() => { const mq = window.matchMedia(q); const f = () => set(mq.matches); f(); mq.addEventListener("change", f); return () => mq.removeEventListener("change", f); }, [q]);
  return m;
}
export const useIsMobile = () => useMedia("(max-width: 899px)");

/** Smoothly tweened number (springy count). */
export function useTween(target: number, duration = 0.6) {
  const reduce = useReducedMotion();
  const mv = useMotionValue(target);
  const [v, set] = useState(target);
  useEffect(() => {
    if (reduce) { set(target); mv.set(target); return; }
    const c = animate(mv, target, { duration, ease: [0.16, 1, 0.3, 1], onUpdate: set });
    return () => c.stop();
  }, [target, duration, reduce, mv]);
  return v;
}

/** ms remaining to a deadline, sampled at 4 Hz. */
export function useRemaining(deadline: number | undefined) {
  const [now, set] = useState(Date.now());
  // 4 Hz is plenty: rings ease between ticks with a linear CSS transition, so the main thread stays idle.
  useEffect(() => { const i = setInterval(() => { if (!document.hidden) set(Date.now()); }, 250); return () => clearInterval(i); }, []);
  return deadline ? Math.max(0, deadline - now) : 0;
}

export function useInterval(fn: () => void, ms: number) {
  const r = useRef(fn); r.current = fn;
  useEffect(() => { const i = setInterval(() => r.current(), ms); return () => clearInterval(i); }, [ms]);
}

export function useInView<T extends Element>(ref: RefObject<T>, threshold = 0.35) {
  const [v, set] = useState(false);
  useEffect(() => { const el = ref.current; if (!el) return; const io = new IntersectionObserver(([e]) => set(e.isIntersecting), { threshold }); io.observe(el); return () => io.disconnect(); }, [ref, threshold]);
  return v;
}

export function useHotkeys(map: Record<string, (e: KeyboardEvent) => void>, deps: unknown[] = []) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "BUTTON" || t.tagName === "A" || t.isContentEditable)) return;
      const key = `${e.metaKey || e.ctrlKey ? "mod+" : ""}${e.key.toLowerCase()}`;
      const fn = map[key]; if (fn) { e.preventDefault(); fn(e); }
    };
    window.addEventListener("keydown", h); return () => window.removeEventListener("keydown", h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export const haptic = (p: number | number[] = 8) => { try { navigator.vibrate?.(p); } catch { /* unsupported */ } };

/** True while the element is on (or within `margin` px of) the screen; true without IntersectionObserver. Used to poll only what can be seen. */
export function useOnScreen<T extends Element>(margin = 240): [RefObject<T>, boolean] {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => setSeen(es.some((e) => e.isIntersecting)), { rootMargin: `${margin}px` });
    io.observe(el);
    return () => io.disconnect();
  }, [margin]);
  return [ref, seen];
}
