import { useEffect, useRef } from "react";
import { AreaSeries, ColorType, CrosshairMode, LineStyle, createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { tokens } from "@/design/tokens";

/**
 * Thin wrapper around TradingView lightweight-charts with Onair styling.
 * `data` seeds the series; `subscribe` streams live points (the mock emits 1/s).
 */
export function LiveChart({ data, subscribe, color = tokens.color.yes.DEFAULT, height = 360, suffix = "¢", priceLine }: {
  data: { time: number; value: number }[]; subscribe?: (cb: (p: { time: number; value: number }) => void) => () => void; color?: string; height?: number; suffix?: string; priceLine?: { price: number; title: string; color: string };
}) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi>();
  const series = useRef<ISeriesApi<"Area">>();
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      height, autoSize: true,
      layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: tokens.color.fg[3], fontFamily: "Geist Mono Variable, monospace", fontSize: 11, attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: "rgba(255,255,255,.045)" } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { mode: CrosshairMode.Magnet, vertLine: { color: "rgba(255,255,255,.25)", width: 1, style: LineStyle.Dashed, labelBackgroundColor: tokens.color.ink[4] }, horzLine: { color: "rgba(255,255,255,.25)", width: 1, style: LineStyle.Dashed, labelBackgroundColor: tokens.color.ink[4] } },
      handleScale: { axisPressedMouseMove: false }, localization: { priceFormatter: (p: number) => `${p.toFixed(1)}${suffix}` },
    });
    const s = c.addSeries(AreaSeries, { lineColor: color, lineWidth: 2, topColor: `${color}55`, bottomColor: `${color}00`, priceLineVisible: true, priceLineColor: color, priceLineStyle: LineStyle.Dotted, lastValueVisible: true, crosshairMarkerRadius: 5, crosshairMarkerBorderColor: "#fff", crosshairMarkerBackgroundColor: color, lastPriceAnimation: 1 });
    s.setData(data.map((d) => ({ time: d.time as UTCTimestamp, value: d.value })));
    if (priceLine) s.createPriceLine({ price: priceLine.price, color: priceLine.color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: priceLine.title });
    c.timeScale().fitContent();
    chart.current = c; series.current = s;
    let last = data[data.length - 1]?.time ?? 0;
    const off = subscribe?.((p) => { if (p.time <= last) return; last = p.time; s.update({ time: p.time as UTCTimestamp, value: p.value }); });
    return () => { off?.(); c.remove(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [color, height]);
  return <div ref={el} style={{ height }} className="w-full" />;
}
