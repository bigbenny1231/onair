/**
 * Onair icon system.
 * One 24×24 grid, 2px live-area padding, round caps and joins, 2px corner radius on rectangles.
 * Stroke weight is optically compensated by size so 14px and 28px icons read as the same weight.
 * Every glyph is drawn for Onair (call, proof, bond, perps, Show Coin, streak, live…), so the set is cohesive.
 */
import type { SVGProps } from "react";
import { cn } from "@/lib/cn";

const P = (d: string) => <path d={d} />;
const Dot = ({ cx, cy, r = 1.1 }: { cx: number; cy: number; r?: number }) => <circle cx={cx} cy={cy} r={r} fill="currentColor" stroke="none" />;

const glyphs = {
  // navigation
  home: <>{P("M4.5 10.2 12 4.2l7.5 6V18a2 2 0 0 1-2 2h-3v-5.2h-5V20h-3a2 2 0 0 1-2-2z")}</>,
  live: <><Dot cx={12} cy={12} r={2} />{P("M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.4 5.4a9.3 9.3 0 0 0 0 13.2M18.6 5.4a9.3 9.3 0 0 1 0 13.2")}</>,
  markets: <>{P("M4.5 4.5v13a2 2 0 0 0 2 2h13")}{P("M8.5 15l3.2-3.8 2.8 2.3 4.5-5.7")}<Dot cx={19} cy={7.8} r={1.25} /></>,
  coin: <><circle cx="12" cy="12" r="8" />{P("M12 7.8c.4 2.4 1.4 3.4 3.8 3.8-2.4.4-3.4 1.4-3.8 3.8-.4-2.4-1.4-3.4-3.8-3.8 2.4-.4 3.4-1.4 3.8-3.8z")}</>,
  portfolio: <><rect x="3.5" y="7" width="17" height="12.5" rx="3" />{P("M6.5 7 15 4.3a1.5 1.5 0 0 1 2 1.4V7")}<Dot cx={16.3} cy={13.2} r={1.3} /></>,
  studio: <><rect x="3.5" y="6.5" width="12" height="11" rx="2.5" />{P("m15.5 10.5 5-2.8v8.6l-5-2.8")}<Dot cx={7} cy={10} r={1.05} /></>,
  // core concepts
  call: <>{P("M12 4a8 8 0 1 0 8 8")}{P("M12.9 7.6 9.6 12.6h3.1l-.9 3.8 3.4-5h-3.1z")}<Dot cx={18.3} cy={5.7} r={1.4} /></>,
  yes: <><circle cx="12" cy="12" r="8" />{P("m8.6 12.3 2.3 2.3 4.6-4.8")}</>,
  no: <><circle cx="12" cy="12" r="8" />{P("m9.4 9.4 5.2 5.2m0-5.2-5.2 5.2")}</>,
  proof: <>{P("M4.5 8.5V7a2.5 2.5 0 0 1 2.5-2.5h1.5M15.5 4.5H17A2.5 2.5 0 0 1 19.5 7v1.5M19.5 15.5V17a2.5 2.5 0 0 1-2.5 2.5h-1.5M8.5 19.5H7A2.5 2.5 0 0 1 4.5 17v-1.5")}{P("m8.8 12.2 2.2 2.2 4.2-4.4")}</>,
  bond: <>{P("M12 3.8 18.8 6.3v5.3c0 4.1-2.8 7.3-6.8 8.6-4-1.3-6.8-4.5-6.8-8.6V6.3z")}<circle cx="12" cy="10.8" r="1.7" />{P("M12 12.5v2.8")}</>,
  vault: <><rect x="3.8" y="4.5" width="16.4" height="14" rx="3" /><circle cx="12" cy="11.5" r="3.4" />{P("M12 8.1v1.2M12 13.7v1.2M8.6 11.5h1.2M14.2 11.5h1.2M7.5 18.5v1.5M16.5 18.5v1.5")}</>,
  perps: <>{P("M8.5 19V5.2M5 8.6l3.5-3.4L12 8.6M15.5 5v13.8M12 15.4l3.5 3.4 3.5-3.4")}</>,
  showcoin: <><circle cx="10" cy="13" r="6.5" />{P("M15.3 6.3a6.5 6.5 0 0 1 3.2 9.6")}{P("M10 9.9c.3 1.8 1.1 2.6 2.9 2.9-1.8.3-2.6 1.1-2.9 2.9-.3-1.8-1.1-2.6-2.9-2.9 1.8-.3 2.6-1.1 2.9-2.9z")}</>,
  streak: <>{P("M12 20.5c3.5 0 6-2.4 6-5.9 0-3.7-2.9-6.2-4.4-9.1-.6 2.3-1.7 3.4-2.9 4.1-.9-1-1.2-2.2-1-3.6C7.4 7.8 6 10.7 6 14.6c0 3.5 2.5 5.9 6 5.9z")}{P("M12 20.5c-1.6 0-2.8-1.1-2.8-2.7 0-1.7 1.5-2.6 2.8-4.1 1.3 1.5 2.8 2.4 2.8 4.1 0 1.6-1.2 2.7-2.8 2.7z")}</>,
  agent: <>{P("M12 3.6 19.3 7.8v8.4L12 20.4l-7.3-4.2V7.8z")}<Dot cx={9.6} cy={11.2} /><Dot cx={14.4} cy={11.2} />{P("M9.8 14.6h4.4")}</>,
  resolver: <>{P("M12 4.5v15M8.5 19.5h7M5 7.5h14")}{P("m7.5 7.5-3 5.5a3 3 0 0 0 6 0zM16.5 7.5l-3 5.5a3 3 0 0 0 6 0z")}</>,
  spark: <>{P("M11 4c.6 3.9 2.6 5.9 6.5 6.5-3.9.6-5.9 2.6-6.5 6.5-.6-3.9-2.6-5.9-6.5-6.5C8.4 9.9 10.4 7.9 11 4z")}{P("M18.5 15.5v4M16.5 17.5h4")}</>,
  // utility
  search: <><circle cx="11" cy="11" r="6.3" />{P("m19.5 19.5-3.9-3.9")}</>,
  command: <>{P("M9.5 9.5V7a2.5 2.5 0 1 0-2.5 2.5zm0 0h5m-5 0v5m5-5V7A2.5 2.5 0 1 1 17 9.5zm0 0v5m0 0V17a2.5 2.5 0 1 0 2.5-2.5zm0 0h-5m0 0V17A2.5 2.5 0 1 1 7 14.5z")}</>,
  share: <>{P("M12 14.5V4.5M8.3 7.8 12 4.2l3.7 3.6")}{P("M6 11.5v6a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-6")}</>,
  chat: <>{P("M19.5 11.6c0 3.9-3.4 7-7.5 7-1.1 0-2.2-.2-3.1-.6l-4.4 1.3 1.2-3.6a6.6 6.6 0 0 1-1.2-4.1c0-3.9 3.4-7 7.5-7s7.5 3.1 7.5 7z")}</>,
  bell: <>{P("M6.5 15.8V11a5.5 5.5 0 0 1 11 0v4.8l1.3 1.9H5.2z")}{P("M10.2 20.2a2 2 0 0 0 3.6 0")}</>,
  send: <>{P("M19.8 4.2 10.6 13.4M19.8 4.2l-5.6 15.6-3.6-6.4-6.4-3.6z")}</>,
  gift: <><rect x="4" y="8.5" width="16" height="4" rx="1.5" />{P("M5.5 12.5v5.5a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5v-5.5M12 8.5v11")}{P("M12 8.5S11 4.5 8.6 4.8C6.8 5 7.2 8.5 12 8.5zm0 0s1-4 3.4-3.7c1.8.2 1.4 3.7-3.4 3.7z")}</>,
  lock: <><rect x="5" y="10.5" width="14" height="9.5" rx="2.5" />{P("M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5")}<Dot cx={12} cy={15.2} r={1.2} /></>,
  vote: <><rect x="4.5" y="13" width="15" height="6.5" rx="2" />{P("M7 13 8.6 9.5M17 13l-1.6-3.5")}{P("m9.2 8.6 2 2 3.8-4.2")}</>,
  fund: <>{P("M12 19.3s-7.3-4.3-7.3-9.4A4 4 0 0 1 12 7.6a4 4 0 0 1 7.3 2.3c0 5.1-7.3 9.4-7.3 9.4z")}</>,
  check: <>{P("m5.2 12.6 4.4 4.4 9.2-9.6")}</>,
  close: <>{P("m6.8 6.8 10.4 10.4m0-10.4L6.8 17.2")}</>,
  arrowLeft: <>{P("M19 12H5.5M11 6.2 5.2 12l5.8 5.8")}</>,
  arrowRight: <>{P("M5 12h13.5M13 6.2l5.8 5.8-5.8 5.8")}</>,
  arrowUpRight: <>{P("M7.2 16.8 16.6 7.4M8.8 7.2h8v8")}</>,
  arrowUp: <>{P("M12 19V5.5M6.2 11 12 5.2l5.8 5.8")}</>,
  arrowDown: <>{P("M12 5v13.5M6.2 13 12 18.8l5.8-5.8")}</>,
  chevronRight: <>{P("m10 6.5 5.5 5.5-5.5 5.5")}</>,
  chevronLeft: <>{P("M14 6.5 8.5 12l5.5 5.5")}</>,
  chevronDown: <>{P("m6.5 10 5.5 5.5 5.5-5.5")}</>,
  play: <path d="M8 5.9v12.2a1.2 1.2 0 0 0 1.8 1l10-6.1a1.2 1.2 0 0 0 0-2L9.8 4.9A1.2 1.2 0 0 0 8 5.9z" fill="currentColor" stroke="none" />,
  eye: <>{P("M3 12s3.3-6.2 9-6.2S21 12 21 12s-3.3 6.2-9 6.2S3 12 3 12z")}<circle cx="12" cy="12" r="2.7" /></>,
  clock: <><circle cx="12" cy="12" r="8" />{P("M12 7.8V12l2.8 1.8")}</>,
  plus: <>{P("M12 5.5v13M5.5 12h13")}</>,
  info: <><circle cx="12" cy="12" r="8" />{P("M12 11v5")}<Dot cx={12} cy={8.2} /></>,
  download: <>{P("M12 4.5v10.5M7.8 10.8 12 15l4.2-4.2M5.5 19.5h13")}</>,
  link: <>{P("M10.2 13.8a3.8 3.8 0 0 0 5.4 0l2.8-2.8a3.8 3.8 0 0 0-5.4-5.4l-.9.9M13.8 10.2a3.8 3.8 0 0 0-5.4 0l-2.8 2.8a3.8 3.8 0 0 0 5.4 5.4l.9-.9")}</>,
  replay: <>{P("M5 12a7 7 0 1 0 2.1-5")}{P("M5 4.8V9h4.2")}</>,
  users: <><circle cx="9.2" cy="9" r="3.3" />{P("M3.8 19c.6-2.9 2.8-4.7 5.4-4.7s4.8 1.8 5.4 4.7")}{P("M15.2 5.9a3.3 3.3 0 0 1 0 6.2M17.4 14.7c1.6.6 2.6 2.1 2.9 4.3")}</>,
  trophy: <>{P("M8 4.5h8v4.8a4 4 0 0 1-8 0zM8 6.5H5.2v1.2A3.2 3.2 0 0 0 8.4 11M16 6.5h2.8v1.2a3.2 3.2 0 0 1-3.2 3.3M12 13.3v3.2M8.5 19.5h7")}</>,
  fingerprint: <>{P("M7.6 18.6c1-1.8 1.5-3.8 1.5-6.1a2.9 2.9 0 0 1 5.8 0c0 1.1-.1 2.2-.3 3.2M5.5 15c.4-.8.6-1.6.6-2.5a5.9 5.9 0 0 1 11.8 0c0 2.6-.4 5-1.3 7.2M12 12.5c0 2.9-.7 5.4-2.1 7.5M6.8 6.4a7.9 7.9 0 0 1 12.6 3.8")}</>,
  hash: <>{P("M9.8 4.5 8.2 19.5M15.8 4.5l-1.6 15M5.2 9h14M4.8 15h14")}</>,
  versus: <>{P("M5 5l8.5 8.5M5 5h3l7 7M5 5v3l7 7M15 16.5l1.5-1.5M14.8 14.8l3.7 3.7M19 5l-5 5M19 5h-3l-2.2 2.2M19 5v3l-2.2 2.2M9 16.5 7.5 15M9.2 14.8l-3.7 3.7")}</>,
  dice: <><rect x="4.5" y="4.5" width="15" height="15" rx="3.5" /><Dot cx={9} cy={9} r={1.25} /><Dot cx={12} cy={12} r={1.25} /><Dot cx={15} cy={15} r={1.25} /></>,
  sliders: <>{P("M5 7.5h7.5M17.5 7.5H19M5 16.5h1.5M11.5 16.5H19")}<circle cx="15" cy="7.5" r="2.3" /><circle cx="9" cy="16.5" r="2.3" /></>,
  trendUp: <>{P("m4.5 16.5 5-5 3.3 3.3 6.7-6.8M14.8 8h4.7v4.7")}</>,
  trendDown: <>{P("m4.5 7.5 5 5 3.3-3.3 6.7 6.8M14.8 16h4.7v-4.7")}</>,
  scan: <>{P("M4.5 8.5V7a2.5 2.5 0 0 1 2.5-2.5h1.5M15.5 4.5H17A2.5 2.5 0 0 1 19.5 7v1.5M19.5 15.5V17a2.5 2.5 0 0 1-2.5 2.5h-1.5M8.5 19.5H7A2.5 2.5 0 0 1 4.5 17v-1.5M4.5 12h15")}</>,
  keyboard: <><rect x="3" y="6" width="18" height="12" rx="2.5" /><Dot cx={7} cy={10} r={0.9} /><Dot cx={10.4} cy={10} r={0.9} /><Dot cx={13.8} cy={10} r={0.9} /><Dot cx={17.2} cy={10} r={0.9} />{P("M8 14.2h8")}</>,
  external: <>{P("M13.5 4.5h6v6M19.5 4.5l-8 8M17.5 13.8v3.7a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h3.7")}</>,
  wallet: <><rect x="3.5" y="7" width="17" height="12.5" rx="3" />{P("M6.5 7 15 4.3a1.5 1.5 0 0 1 2 1.4V7")}<Dot cx={16.3} cy={13.2} r={1.3} /></>,
  ticket: <>{P("M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1.5a2.5 2.5 0 0 0 0 5V16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1.5a2.5 2.5 0 0 0 0-5z")}{P("M14 6.5v11")}</>,
  // categories
  music: <>{P("M9 17.5V6.5l10-2v11")}<circle cx="6.8" cy="17.5" r="2.3" /><circle cx="16.8" cy="15.5" r="2.3" /></>,
  irl: <>{P("M12 20.5s-6.3-5.4-6.3-10.6a6.3 6.3 0 0 1 12.6 0c0 5.2-6.3 10.6-6.3 10.6z")}<circle cx="12" cy="9.9" r="2.3" /></>,
  gaming: <>{P("M8 7.5h8a4.5 4.5 0 0 1 4.4 5.4l-.6 3a2.3 2.3 0 0 1-3.9 1.2L14.4 15.6H9.6l-1.5 1.5a2.3 2.3 0 0 1-3.9-1.2l-.6-3A4.5 4.5 0 0 1 8 7.5z")}{P("M8.3 10.3v3M6.8 11.8h3")}<Dot cx={15.5} cy={10.8} r={1} /><Dot cx={17} cy={12.6} r={1} /></>,
  gameshow: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3.6" />{P("M12 4v2.4M12 17.6V20M4 12h2.4M17.6 12H20M6.3 6.3l1.7 1.7M16 16l1.7 1.7M17.7 6.3 16 8M8 16l-1.7 1.7")}</>,
  tv: <><rect x="3.5" y="7" width="17" height="12" rx="2.5" />{P("M8.5 3.8 12 7l3.5-3.2")}</>,
  sports: <><circle cx="12" cy="12" r="8" />{P("M4 12h16M12 4c2.3 2.2 3.4 4.8 3.4 8s-1.1 5.8-3.4 8M12 4c-2.3 2.2-3.4 4.8-3.4 8s1.1 5.8 3.4 8")}</>,
  loader: <>{P("M12 4a8 8 0 1 0 8 8")}</>,
  grid: <><rect x="4.5" y="4.5" width="6" height="6" rx="1.8" /><rect x="13.5" y="4.5" width="6" height="6" rx="1.8" /><rect x="4.5" y="13.5" width="6" height="6" rx="1.8" /><rect x="13.5" y="13.5" width="6" height="6" rx="1.8" /></>,
} as const;

export type IconName = keyof typeof glyphs;

/** Optical stroke: thinner relative stroke as the icon grows, so weight looks constant. */
const strokeFor = (size: number) => (size <= 14 ? 2.1 : size <= 16 ? 1.95 : size <= 20 ? 1.8 : size <= 24 ? 1.7 : 1.55);

export function Icon({ name, size = 18, strokeWidth, className, ...rest }: { name: IconName; size?: number; strokeWidth?: number } & Omit<SVGProps<SVGSVGElement>, "name">) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth ?? strokeFor(size)} strokeLinecap="round" strokeLinejoin="round"
      aria-hidden className={cn("shrink-0", className)} {...rest}>
      {glyphs[name]}
    </svg>
  );
}
export const iconNames = Object.keys(glyphs) as IconName[];
