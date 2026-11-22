import { useLayoutEffect, useRef } from "react";
import gsap from "gsap";

/**
 * ONAIR logo sting — plays once per session on first load, like a broadcast ident.
 * Lamp flickers → ignites with bloom → wordmark tracks in → tally rule draws → curtain splits to reveal the app.
 * Click / key skips. Never runs under prefers-reduced-motion (App doesn't mount it).
 */
export default function IntroSting({ onDone }: { onDone: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const q = gsap.utils.selector(root);
    const ctx = gsap.context(() => {
      const tl = gsap.timeline({ defaults: { ease: "power3.out" }, onComplete: onDone });
      tl.set(q(".s-letter"), { yPercent: 110, opacity: 0 })
        .set(q(".s-rule"), { scaleX: 0 })
        .set(q(".s-meta"), { opacity: 0, y: 8 })
        .set(q(".s-bloom"), { scale: 0.2, opacity: 0 })
        // lamp flicker, like a tube warming up
        .to(q(".s-lamp"), { keyframes: [{ opacity: 0.25, duration: 0.06 }, { opacity: 0.05, duration: 0.08 }, { opacity: 0.6, duration: 0.05 }, { opacity: 0.12, duration: 0.1 }, { opacity: 1, duration: 0.05 }] }, 0.15)
        .to(q(".s-lamp"), { backgroundColor: "#ff4f1a", boxShadow: "0 0 0 1px rgba(255,79,26,.6), 0 0 28px rgba(255,79,26,.9), 0 0 90px rgba(255,79,26,.55)", duration: 0.25 }, 0.5)
        .to(q(".s-bloom"), { scale: 1, opacity: 1, duration: 0.9, ease: "expo.out" }, 0.5)
        .to(q(".s-letter"), { yPercent: 0, opacity: 1, duration: 0.7, stagger: 0.045, ease: "expo.out" }, 0.62)
        .fromTo(q(".s-word"), { letterSpacing: "0.12em" }, { letterSpacing: "-0.055em", duration: 1.1, ease: "expo.out" }, 0.62)
        .to(q(".s-rule"), { scaleX: 1, duration: 0.7, ease: "expo.inOut" }, 0.85)
        .to(q(".s-meta"), { opacity: 1, y: 0, duration: 0.5 }, 1.05)
        // exit: everything lifts, then the curtain splits
        .to(q(".s-stage"), { y: -18, opacity: 0, duration: 0.45, ease: "power2.in" }, 1.75)
        .to(q(".s-top"), { yPercent: -100, duration: 0.75, ease: "expo.inOut" }, 1.95)
        .to(q(".s-bot"), { yPercent: 100, duration: 0.75, ease: "expo.inOut" }, 1.95)
        .to(q(".s-scan"), { opacity: 1, duration: 0.1 }, 1.95)
        .to(q(".s-scan"), { scaleX: 3, opacity: 0, duration: 0.6, ease: "power2.out" }, 2.05);
      const skip = () => tl.progress(1);
      window.addEventListener("keydown", skip, { once: true });
      root.current?.addEventListener("pointerdown", skip, { once: true });
    }, root);
    return () => ctx.revert();
  }, [onDone]);
  return (
    <div ref={root} className="fixed inset-0 z-[400] cursor-pointer" aria-hidden>
      <div className="s-top absolute inset-x-0 top-0 h-1/2 bg-ink-0" />
      <div className="s-bot absolute inset-x-0 bottom-0 h-1/2 bg-ink-0" />
      <div className="s-scan absolute inset-x-0 top-1/2 h-px origin-center bg-tally opacity-0 shadow-[0_0_24px_4px_rgba(255,79,26,.8)]" />
      <div className="s-stage absolute inset-0 grid place-items-center">
        <div className="relative flex flex-col items-center">
          <div className="s-bloom pointer-events-none absolute left-1/2 top-[38px] h-[420px] w-[420px] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[radial-gradient(circle,rgba(255,79,26,.32),transparent_62%)] opacity-0" />
          <div className="relative grid h-[76px] w-[76px] place-items-center rounded-[22px] bg-[radial-gradient(circle_at_50%_40%,#2a120a,#0e0e12_70%)] ring-1 ring-white/10">
            <span className="s-lamp block h-[26px] w-[26px] rounded-full bg-[#3a1a10] opacity-0" />
          </div>
          <div className="s-word display mt-7 flex overflow-hidden text-[clamp(56px,9vw,112px)] font-[680] leading-[1.05] tracking-[-0.055em] text-fg-1">
            {"onair".split("").map((l, i) => <span key={i} className="s-letter inline-block opacity-0">{l}</span>)}
          </div>
          <div className="s-rule mt-4 h-[2px] w-[min(320px,60vw)] origin-center rounded-full bg-gradient-to-r from-transparent via-tally to-transparent" />
          <div className="s-meta num mt-4 text-[11px] uppercase tracking-[.32em] text-fg-3 opacity-0">Live · Proven · Paid</div>
        </div>
      </div>
    </div>
  );
}
