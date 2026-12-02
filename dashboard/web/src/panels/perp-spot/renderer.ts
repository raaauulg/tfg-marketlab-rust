// Perpetual vs spot, streamed into uPlot. Two views, never two axes: the basis (V − mid, in basis points)
// with its zero line, or the two prices (the spot mid as a solid line, V as a dotted one) on one price axis.
// The time marks of the session (injections such as a shock to the perpetual, alerts, warm-up) are drawn
// over the plot.

import { marksInWindow, useMarks } from "../../core/marks";
import type { FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { hexToRgb, readTheme, type Theme } from "../../ui";
import { decimateMinMax } from "../shared/decimate";
import { drawTimeMarks, topLegendInset, watchMarks } from "../shared/marks";
import { renderFlags, type PanelRenderer } from "../shared/renderer";
import { fixInstant } from "../shared/instant";
import { axisLabelRegistry, chartPadding, cursor, idleLegend, sharedCursorLine, streamData, timeAxis, uPlot, valueAxis } from "../shared/uplot";
import { BasisEstimator, finiteMean, perpSeries } from "./perpData";

export type PerpView = "basis" | "prices";

export interface PerpSummary {
  /** Latest basis, in basis points (NaN without one). */
  nowBp: number;
  /** Mean basis over the window, in basis points. */
  meanBp: number;
  /** Basis used, in ticks, and whether it was estimated. */
  basisTicks: number;
  estimated: boolean;
  /** True before the first reference print. */
  waiting: boolean;
}

/** A token colour with an alpha, for a wash under a line (the value itself stays in the tokens). */
function withAlpha(colour: string, alpha: number): string {
  if (!colour.startsWith("#")) return colour;
  const [r, g, b] = hexToRgb(colour);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export class PerpSpotRenderer implements PanelRenderer {
  readonly id = "perp-spot";

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly host: HTMLDivElement;
  private chart: uPlot | null = null;
  private t: Translate;
  private fmt: Formatters;
  private view: PerpView = "basis";
  private spanQuanta = 600;
  private width = 0;
  private height = 0;
  private seenVersion = -1;
  private dirty = true;
  private readonly estimator = new BasisEstimator();
  private readonly stopMarks: () => void;
  summary: PerpSummary = { nowBp: Number.NaN, meanBp: Number.NaN, basisTicks: Number.NaN, estimated: false, waiting: true };

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters) {
    this.store = store;
    this.t = t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.host = document.createElement("div");
    this.host.className = "ml-chart";
    container.appendChild(this.host);
    this.stopMarks = watchMarks(() => (this.dirty = true));
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.rebuild();
  }

  setView(view: PerpView, windowS: number): void {
    const span = Math.max(10, Math.round((windowS * 1e9) / this.store.quantumNs));
    if (view === this.view && span === this.spanQuanta) return;
    const rebuild = view !== this.view;
    this.view = view;
    this.spanQuanta = span;
    if (rebuild) this.rebuild();
    this.dirty = true;
  }

  resize(width: number, height: number): void {
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    if (!this.chart) this.rebuild();
    else this.chart.setSize({ width: this.width, height: this.height });
    this.dirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.rebuild();
  }

  dispose(): void {
    this.stopMarks();
    this.chart?.destroy();
    this.chart = null;
    this.host.remove();
  }

  /** The basis in ticks: the feed's, or the running estimate. */
  private basis(): { ticks: number; estimated: boolean } {
    const given = this.store.feed.ref_base_ticks;
    const estimate = this.estimator.update(this.store);
    if (typeof given === "number" && Number.isFinite(given)) return { ticks: given, estimated: false };
    return { ticks: estimate, estimated: true };
  }

  frame(): boolean {
    const chart = this.chart;
    if (!chart) return false;
    if (this.store.version === this.seenVersion && !this.dirty) return false;
    if (this.store.touch.t.total === 0) return false;
    this.seenVersion = this.store.version;
    this.dirty = false;
    const basis = this.basis();
    const series = perpSeries(this.store, this.spanQuanta, basis.ticks);
    const t = series.t;
    const last = t[t.length - 1];
    const spanSeconds = (this.spanQuanta * this.store.quantumNs) / 1e9;
    const xMin = t.length < this.spanQuanta ? t[0] : last - spanSeconds;
    const ys = this.view === "basis" ? [series.bp] : [series.mid, series.v];
    const reduced = decimateMinMax(t, ys, xMin, last, this.width);
    streamData(chart, [reduced.x, ...reduced.ys] as uPlot.AlignedData, xMin, last);
    const nowBp = series.bp.length > 0 ? series.bp[series.bp.length - 1] : Number.NaN;
    this.summary = {
      nowBp,
      meanBp: finiteMean(series.bp),
      basisTicks: basis.ticks,
      estimated: basis.estimated,
      waiting: !series.bp.some((value) => value === value),
    };
    if (renderFlags.forceFinish) chart.ctx.getImageData(0, 0, 1, 1);
    return true;
  }

  private rebuild(): void {
    if (this.width < 2 || this.height < 2) return;
    this.chart?.destroy();
    const { theme, fmt, t } = this;
    const time: uPlot.Series = { label: t("agents.perp.series.time"), value: (_u, value) => (value === null ? "–" : fmt.axisTime(value)) };
    const series: uPlot.Series[] =
      this.view === "basis"
        ? [
            time,
            {
              label: t("agents.perp.series.basis"),
              stroke: theme.seriesA,
              width: theme.lineWidth,
              fill: withAlpha(theme.ink2, 0.1),
              points: { show: false },
              value: (_u, value) => (value === null ? "–" : t("agents.perp.bpValue", { v: fmt.fixed(value, 2) })),
            },
          ]
        : [
            time,
            {
              label: t("agents.perp.series.mid"),
              stroke: theme.seriesMid,
              width: theme.lineWidth,
              points: { show: false },
              value: (_u, value) => (value === null ? "–" : fmt.fixed(value, 2)),
            },
            {
              label: t("agents.perp.series.v"),
              stroke: theme.seriesReference,
              width: theme.lineWidth,
              dash: [theme.dotDash * (devicePixelRatio || 1), (theme.dotGap + theme.lineWidth) * (devicePixelRatio || 1)],
              cap: "round",
              points: { show: false },
              value: (_u, value) => (value === null ? "–" : fmt.fixed(value, 2)),
            },
          ];
    const yFormat = this.view === "basis" ? (value: number) => fmt.compact(value) : (value: number) => fmt.fixed(value, 2);
    this.chart = new uPlot(
      {
        width: this.width,
        height: this.height,
        padding: chartPadding(theme),
        scales: {
          x: { time: false },
          // The basis axis always shows its zero and at least ±1 bp.
          y:
            this.view === "basis"
              ? {
                  range: (_u, min, max) => {
                    const lo = Math.min(-1, Math.floor((min ?? 0) * 2) / 2);
                    const hi = Math.max(1, Math.ceil((max ?? 0) * 2) / 2);
                    return [lo, hi];
                  },
                }
              : {},
        },
        series,
        axes: [timeAxis(theme, fmt.axisTime), valueAxis(theme, yFormat, theme.axisWidth)],
        cursor: cursor(theme),
        legend: { show: true, live: true },
        plugins: [idleLegend(), axisLabelRegistry(), sharedCursorLine(theme, "perp-spot", (ns) => fixInstant(this.store, ns))],
        hooks: { draw: [(chart) => this.drawOverlay(chart)] },
      },
      this.view === "basis" ? [[], []] : [[], [], []],
      this.host,
    );
    this.dirty = true;
  }

  /** The zero line of the basis and the time marks of the session. */
  private drawOverlay(chart: uPlot): void {
    const scale = chart.scales.x;
    if (scale.min == null || scale.max == null) return;
    const { left, top, width, height } = chart.bbox;
    const dpr = devicePixelRatio || 1;
    const ctx = chart.ctx;
    if (this.view === "basis") {
      const y = Math.round(chart.valToPos(0, "y", true)) + 0.5;
      if (y >= top && y <= top + height) {
        ctx.save();
        ctx.strokeStyle = this.theme.axis;
        ctx.lineWidth = Math.max(1, this.theme.hairline * dpr);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(left + width, y);
        ctx.stroke();
        ctx.restore();
      }
    }
    const marks = marksInWindow(useMarks.getState().marks, scale.min * 1e9, scale.max * 1e9, this.store.feed.feed);
    // Measured from the top of the plot (the overlay of uPlot sits on it), in CSS pixels.
    const inset = topLegendInset(chart.over);
    drawTimeMarks(ctx, this.theme, marks, (ns) => chart.valToPos(ns / 1e9, "x", true), { left, top, width, height }, this.t, dpr, 0, inset);
  }
}
