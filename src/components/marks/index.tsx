/**
 * Marks: one system for every circle and badge in the product.
 *  - CoinMark     minted Show Coin token (metal rim by tier, reeded edge, guilloché face, engraved glyph, sheen)
 *  - CreatorMark  streamer avatar (generative marble portrait, monogram, live ring, verified rosette)
 *  - Identicon    resolvers, agents, holders and "you" (deterministic, symmetric, intentional)
 *  - VaultMark    vaults (dial rings tinted by risk)
 * Everything is deterministic from a seed, so a mark looks the same everywhere it appears.
 */
import { useId, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { Icon, type IconName } from "@/components/icons";

/* ---------- seeded helpers ---------- */
export const seedOf = (s: string) => { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };
const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const useSvgId = () => useId().replace(/[^a-zA-Z0-9]/g, "");
/** hex/hsl → shifted hsl string */
function shade(hex: string, l: number, s = 1, hShift = 0) {
  const { h, s: sat, l: lig } = toHsl(hex);
  return `hsl(${(h + hShift + 360) % 360} ${Math.min(100, sat * s).toFixed(0)}% ${Math.max(0, Math.min(100, lig + l)).toFixed(0)}%)`;
}
function toHsl(c: string) {
  if (c.startsWith("hsl")) { const [h, s, l] = c.match(/[\d.]+/g)!.map(Number); return { h, s, l }; }
  const n = parseInt(c.slice(1), 16); const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b); const l = (mx + mn) / 2; let h = 0, s = 0;
  if (mx !== mn) { const d = mx - mn; s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn); h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h *= 60; }
  return { h, s: s * 100, l: l * 100 };
}

/* ---------- tiers ---------- */
export type Tier = "bronze" | "silver" | "gold" | "platinum";
export const TIER: Record<Tier, { rim: string[]; label: string; ring: string }> = {
  bronze: { rim: ["#f6cfa6", "#b5703f", "#5b2c13", "#e2a574"], label: "Bronze", ring: "#c98a5a" },
  silver: { rim: ["#ffffff", "#b4b9c6", "#555a68", "#eef0f5"], label: "Silver", ring: "#c9ced9" },
  gold: { rim: ["#fff3c2", "#e3ad3e", "#73490a", "#f8d77e"], label: "Gold", ring: "#f2c14e" },
  platinum: { rim: ["#f7fbff", "#bccbec", "#5d6b93", "#e9f0ff"], label: "Platinum", ring: "#b8c9f5" },
};
export const tierForHolders = (holders: number): Tier => (holders >= 15000 ? "platinum" : holders >= 9000 ? "gold" : holders >= 6000 ? "silver" : "bronze");

/* ---------- coin glyphs ---------- */
function star(n: number, ro: number, ri: number, rot = -90, cx = 32, cy = 32) {
  const pts: string[] = [];
  for (let i = 0; i < n * 2; i++) { const r = i % 2 ? ri : ro; const a = ((rot + (i * 180) / n) * Math.PI) / 180; pts.push(`${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`); }
  return `M${pts.join("L")}Z`;
}
const PIX = [".XXX.", "X.X.X", "XXXXX", ".X.X.", "X...X"];
const GLYPH: Record<string, { fill?: string; stroke?: string; extra?: ReactNode }> = {
  NOVA: { fill: `${star(4, 13.5, 3.4)} ${star(4, 6.5, 2, -45)}` },
  PULSE: { stroke: "M18.5 33.5h5.2l3-9 5.3 17.5 4.2-13 2.4 4.5h6.9" },
  MARROW: { fill: PIX.flatMap((row, y) => [...row].map((c, x) => (c === "X" ? `M${22.4 + x * 3.9} ${22.4 + y * 3.9}h3.5v3.5h-3.5z` : ""))).join(" ") },
  HILO: { stroke: "M23.5 30.5l8.5-8.5 8.5 8.5M23.5 35.5l8.5 8.5 8.5-8.5" },
  VELVET: { fill: "M20 41.5h24l1.8-14.2-7.4 5.8L32 23.5l-6.4 9.6-7.4-5.8zM20.5 43.5h23v2.2h-23z" },
  BOTS: { fill: "M32 24.6a7.4 7.4 0 1 1 0 14.8 7.4 7.4 0 0 1 0-14.8z", stroke: "M19.5 23.5v17M44.5 23.5v17" },
  MATE: { fill: "M32 19.2a4.4 4.4 0 1 1 0 8.8 4.4 4.4 0 0 1 0-8.8zM28.4 29.6h7.2l1.9 9.4h-11zM24.2 40.8h15.6v4H24.2z" },
};
function glyphFor(sym: string) {
  if (GLYPH[sym]) return GLYPH[sym];
  const r = rng(seedOf(sym)); const n = 5 + Math.floor(r() * 4);
  return { fill: star(n, 13, 5 + r() * 3, -90 + r() * 30) };
}

/* ---------- CoinMark ---------- */
export function CoinMark({ sym, hue, size = 40, tier = "silver", ring = false, className, style, spin }: { sym: string; hue: string; size?: number; tier?: Tier; ring?: boolean; className?: string; style?: CSSProperties; spin?: boolean }) {
  const id = useSvgId();
  const t = TIER[tier];
  const g = glyphFor(sym);
  const detail = size >= 30;
  const R = ring ? 27.2 : 30.4; // coin radius inside viewBox (ring leaves room for the tier halo)
  const k = R / 30.4;
  return (
    <span className={cn("coin-mark relative inline-block shrink-0", spin && "coin-spin", className)} style={{ width: size, height: size, ...style }} role="img" aria-label={`$${sym} coin`}>
      <svg viewBox="0 0 64 64" width={size} height={size} className="block overflow-visible">
        <defs>
          <linearGradient id={`${id}rim`} x1="0.15" y1="0" x2="0.85" y2="1"><stop offset="0" stopColor={t.rim[0]} /><stop offset=".35" stopColor={t.rim[1]} /><stop offset=".7" stopColor={t.rim[2]} /><stop offset="1" stopColor={t.rim[3]} /></linearGradient>
          <linearGradient id={`${id}bev`} x1="0.2" y1="1" x2="0.8" y2="0"><stop offset="0" stopColor={t.rim[0]} /><stop offset=".5" stopColor={t.rim[2]} /><stop offset="1" stopColor={t.rim[1]} /></linearGradient>
          <radialGradient id={`${id}face`} cx=".32" cy=".26" r=".95"><stop offset="0" stopColor={shade(hue, 16, 1.05)} /><stop offset=".45" stopColor={hue} /><stop offset="1" stopColor={shade(hue, -34, 0.9, -8)} /></radialGradient>
          <radialGradient id={`${id}in`} cx=".5" cy=".42" r=".58"><stop offset=".72" stopColor="#000" stopOpacity="0" /><stop offset="1" stopColor="#000" stopOpacity=".42" /></radialGradient>
          <linearGradient id={`${id}gl`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#fff" /><stop offset="1" stopColor={t.rim[3]} /></linearGradient>
          <linearGradient id={`${id}sh`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#fff" stopOpacity="0" /><stop offset=".5" stopColor="#fff" stopOpacity=".55" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></linearGradient>
          <clipPath id={`${id}clip`}><circle cx="32" cy="32" r={R} /></clipPath>
        </defs>
        {ring && <>
          <circle cx="32" cy="32" r="31" fill="none" stroke={t.ring} strokeOpacity=".55" strokeWidth="1.1" />
          {tier === "platinum" && <circle cx="32" cy="32" r="31" fill="none" stroke={t.ring} strokeWidth="1.1" strokeDasharray="2 4.5" strokeOpacity=".9" className="tier-orbit" style={{ transformOrigin: "32px 32px" }} />}
        </>}
        <g transform={`translate(32 32) scale(${k}) translate(-32 -32)`}>
          <circle cx="32" cy="33.2" r="30.4" fill="#000" opacity=".45" />
          <circle cx="32" cy="32" r="30.4" fill={`url(#${id}rim)`} />
          {detail && <circle cx="32" cy="32" r="29" fill="none" stroke="#000" strokeOpacity=".28" strokeWidth="1.8" strokeDasharray=".7 1.25" />}
          <circle cx="32" cy="32" r="26.6" fill={`url(#${id}bev)`} />
          <circle cx="32" cy="32" r="25.2" fill={`url(#${id}face)`} />
          {detail && <g fill="none" stroke="#fff" strokeOpacity=".085" strokeWidth=".6"><circle cx="32" cy="32" r="22.4" /><circle cx="32" cy="32" r="19.6" strokeDasharray="1.2 1.6" /></g>}
          <circle cx="32" cy="32" r="25.2" fill={`url(#${id}in)`} />
          {/* engraved glyph: shadow, body, highlight */}
          <g transform="translate(0 .9)" opacity=".5">{g.fill && <path d={g.fill} fill="#000" />}{g.stroke && <path d={g.stroke} fill="none" stroke="#000" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />}</g>
          <g>{g.fill && <path d={g.fill} fill={`url(#${id}gl)`} />}{g.stroke && <path d={g.stroke} fill="none" stroke={`url(#${id}gl)`} strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />}</g>
          <g clipPath={`url(#${id}clip)`}>
            <ellipse cx="27" cy="14" rx="20" ry="9" fill="#fff" opacity=".16" />
            <rect className="coin-sheen" x="-30" y="-10" width="18" height="90" fill={`url(#${id}sh)`} transform="rotate(24 32 32)" opacity=".55" />
          </g>
          <circle cx="32" cy="32" r="30" fill="none" stroke="#fff" strokeOpacity=".35" strokeWidth=".6" />
        </g>
      </svg>
    </span>
  );
}

/* ---------- CreatorMark ---------- */
export function CreatorMark({ name, hue, size = 40, live, verified, className, ring = "auto", avatar }: { name: string; hue: string; size?: number; live?: boolean; verified?: boolean; className?: string; ring?: "auto" | "none"; /** data: URL photo; replaces the generated portrait when set */ avatar?: string }) {
  const id = useSvgId();
  const r = rng(seedOf(name));
  const blobs = [0, 1, 2].map((i) => ({ x: 8 + r() * 48, y: 8 + r() * 48, rad: 14 + r() * 16, c: i === 0 ? shade(hue, -2, 1.15, 0) : i === 1 ? shade(hue, -14, 1.25, 30 + r() * 40) : shade(hue, 4, 1, -28 - r() * 30) }));
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9 ]/g, "").split(" ").filter(Boolean);
  const initials = (words.length > 1 ? words.slice(0, 2).map((w) => w[0]).join("") : name.slice(0, 2)).toUpperCase();
  const pad = live && ring !== "none" ? Math.max(2, Math.round(size * 0.07)) : 0;
  const inner = size - pad * 2;
  return (
    <span className={cn("relative inline-grid shrink-0 place-items-center rounded-full", className)} style={{ width: size, height: size }} role="img" aria-label={`${name}${live ? ", live" : ""}${verified ? ", verified" : ""}`}>
      {live && ring !== "none" && <span aria-hidden className="live-ring absolute inset-0 rounded-full" />}
      {avatar
        ? <img src={avatar} alt="" width={inner} height={inner} className="relative block rounded-full object-cover" style={live && ring !== "none" ? { boxShadow: `0 0 0 ${Math.max(1.5, pad * 0.55)}px #060608` } : undefined} />
        : <svg viewBox="0 0 64 64" width={inner} height={inner} className="relative block rounded-full" style={live && ring !== "none" ? { boxShadow: `0 0 0 ${Math.max(1.5, pad * 0.55)}px #060608` } : undefined}>
        <defs>
          {blobs.map((b, i) => <radialGradient key={i} id={`${id}g${i}`}><stop offset="0" stopColor={b.c} /><stop offset=".45" stopColor={b.c} stopOpacity=".85" /><stop offset="1" stopColor={b.c} stopOpacity="0" /></radialGradient>)}
          <clipPath id={`${id}c`}><circle cx="32" cy="32" r="32" /></clipPath>
          <radialGradient id={`${id}v`} cx=".5" cy=".35" r=".75"><stop offset=".55" stopColor="#000" stopOpacity="0" /><stop offset="1" stopColor="#000" stopOpacity=".38" /></radialGradient>
        </defs>
        <g clipPath={`url(#${id}c)`}>
          <rect width="64" height="64" fill={shade(hue, -30, 0.9)} />
          {blobs.map((b, i) => <circle key={i} cx={b.x} cy={b.y} r={b.rad * 1.45} fill={`url(#${id}g${i})`} />)}
          <rect width="64" height="64" fill={`url(#${id}v)`} />
          <text x="32" y="34" textAnchor="middle" fill="#000" opacity=".25" dominantBaseline="central" style={{ font: "650 23px 'Inter Tight Variable', sans-serif", letterSpacing: "-0.04em" }}>{initials}</text>
          <text x="32" y="33" textAnchor="middle" dominantBaseline="central" fill="#fff" style={{ font: "650 23px 'Inter Tight Variable', sans-serif", letterSpacing: "-0.04em" }} opacity=".96">{initials}</text>
        </g>
        <circle cx="32" cy="32" r="31.4" fill="none" stroke="#fff" strokeOpacity=".16" strokeWidth="1.2" />
      </svg>}
      {verified && <VerifiedBadge size={Math.max(12, Math.round(size * 0.36))} className="absolute -bottom-[1px] -right-[1px]" />}
    </span>
  );
}

export function VerifiedBadge({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} className={cn("shrink-0 drop-shadow-[0_1px_2px_rgba(0,0,0,.6)]", className)} role="img" aria-label="Verified">
      <path d={rosette()} fill="#6f93ff" stroke="#060608" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="m8.3 12.2 2.5 2.5 4.9-5.1" fill="none" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
function rosette() { // 10 soft scallops
  const n = 10, ro = 11, ri = 9.2; let d = "";
  for (let i = 0; i <= n * 2; i++) { const r = i % 2 ? ri : ro; const a = (i * Math.PI) / n - Math.PI / 2; const x = 12 + r * Math.cos(a), y = 12 + r * Math.sin(a); d += i ? `L${x.toFixed(2)} ${y.toFixed(2)}` : `M${x.toFixed(2)} ${y.toFixed(2)}`; }
  return d + "Z";
}

/* ---------- Identicon ---------- */
export function Identicon({ seed, size = 28, kind = "resolver", tone, className }: { seed: string; size?: number; kind?: "resolver" | "agent" | "holder" | "you"; tone?: string; className?: string }) {
  const id = useSvgId();
  const r = rng(seedOf(seed + kind));
  const h = Math.floor(r() * 360);
  const c1 = tone ?? `hsl(${h} 78% 66%)`, c2 = tone ? shade(tone, -28, 1, 20) : `hsl(${(h + 48) % 360} 70% 38%)`;
  const cells: [number, number][] = [];
  for (let y = 0; y < 5; y++) for (let x = 0; x < 3; x++) if (r() > 0.48) { cells.push([x, y]); if (x < 2) cells.push([4 - x, y]); }
  const shape = kind === "agent" ? "M32 3 57 17.5v29L32 61 7 46.5v-29z" : kind === "resolver" ? "M20 2h24a18 18 0 0 1 18 18v24a18 18 0 0 1-18 18H20A18 18 0 0 1 2 44V20A18 18 0 0 1 20 2z" : "M32 2a30 30 0 1 1 0 60 30 30 0 0 1 0-60z";
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} className={cn("shrink-0", className)} role="img" aria-label={`${kind} ${seed}`}>
      <defs>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor={c2} /><stop offset="1" stopColor="#0b0b10" /></linearGradient>
        <clipPath id={`${id}c`}><path d={shape} /></clipPath>
      </defs>
      <path d={shape} fill={`url(#${id}g)`} />
      <g clipPath={`url(#${id}c)`}>
        {kind === "agent" ? (
          <g fill={c1}>{cells.slice(0, 9).map(([x, y], i) => <path key={i} d={`M${16 + x * 8} ${18 + y * 7}l4 7h-8z`} opacity={0.55 + (i % 3) * 0.15} />)}</g>
        ) : (
          <g fill={c1}>{cells.map(([x, y], i) => <rect key={i} x={14 + x * 7.2} y={14 + y * 7.2} width="6.4" height="6.4" rx="1.6" />)}</g>
        )}
        <rect width="64" height="30" fill="#fff" opacity=".07" />
      </g>
      <path d={shape} fill="none" stroke="#fff" strokeOpacity=".18" strokeWidth="1.5" />
    </svg>
  );
}

/* ---------- VaultMark ---------- */
const RISK = { Low: "#23e5a1", Medium: "#7d9dff", High: "#ff4f1a" } as const;
export function VaultMark({ risk = "Low", size = 44, className }: { risk?: keyof typeof RISK; size?: number; className?: string }) {
  const id = useSvgId(); const c = RISK[risk];
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} className={cn("shrink-0", className)} role="img" aria-label={`${risk} risk vault`}>
      <defs><linearGradient id={`${id}g`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor={c} stopOpacity=".34" /><stop offset="1" stopColor={c} stopOpacity=".04" /></linearGradient></defs>
      <rect x="2" y="2" width="60" height="60" rx="18" fill="#101016" />
      <rect x="2" y="2" width="60" height="60" rx="18" fill={`url(#${id}g)`} />
      <circle cx="32" cy="32" r="18" fill="none" stroke={c} strokeOpacity=".25" strokeWidth="1.2" strokeDasharray="1.4 2.6" />
      <circle cx="32" cy="32" r="12.5" fill="none" stroke={c} strokeWidth="2.6" strokeDasharray={`${risk === "Low" ? 30 : risk === "Medium" ? 50 : 66} 100`} strokeLinecap="round" transform="rotate(-90 32 32)" />
      <circle cx="32" cy="32" r="12.5" fill="none" stroke="#fff" strokeOpacity=".08" strokeWidth="2.6" />
      <circle cx="32" cy="32" r="4" fill={c} />
      <rect x="2.6" y="2.6" width="58.8" height="58.8" rx="17.4" fill="none" stroke="#fff" strokeOpacity=".1" strokeWidth="1.2" />
    </svg>
  );
}

/* ---------- IconTile: icon on a tinted squircle (feature rows, categories) ---------- */
export function IconTile({ name, size = 40, tone = "#ff4f1a", className }: { name: IconName; size?: number; tone?: string; className?: string }) {
  return (
    <span className={cn("relative inline-grid shrink-0 place-items-center", className)} style={{ width: size, height: size, borderRadius: size * 0.32, color: tone, background: `linear-gradient(160deg, color-mix(in oklab, ${tone} 24%, transparent), color-mix(in oklab, ${tone} 6%, transparent))`, boxShadow: `inset 0 1px 0 rgba(255,255,255,.08), inset 0 0 0 1px color-mix(in oklab, ${tone} 22%, transparent)` }}>
      <Icon name={name} size={Math.round(size * 0.5)} />
    </span>
  );
}
