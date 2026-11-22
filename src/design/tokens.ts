/**
 * Onair design tokens — the single source of truth.
 * Tailwind reads these (tailwind.config.ts) and so does runtime code (charts, canvas share cards).
 *
 * Palette philosophy: near-black ink, one signature accent ("tally" — the red-orange of a studio
 * ON AIR lamp) and strictly semantic colours. Glow is reserved for live + money moments.
 */
export const tokens = {
  color: {
    ink: { 0: "#060608", 1: "#0b0b0f", 2: "#111116", 3: "#17171e", 4: "#1f1f28", 5: "#2a2a35" },
    line: { 1: "rgba(255,255,255,0.06)", 2: "rgba(255,255,255,0.10)", 3: "rgba(255,255,255,0.16)" },
    fg: { 1: "#f5f5f7", 2: "#a6a6b2", 3: "#6c6c78", 4: "#45454f" },
    tally: { DEFAULT: "#ff4f1a", soft: "#ff4f1a26", deep: "#c2360b" },
    yes: { DEFAULT: "#23e5a1", soft: "#23e5a11f", deep: "#0f9e6c" },
    no: { DEFAULT: "#ff3f6b", soft: "#ff3f6b1f", deep: "#b81f45" },
    play: { DEFAULT: "#7d9dff", soft: "#7d9dff1f" },
    real: { DEFAULT: "#f2c14e", soft: "#f2c14e1f" },
    warn: { DEFAULT: "#ffaa1f" },
  },
  /** [size, { lineHeight, letterSpacing, fontWeight }] — an 8-step scale */
  type: {
    "d1": ["clamp(44px,7.2vw,104px)", { lineHeight: "0.92", letterSpacing: "-0.045em", fontWeight: "650" }],
    "d2": ["clamp(34px,4.6vw,64px)", { lineHeight: "0.98", letterSpacing: "-0.04em", fontWeight: "650" }],
    "h1": ["32px", { lineHeight: "1.05", letterSpacing: "-0.03em", fontWeight: "650" }],
    "h2": ["22px", { lineHeight: "1.15", letterSpacing: "-0.02em", fontWeight: "620" }],
    "h3": ["17px", { lineHeight: "1.25", letterSpacing: "-0.01em", fontWeight: "600" }],
    "body": ["15px", { lineHeight: "1.5", letterSpacing: "-0.005em" }],
    "sm": ["13px", { lineHeight: "1.45" }],
    "xs": ["12px", { lineHeight: "1.4" }],
    "micro": ["10.5px", { lineHeight: "1.2", letterSpacing: "0.12em", fontWeight: "600" }],
  },
  radius: { xs: "8px", sm: "10px", md: "14px", lg: "20px", xl: "28px", "2xl": "36px" },
  shadow: {
    card: "0 1px 0 rgba(255,255,255,0.04) inset, 0 20px 40px -24px rgba(0,0,0,0.8)",
    float: "0 1px 0 rgba(255,255,255,0.06) inset, 0 30px 80px -20px rgba(0,0,0,0.85)",
    tally: "0 0 0 1px rgba(255,79,26,.5), 0 10px 40px -8px rgba(255,79,26,.55)",
    yes: "0 10px 40px -10px rgba(35,229,161,.55)",
    no: "0 10px 40px -10px rgba(255,63,107,.55)",
  },
} as const;

/** Motion — springs tuned once, reused everywhere. */
export const spring = {
  snappy: { type: "spring", stiffness: 520, damping: 38, mass: 0.8 },
  smooth: { type: "spring", stiffness: 260, damping: 32 },
  soft: { type: "spring", stiffness: 140, damping: 22 },
  bouncy: { type: "spring", stiffness: 420, damping: 18 },
  layout: { type: "spring", stiffness: 300, damping: 34, mass: 0.9 },
} as const;

export const ease = {
  out: [0.16, 1, 0.3, 1] as [number, number, number, number],
  inOut: [0.65, 0, 0.35, 1] as [number, number, number, number],
  broadcast: [0.7, 0, 0.2, 1] as [number, number, number, number],
};
