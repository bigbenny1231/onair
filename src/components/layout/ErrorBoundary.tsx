import { Component, type ReactNode } from "react";
import { Icon } from "@/components/icons";

/** Route-level safety net: a dropped chunk or a thrown render shows a calm "signal lost" card, not a white screen. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="mx-auto grid min-h-[60vh] max-w-[440px] place-items-center px-6 text-center">
        <div>
          <span className="mx-auto grid h-14 w-14 place-items-center rounded-[18px] bg-tally-soft text-tally"><Icon name="live" size={26} /></span>
          <h1 className="mt-5 text-[26px] font-semibold tracking-[-0.03em]">Signal lost</h1>
          <p className="mt-2 text-[14px] text-fg-3">This screen didn't load. Your positions are safe.</p>
          <button onClick={() => location.reload()} className="press mt-6 inline-flex h-11 items-center gap-2 rounded-full bg-fg-1 px-5 text-[14px] font-semibold text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally focus-visible:ring-offset-2 focus-visible:ring-offset-ink-0"><Icon name="replay" size={16} />Reload</button>
        </div>
      </div>
    );
  }
}
