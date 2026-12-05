import { useEffect, useRef, useState } from "react";
import { AreaSeries, type AutoscaleInfo, ColorType, CrosshairMode, LineStyle, createChart, type IChartApi, type ISeriesApi, type MouseEventParams, type UTCTimestamp } from "lightweight-charts";
import { tokens } from "@/design/tokens";
import { useIsMobile } from "@/hooks";

/** An autoscale range widened to at least `span` around its middle (null stays null). */
export function widenTo(info: AutoscaleInfo | null, span: number): AutoscaleInfo | null {
  if (!info?.priceRange) return info;
  const { minValue, maxValue } = info.priceRange;
  if (maxValue - minValue >= span) return info;
  const mid = (minValue + maxValue) / 2;
  return { ...info, priceRange: { minValue: mid - span / 2, maxValue: mid + span / 2 } };
}

/**
 * TradingView lightweight-charts with Onair styling.
 * - Floating crosshair tooltip (value + time + change vs. first point), follows mouse or finger.
 * - Touch: horizontal drag scrubs, vertical drag scrolls the page, pinch zooms.
 * - `subscribe` streams live points (the mock emits 1/s).
 * Attribution to TradingView is rendered visibly under every chart (Apache-2.0 NOTICE).
 */
export function LiveChart({ data, subscribe, color = tokens.color.yes.DEFAULT, height = 360, mobileHeight, suffix = "¢", priceLine, decimals = 1, axis = "time", minSpan }: {
  data: { time: number; value: number }[]; subscribe?: (cb: (p: { time: number; value: number }) => void) => () => void; color?: string; height?: number; mobileHeight?: number; axis?: "time" | "date"; suffix?: string; priceLine?: { price: number; title: string; color: string }; decimals?: number;
  /** The price axis spans at least this much around the data (a flat 50¢ with a 0.0001¢ wiggle must not fill the chart as a cliff). */
  minSpan?: number;
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi>();
  const series = useRef<ISeriesApi<"Area">>();
  const mobile = useIsMobile();
  const h = mobile ? mobileHeight ?? Math.round(height * 0.72) : height;
  const [tip, setTip] = useState<{ x: number; y: number; v: number; t: number } | null>(null);
  const first = data[0]?.value ?? 0;
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      height: h, autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: tokens.color.fg[3], fontFamily: "Geist Mono Variable, monospace", fontSize: mobile ? 12 : 11, attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: "rgba(255,255,255,.045)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.16, bottom: 0.08 }, minimumWidth: mobile ? 52 : 60 },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: mobile ? 2 : 4, tickMarkFormatter: (t: number) => { const d = new Date(t * 1000); return axis === "date" ? d.toLocaleDateString([], { month: "short", day: "numeric" }) : `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`; } },
      crosshair: { mode: CrosshairMode.Magnet, vertLine: { color: "rgba(255,255,255,.3)", width: 1, style: LineStyle.Dashed, labelVisible: false }, horzLine: { color: "rgba(255,255,255,.2)", width: 1, style: LineStyle.Dashed, labelBackgroundColor: tokens.color.ink[4] } },
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: false, mouseWheel: false, pinch: true },
      kineticScroll: { touch: true, mouse: false },
      localization: { priceFormatter: (p: number) => `${p.toFixed(decimals)}${suffix}` },
    });
    const s = c.addSeries(AreaSeries, { lineColor: color, lineWidth: 2, topColor: `${color}55`, bottomColor: `${color}00`, priceLineVisible: true, priceLineColor: color, priceLineStyle: LineStyle.Dotted, lastValueVisible: true, crosshairMarkerRadius: 5, crosshairMarkerBorderColor: "#fff", crosshairMarkerBackgroundColor: color, lastPriceAnimation: 1,
      ...(minSpan ? { autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => widenTo(base(), minSpan) } : {}) });
    s.setData(data.map((d) => ({ time: d.time as UTCTimestamp, value: d.value })));
    if (priceLine) s.createPriceLine({ price: priceLine.price, color: priceLine.color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: priceLine.title });
    c.timeScale().fitContent();
    const onMove = (p: MouseEventParams) => {
      const d = p.seriesData.get(s) as { value: number } | undefined;
      if (!p.point || !d || p.time == null) { setTip(null); return; }
      const y = s.priceToCoordinate(d.value) ?? p.point.y;
      setTip({ x: p.point.x, y, v: d.value, t: p.time as number });
    };
    c.subscribeCrosshairMove(onMove);
    chart.current = c; series.current = s;
    let last = data[data.length - 1]?.time ?? 0;
    const off = subscribe?.((p) => { if (p.time <= last) return; last = p.time; s.update({ time: p.time as UTCTimestamp, value: p.value }); });
    return () => { off?.(); c.unsubscribeCrosshairMove(onMove); c.remove(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [color, h, mobile]);
  const w = el.current?.clientWidth ?? 600;
  const delta = tip ? tip.v - first : 0;
  return (
    <div>
      <div className="relative" style={{ height: h }}>
        <div ref={el} style={{ height: h }} className="w-full touch-pan-y" />
        {tip && (
          <div className="pointer-events-none absolute z-10 rounded-[10px] border border-line-2 bg-ink-2/90 px-2.5 py-1.5 shadow-float backdrop-blur-md"
            style={{ left: Math.min(Math.max(tip.x + 14, 4), w - 150), top: Math.max(4, tip.y - 58) }}>
            <div className="num text-[15px] font-semibold leading-tight">{tip.v.toFixed(decimals)}{suffix}</div>
            <div className="num mt-0.5 flex gap-2 text-[11px]"><span className={delta >= 0 ? "text-yes" : "text-no"}>{delta >= 0 ? "+" : ""}{delta.toFixed(decimals)}</span><span className="text-fg-3">{(axis === "date" ? new Date(tip.t * 1000).toLocaleDateString([], { month: "short", day: "numeric" }) : new Date(tip.t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}</span></div>
          </div>
        )}
      </div>
      <div className="mt-1 flex justify-end"><a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer" className="text-[10.5px] text-fg-4 transition-colors hover:text-fg-2">Charts by TradingView</a></div>
    </div>
  );
}
