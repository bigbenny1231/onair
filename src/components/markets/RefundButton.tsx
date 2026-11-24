import { useState } from "react";
import { api, money } from "@/data";
import type { SegmentMarket } from "@/data/types";
import { Button } from "@/components/ui";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";

/** The window a voided market still refunds in, in plain words. */
export function refundNote(m: SegmentMarket, now = Date.now()): string {
  const left = (m.refundEndsAt ?? 0) - now;
  // Wave 1h: once the window closes the pool settles to one side; late holders of the other side get nothing.
  if (left <= 0) return "Void · the refund window has closed; late shares may pay nothing";
  const days = Math.floor(left / 86_400_000), hours = Math.floor((left % 86_400_000) / 3_600_000);
  return `Void · each YES or NO share refunds 0.5 · ${days ? `${days}d ` : ""}${hours}h left, then only one side pays`;
}

/** Refund on a voided market: every YES and NO share held goes back for 0.5 each (onair_markets refund_void). */
export function RefundButton({ m, className, onDone }: { m: SegmentMarket; className?: string; onDone?: () => void }) {
  const { toast, mode } = useUI();
  const [busy, setBusy] = useState(false);
  const open = (m.refundEndsAt ?? 0) > Date.now();
  const refund = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.markets.refund({ id: m.id, mode });
      toast({ title: `Refunded ${money(r.refunded, mode)}`, body: `${m.question} was voided: each YES or NO share refunds 0.5`, tone: "neutral" });
      onDone?.();
    } catch (e) {
      toast({ title: (e as Error).message, tone: "no" });
    }
    setBusy(false);
  };
  return <Button size="sm" variant="secondary" disabled={busy || !open} onClick={refund} className={cn("h-9 w-full", className)} aria-label={`Refund ${m.question}`}>{busy ? "Refunding…" : "Refund"}</Button>;
}
