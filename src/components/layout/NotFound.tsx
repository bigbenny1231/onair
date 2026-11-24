import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { Page } from "./Shell";

/** A route param that names nothing real: say so and offer the way back, with no order panel behind it. */
export function NotFound({ what, back, label }: { what: string; back: string; label: string }) {
  return (
    <Page className="pt-16">
      <div className="mx-auto grid max-w-[520px] place-items-center rounded-[20px] border border-dashed border-line-2 px-6 py-16 text-center">
        <Icon name="info" size={28} className="text-fg-4" />
        <h1 className="mt-3 text-[18px] font-semibold tracking-[-0.02em]">That {what} doesn't exist</h1>
        <p className="mt-1.5 text-[13.5px] text-fg-3">The link may be old or mistyped.</p>
        <Link to={back} className="press mt-5 inline-flex h-10 items-center gap-1.5 rounded-full bg-fg-1 px-5 text-[13.5px] font-semibold text-ink-0"><Icon name="arrowLeft" size={14} />{label}</Link>
      </div>
    </Page>
  );
}
