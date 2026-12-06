import { forwardRef, useId, useRef, type ButtonHTMLAttributes, type CSSProperties, type HTMLAttributes, type PointerEvent, type ReactNode } from "react";
import { motion, type HTMLMotionProps } from "framer-motion";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { useTween, haptic } from "@/hooks";
import { fmt } from "@/data";

type BtnVariant = "primary" | "secondary" | "ghost" | "tally" | "yes" | "no" | "outline" | "glass";
type BtnSize = "sm" | "md" | "lg" | "xl" | "icon";
const vCls: Record<BtnVariant, string> = {
  primary: "bg-fg-1 text-ink-0 hover:bg-white",
  secondary: "bg-white/[.07] text-fg-1 hover:bg-white/[.11] border border-line-1",
  ghost: "text-fg-2 hover:text-fg-1 hover:bg-white/[.06]",
  tally: "bg-tally text-white hover:brightness-110 shadow-tally",
  yes: "bg-yes text-ink-0 hover:brightness-105",
  no: "bg-no text-white hover:brightness-105",
  outline: "border border-line-2 text-fg-1 hover:bg-white/[.05]",
  glass: "glass text-fg-1 hover:bg-white/[.08]",
};
const sCls: Record<BtnSize, string> = {
  sm: "h-8 px-3 text-[13px] rounded-sm gap-1.5",
  md: "h-10 px-4 text-[14px] rounded-[12px] gap-2",
  lg: "h-12 px-5 text-[15px] rounded-[14px] gap-2",
  xl: "h-14 px-6 text-[16px] rounded-[16px] gap-2.5",
  icon: "h-10 w-10 rounded-[12px] justify-center",
};

export interface BtnProps extends Omit<HTMLMotionProps<"button">, "children"> { variant?: BtnVariant; size?: BtnSize; children?: ReactNode; }
/** Haptic-feeling press: springs down on press, subtle lift on hover. */
export const Button = forwardRef<HTMLButtonElement, BtnProps>(function Button({ variant = "secondary", size = "md", className, children, onClick, ...rest }, ref) {
  return (
    <motion.button ref={ref} whileTap={{ scale: 0.965 }} transition={spring.snappy}
      onClick={(e) => { haptic(6); onClick?.(e); }}
      className={cn("inline-flex select-none items-center justify-center whitespace-nowrap font-semibold tracking-[-0.01em] transition-[background,color,filter,box-shadow] duration-200 disabled:pointer-events-none disabled:opacity-40", vCls[variant], sCls[size], className)} {...rest}>
      {children}
    </motion.button>
  );
});

export function Chip({ className, tone = "neutral", wrap = false, children, ...r }: HTMLAttributes<HTMLSpanElement> & { tone?: "neutral" | "yes" | "no" | "tally" | "play" | "real" | "warn" | "outline"; /** a sentence-long chip: wraps onto a second line on a narrow phone instead of running off the screen */ wrap?: boolean }) {
  const t = { neutral: "bg-white/[.07] text-fg-2", yes: "bg-yes-soft text-yes", no: "bg-no-soft text-no", tally: "bg-tally-soft text-tally", play: "bg-play-soft text-play", real: "bg-real-soft text-real", warn: "bg-warn/15 text-warn", outline: "border border-line-2 text-fg-2" }[tone];
  const shape = wrap ? "min-h-6 max-w-full py-1 leading-snug rounded-[12px]" : "h-6 whitespace-nowrap rounded-full";
  return <span className={cn("inline-flex w-fit items-center gap-1.5 px-2.5 text-[12px] font-semibold", shape, t, className)} {...r}>{children}</span>;
}

export function LiveBadge({ className, label = "LIVE", off = false }: { className?: string; label?: string; /** the stream is off air: a grey "Off air" tag instead */ off?: boolean }) {
  if (off) return <span className={cn("inline-flex h-[22px] items-center gap-1.5 rounded-[6px] bg-black/55 px-2 text-[11px] font-bold tracking-[.08em] text-white/70 ring-1 ring-white/10 backdrop-blur-md", className)}><span className="h-1.5 w-1.5 rounded-full bg-white/40" />OFF AIR</span>;
  return <span className={cn("inline-flex h-[22px] items-center gap-1.5 rounded-[6px] bg-tally px-2 text-[11px] font-bold tracking-[.08em] text-white shadow-[0_0_20px_-2px_rgba(255,79,26,.7)]", className)}><span className="live-dot h-1.5 w-1.5 rounded-full bg-white" />{label}</span>;
}

/** Card with a cursor-reactive highlight. */
export function Glow({ className, children, as: As = "div", style, ...r }: HTMLAttributes<HTMLDivElement> & { as?: "div" | "button" | "a" }) {
  const ref = useRef<HTMLDivElement>(null);
  const onMove = (e: PointerEvent<HTMLDivElement>) => { const el = ref.current; if (!el) return; const b = el.getBoundingClientRect(); el.style.setProperty("--mx", `${e.clientX - b.left}px`); el.style.setProperty("--my", `${e.clientY - b.top}px`); };
  const Comp = As as "div";
  return <Comp ref={ref} onPointerMove={onMove} className={cn("glow surface rounded-lg", className)} style={style} {...r}>{children}</Comp>;
}

export function Num({ value, format = (n: number) => fmt(n), className, duration }: { value: number; format?: (n: number) => string; className?: string; duration?: number }) {
  const v = useTween(value, duration);
  return <span className={cn("num", className)}>{format(v)}</span>;
}

export function Avatar({ name, hue, size = 32, ring, className }: { name: string; hue: string; size?: number; ring?: boolean; className?: string }) {
  return (
    <span className={cn("relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full font-bold text-ink-0", ring && "ring-2 ring-tally ring-offset-2 ring-offset-ink-0", className)}
      style={{ width: size, height: size, fontSize: size * 0.38, background: `radial-gradient(circle at 30% 25%, #fff8, transparent 55%), linear-gradient(135deg, ${hue}, color-mix(in oklab, ${hue} 55%, #000))` }}>
      {name.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase()}
    </span>
  );
}

export function Segmented<T extends string>({ value, onChange, options, className, size = "md", tone }: { value: T; onChange: (v: T) => void; options: { v: T; l: ReactNode }[]; className?: string; size?: "sm" | "md"; tone?: (v: T) => string }) {
  const id = useId();
  return (
    <div role="tablist" className={cn("relative inline-flex rounded-[14px] border border-line-1 bg-white/[.03] p-1", className)}>
      {options.map((o) => (
        <button key={o.v} role="tab" aria-selected={value === o.v} onClick={() => { haptic(4); onChange(o.v); }}
          className={cn("relative z-10 flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-[10px] font-semibold transition-colors", size === "sm" ? "h-7 px-3 text-[12px]" : "h-9 px-4 text-[13px]", value === o.v ? "text-fg-1" : "text-fg-3 hover:text-fg-2")}>
          {value === o.v && <motion.span layoutId={`seg-${id}`} transition={spring.snappy} className={cn("absolute inset-0 -z-10 rounded-[10px] bg-white/[.1] shadow-[0_1px_0_rgba(255,255,255,.08)_inset]", tone?.(o.v))} />}
          {o.l}
        </button>
      ))}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, options, className }: { value: T; onChange: (v: T) => void; options: { v: T; l: ReactNode; n?: number }[]; className?: string }) {
  const id = useId();
  return (
    <div role="tablist" className={cn("flex gap-6 border-b border-line-1", className)}>
      {options.map((o) => (
        <button key={o.v} role="tab" aria-selected={value === o.v} onClick={() => onChange(o.v)} className={cn("relative flex h-11 items-center gap-2 text-[14px] font-semibold transition-colors", value === o.v ? "text-fg-1" : "text-fg-3 hover:text-fg-2")}>
          {o.l}{o.n != null && <span className="num rounded-full bg-white/[.08] px-1.5 text-[11px] text-fg-2">{o.n}</span>}
          {value === o.v && <motion.span layoutId={`tab-${id}`} transition={spring.snappy} className="absolute inset-x-0 -bottom-px h-[2px] rounded-full bg-tally" />}
        </button>
      ))}
    </div>
  );
}

export const Skeleton = ({ className, style }: { className?: string; style?: CSSProperties }) => <div className={cn("skeleton", className)} style={style} />;
export const Kbd = ({ children, className }: { children: ReactNode; className?: string }) => <kbd className={cn("num inline-grid h-5 min-w-5 place-items-center rounded-[6px] border border-line-2 bg-white/[.05] px-1 text-[10.5px] font-semibold text-fg-2", className)}>{children}</kbd>;
export const Micro = ({ children, className }: { children: ReactNode; className?: string }) => <div className={cn("text-micro uppercase text-fg-3", className)}>{children}</div>;

export function Stat({ label, value, sub, tone, className }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "yes" | "no"; className?: string }) {
  return (
    <div className={cn("min-w-0", className)}>
      <Micro>{label}</Micro>
      <div className={cn("num mt-1.5 break-words text-[19px] font-semibold leading-tight tracking-[-0.03em] sm:text-[22px]", tone === "yes" && "text-yes", tone === "no" && "text-no")}>{value}</div>
      {sub && <div className="mt-0.5 line-clamp-2 text-xs text-fg-3">{sub}</div>}
    </div>
  );
}

export function Sparkline({ data, color = "#fff", height = 36, width = 120, fill = true, className }: { data: number[]; color?: string; height?: number; width?: number; fill?: boolean; className?: string }) {
  const id = useId();
  if (data.length < 2) return null;
  const mn = Math.min(...data), mx = Math.max(...data), r = mx - mn || 1;
  const pts = data.map((v, i) => [(i / (data.length - 1)) * width, height - 3 - ((v - mn) / r) * (height - 6)] as const);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("");
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} preserveAspectRatio="none" className={className} aria-hidden>
      <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={color} stopOpacity=".28" /><stop offset="1" stopColor={color} stopOpacity="0" /></linearGradient></defs>
      {fill && <path d={`${d} L${width} ${height} L0 ${height} Z`} fill={`url(#${id})`} />}
      <path d={d} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

export function Bar({ value, color = "#fff", className }: { value: number; color?: string; className?: string }) {
  return <div className={cn("h-1.5 overflow-hidden rounded-full bg-white/[.07]", className)}><motion.div className="h-full rounded-full" style={{ background: color }} initial={{ width: 0 }} animate={{ width: `${Math.min(100, value)}%` }} transition={spring.smooth} /></div>;
}

export type { ButtonHTMLAttributes };
