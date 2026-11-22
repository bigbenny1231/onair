import { cn } from "@/lib/cn";
export function Lamp({ size = 14, className }: { size?: number; className?: string }) {
  return <span aria-hidden className={cn("tally-lamp inline-block shrink-0 rounded-full", className)} style={{ width: size, height: size }} />;
}
export function Logo({ className, compact }: { className?: string; compact?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)} aria-label="Onair">
      <span className="relative grid h-8 w-8 place-items-center rounded-[10px] bg-[radial-gradient(circle_at_50%_40%,#2a120a,#0e0e12_70%)] ring-1 ring-white/10"><Lamp size={12} /></span>
      {!compact && <span className="display text-[21px] font-[680] tracking-[-0.055em] text-fg-1">onair</span>}
    </span>
  );
}
