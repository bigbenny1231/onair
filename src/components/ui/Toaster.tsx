import { AnimatePresence, motion } from "framer-motion";
import { CheckCircle2, Info, Radio, XCircle } from "lucide-react";
import { useUI } from "@/state/ui";
import { spring } from "@/design/tokens";
import { cn } from "@/lib/cn";

export function Toaster() {
  const toasts = useUI((s) => s.toasts);
  const dismiss = useUI((s) => s.dismiss);
  return (
    <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-[calc(92px+var(--safe-b))] z-[95] flex flex-col items-center gap-2 px-4 md:bottom-6 md:items-end md:pr-6">
      <AnimatePresence initial={false}>
        {toasts.map((t) => {
          const Icon = t.tone === "yes" ? CheckCircle2 : t.tone === "no" ? XCircle : t.tone === "tally" ? Radio : Info;
          return (
            <motion.button layout key={t.id} onClick={() => dismiss(t.id)} initial={{ opacity: 0, y: 24, scale: 0.92 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.18 } }} transition={spring.bouncy}
              className="glass-strong pointer-events-auto flex w-full max-w-[380px] items-start gap-3 rounded-[18px] px-4 py-3 text-left shadow-float">
              <Icon size={18} className={cn("mt-0.5 shrink-0", t.tone === "yes" && "text-yes", t.tone === "no" && "text-no", t.tone === "tally" && "text-tally", (!t.tone || t.tone === "neutral") && "text-fg-2")} />
              <span className="min-w-0"><span className="block text-[14px] font-semibold">{t.title}</span>{t.body && <span className="num mt-0.5 block truncate text-[12px] text-fg-3">{t.body}</span>}</span>
            </motion.button>
          );
        })}
      </AnimatePresence>
    </div>
  );
}
