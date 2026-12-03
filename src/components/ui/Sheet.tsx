import { type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Drawer } from "vaul";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { useIsMobile } from "@/hooks";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";

/**
 * One sheet API: a draggable bottom drawer on mobile (vaul), a centred spring-animated dialog on desktop.
 */
export function Sheet({ open, onClose, title, children, wide, className, hideClose, handleOnly }: { handleOnly?: boolean; open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean; className?: string; hideClose?: boolean }) {
  const mobile = useIsMobile();
  if (mobile) {
    return (
      <Drawer.Root open={open} onOpenChange={(o) => !o && onClose()} shouldScaleBackground={false} handleOnly={handleOnly}>
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-[80] bg-black/60 backdrop-blur-[2px]" />
          <Drawer.Content aria-describedby={undefined} className={cn("glass-strong fixed inset-x-0 bottom-0 z-[81] flex max-h-[92dvh] flex-col rounded-t-[28px] border-b-0 outline-none", className)}>
            {handleOnly ? <Drawer.Handle className="!mx-auto !mb-1 !mt-2.5 !h-1.5 !w-10 shrink-0 !rounded-full !bg-white/20" /> : <div className="mx-auto mb-1 mt-2.5 h-1.5 w-10 shrink-0 rounded-full bg-white/20" />}
            <Drawer.Title className="sr-only">{title}</Drawer.Title>
            <div className="thin-scroll overflow-y-auto px-5 pb-[calc(20px+var(--safe-b))] pt-2">{children}</div>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    );
  }
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <motion.div className="fixed inset-0 z-[80] flex items-start justify-center overflow-y-auto bg-black/55 p-4 backdrop-blur-[6px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
                <Dialog.Content asChild forceMount aria-describedby={undefined}>
                  <motion.div initial={{ opacity: 0, y: 28, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12, scale: 0.98, transition: { duration: 0.18 } }} transition={spring.smooth}
                    className={cn("glass-strong relative my-auto w-full overflow-hidden rounded-[28px] p-7 shadow-float outline-none", wide ? "max-w-[880px]" : "max-w-[480px]", className)}>
                    <Dialog.Title className="sr-only">{title}</Dialog.Title>
                    {!hideClose && <Dialog.Close className="absolute right-5 top-5 z-10 grid h-9 w-9 place-items-center rounded-full bg-white/[.06] text-fg-2 transition hover:bg-white/[.12] hover:text-fg-1" aria-label="Close"><Icon name="close" size={16} /></Dialog.Close>}
                    {children}
                  </motion.div>
                </Dialog.Content>
              </motion.div>
            </Dialog.Overlay>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
}
