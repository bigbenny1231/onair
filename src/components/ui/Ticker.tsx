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
  const chars = [...text];
  return (
    <span className={cn("num tick", dir === "up" && "tick-flash-up", dir === "down" && "tick-flash-down", className)} aria-label={text} role="text">
      {chars.map((ch, i) => {
        const key = chars.length - i; // key from the right so columns stay stable as numbers grow
        if (!DIGITS.includes(ch)) return <span key={`s${key}`} className="tick-d" aria-hidden><span className="tick-col"><span>{ch}</span></span></span>;
        return (
          <span key={`d${key}`} className="tick-d" aria-hidden>
            <span className="tick-col" style={{ transform: `translateY(${-+ch * 1.15}em)` }}>{[...DIGITS].map((d) => <span key={d}>{d}</span>)}</span>
          </span>
        );
      })}
    </span>
  );
}
