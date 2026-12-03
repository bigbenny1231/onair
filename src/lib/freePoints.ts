import { api } from "@/data";
import type { Toast } from "@/state/ui";

/**
 * The free points on a phone: the header balance pill that connects the Play burner is hidden there, so the call sheet and the wallet page
 * ask the wallet to connect again. That tops up fee SOL and claims today's daily points; a claim already made today does nothing.
 */
export async function getFreePoints(notify: (t: Omit<Toast, "id">) => void): Promise<void> {
  const connect = api.wallet.connect;
  if (!connect) return;
  const before = api.wallet.get().balance.play;
  try { await connect(); } catch (e) { notify({ title: "Couldn't get points", body: (e as Error).message, tone: "no" }); return; }
  if (api.wallet.get().balance.play <= before) notify({ title: "No new points yet: the free 1,000 refill comes once a day.", tone: "neutral" });
}
