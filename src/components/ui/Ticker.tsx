import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

const DIGITS = "0123456789";
/**
 * Odometer-style number: every digit rolls on its own column (pure CSS transform, no per-frame JS).
 * Flashes green/red on change when `flash` is set. Screen readers get the plain value.
 */
export function Ticker({ value, format, className, flash }: { value: number; format: (n: number) => string; className?: string; flash?: boolean }) {
  const text = format(value);
  const prev = useRef(value);
  const [dir, setDir] = useState<"up" | "down" | null>(null);
  useEffect(() => {
    if (flash && value !== prev.current) { setDir(value > prev.current ? "up" : "down"); const t = setTimeout(() => setDir(null), 900); prev.current = value; return () => clearTimeout(t); }
    prev.current = value;
  }, [value, flash]);
  // Split into digits (rolling cells), symbols (static mono cells) and words (plain text, inherit font).
  const parts: { t: "d" | "s" | "w"; v: string }[] = [];
  for (const ch of text) {
    const t = DIGITS.includes(ch) ? "d" : /[A-Za-z]/.test(ch) || (ch === " " && parts.at(-1)?.t === "w") ? "w" : "s";
    const last = parts.at(-1);
    if (t !== "d" && last && last.t === t) last.v += ch; else parts.push({ t, v: ch });
  }
  let pos = text.length;
  const keyed = parts.map((p) => { const k = pos; pos -= p.v.length; return { ...p, k }; }); // keys from the right keep columns stable as numbers grow
  return (
    <span className={cn("tick", dir === "up" && "tick-flash-up", dir === "down" && "tick-flash-down", className)} aria-label={text} role="text">
      {keyed.map((p) => p.t === "w"
        ? <span key={`w${p.k}`} className="tick-w" aria-hidden>{p.v}</span>
        : p.t === "s"
          ? <span key={`s${p.k}`} className="num tick-d" aria-hidden>{p.v}</span>
          : <span key={`d${p.k}`} className="num tick-d" aria-hidden><span className="tick-col" style={{ transform: `translateY(${-+p.v * 1.15}em)` }}>{[...DIGITS].map((d) => <span key={d}>{d}</span>)}</span></span>)}
    </span>
  );
}
