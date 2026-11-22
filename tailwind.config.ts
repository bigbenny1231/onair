import type { Config } from "tailwindcss";
import { tokens } from "./src/design/tokens";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    screens: { sm: "640px", md: "900px", lg: "1200px", xl: "1440px" },
    extend: {
      colors: {
        ink: tokens.color.ink,
        line: tokens.color.line,
        fg: tokens.color.fg,
        tally: tokens.color.tally,
        yes: tokens.color.yes,
        no: tokens.color.no,
        play: tokens.color.play,
        real: tokens.color.real,
        warn: tokens.color.warn,
      },
      fontFamily: {
        sans: ["Geist Variable", "ui-sans-serif", "system-ui", "sans-serif"],
        display: ["Inter Tight Variable", "Geist Variable", "ui-sans-serif", "sans-serif"],
        mono: ["Geist Mono Variable", "ui-monospace", "monospace"],
      },
      fontSize: tokens.type as any,
      borderRadius: tokens.radius,
      boxShadow: tokens.shadow,
      transitionTimingFunction: { out: "cubic-bezier(.16,1,.3,1)", snap: "cubic-bezier(.3,1.4,.5,1)" },
      keyframes: {
        shimmer: { "100%": { transform: "translateX(100%)" } },
        pulse2: { "0%,100%": { opacity: "1" }, "50%": { opacity: ".35" } },
        marquee: { from: { transform: "translateX(0)" }, to: { transform: "translateX(-50%)" } },
      },
      animation: {
        shimmer: "shimmer 1.4s infinite",
        pulse2: "pulse2 1.6s ease-in-out infinite",
        marquee: "marquee 40s linear infinite",
      },
    },
  },
  plugins: [],
} satisfies Config;
