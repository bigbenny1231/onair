/** Data-bound conveniences: resolve a coin / creator by id and render its mark consistently. */
import { api, coins } from "@/data";
import { CoinMark, CreatorMark, tierForHolders } from "./index";

export function Coin({ sym, size = 40, ring, className }: { sym: string; size?: number; ring?: boolean; className?: string }) {
  const c = coins.find((x) => x.sym === sym);
  return <CoinMark sym={sym} hue={c?.hue ?? "#888"} tier={c ? tierForHolders(c.holders) : "bronze"} size={size} ring={ring} className={className} />;
}
export function Creator({ id, size = 40, live, verified = true, className }: { id: string; size?: number; live?: boolean; verified?: boolean; className?: string }) {
  const c = api.streams.creator(id);
  if (!c) return null;
  return <CreatorMark name={c.name} hue={c.hue} size={size} live={live} verified={verified && c.verified} className={className} />;
}
