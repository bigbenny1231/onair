import { api } from "@/data";
import type { Toast } from "@/state/ui";
import { plainError } from "./rpcErrors";

/**
 * The free points on a phone: the header balance pill that connects the Play burner is hidden there, so the call sheet and the wallet page
 * ask the wallet for them. That tops up fee SOL and claims today's daily points. The wallet says what happened: "once a day" is told only
 * when the program really answered AlreadyClaimedToday; a faucet that is down or limited is said as that.
 */
export async function getFreePoints(notify: (t: Omit<Toast, "id">) => void): Promise<void> {
  const free = api.wallet.freePoints;
  if (free) {
    try {
      const r = await free();
      if (r.sol === "failed") { notify({ title: "Couldn't get fee SOL", body: r.error ?? "The devnet faucet is busy. Try again in a minute.", tone: "no" }); return; }
      if (r.points === "failed") { notify({ title: "Couldn't get points", body: r.error ?? "Try again in a moment.", tone: "no" }); return; }
      if (r.points === "already") notify({ title: "You already took today's free points. The next 1,000 come tomorrow.", tone: "neutral" });
      else if (r.sol === "funded" && r.points !== "claimed") notify({ title: "Fee SOL added", tone: "neutral" });
    } catch (e) { notify({ title: "Couldn't get points", body: plainError(e), tone: "no" }); }
    return;
  }
  const connect = api.wallet.connect;
  if (!connect) return;
  const before = api.wallet.get().balance.play;
  try { await connect(); } catch (e) { notify({ title: "Couldn't get points", body: plainError(e), tone: "no" }); return; }
  if (api.wallet.get().balance.play <= before) notify({ title: "No new points yet: the free 1,000 refill comes once a day.", tone: "neutral" });
}
