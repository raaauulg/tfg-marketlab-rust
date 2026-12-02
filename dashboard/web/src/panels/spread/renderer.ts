// Spread: the per-quantum spread and its one-second mean, streamed into uPlot.

import { marksInWindow, useMarks } from "../../core/marks";
import type { FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { readTheme, type Theme } from "../../ui";
import { decimateMinMax } from "../shared/decimate";
import { drawTimeMarks, topLegendInset, watchMarks } from "../shared/marks";
import { fixInstant } from "../shared/instant";
import { renderFlags, type PanelRenderer } from "../shared/renderer";
import { axisLabelRegistry, chartPadding, cursor, idleLegend, plotSurface, sharedCursorLine, streamData, timeAxis, uPlot, valueAxis } from "../shared/uplot";

export class SpreadChartRenderer implements PanelRenderer {
  readonly id = "spread";

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly host: HTMLDivElement;
  private chart: uPlot | null = null;
  private t: Translate;
  private fmt: Formatters;
  /** Visible span, in quanta. */
  private spanQuanta = 600;
  private width = 0;
  private height = 0;
  private seenVersion = -1;
  private dirty = true;
  private readonly stopMarks: () => void;
  /** Points handed to uPlot per series in the latest paint (after the reduction per pixel). */
  lastPoints = 0;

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

  setWindowSeconds(seconds: number): void {
    this.spanQuanta = Math.max(10, Math.round((seconds * 1e9) / this.store.quantumNs));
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

  frame(): boolean {
    const chart = this.chart;
    if (!chart) return false;
    const touch = this.store.touch;
    if (this.store.version === this.seenVersion && !this.dirty) return false;
    if (touch.t.total === 0) return false;
    this.seenVersion = this.store.version;
    this.dirty = false;
    const t = touch.t.tail(this.spanQuanta);
    const last = t[t.length - 1];
    const spanSeconds = (this.spanQuanta * this.store.quantumNs) / 1e9;
    // Until the window is full it starts at the first sample, so the axis never shows times before the session.
    const xMin = t.length < this.spanQuanta ? t[0] : last - spanSeconds;
    // Long windows are reduced to the extremes of each pixel column before uPlot sees them.
    const reduced = decimateMinMax(t, [touch.spread.tail(this.spanQuanta), touch.spreadMean.tail(this.spanQuanta)], xMin, last, this.width);
    this.lastPoints = reduced.x.length;
    streamData(chart, [reduced.x, ...reduced.ys] as uPlot.AlignedData, xMin, last);
    if (renderFlags.forceFinish) chart.ctx.getImageData(0, 0, 1, 1);
    return true;
  }

  private rebuild(): void {
    if (this.width < 2 || this.height < 2) return;
    this.chart?.destroy();
    const { theme, fmt, t } = this;
    this.chart = new uPlot(
      {
        width: this.width,
        height: this.height,
        padding: chartPadding(theme),
        scales: {
          x: { time: false },
          // The spread is one tick nearly always: keep the axis from zero to at least three ticks.
          y: { range: (_u, _min, max) => [0, Math.max(3, Math.ceil((max ?? 0) + 0.5))] },
        },
        series: [
          { label: t("panel.spread.series.time"), value: (_u, value) => (value === null ? "–" : fmt.axisTime(value)) },
          {
            label: t("panel.spread.series.spread"),
            stroke: theme.seriesA,
            width: theme.lineWidth,
            paths: uPlot.paths.stepped?.({ align: 1 }),
            points: { show: false },
            value: (_u, value) => (value === null ? "–" : fmt.compact(value)),
          },
          {
            label: t("panel.spread.series.mean"),
            stroke: theme.seriesMuted,
            width: theme.lineWidth,
            points: { show: false },
            value: (_u, value) => (value === null ? "–" : fmt.fixed(value, 2)),
          },
        ],
        axes: [timeAxis(theme, fmt.axisTime), valueAxis(theme, (value) => fmt.compact(value), theme.axisWidthNarrow)],
        cursor: cursor(theme),
        legend: { show: true, live: true },
        plugins: [plotSurface(theme), idleLegend({ hide: true }), axisLabelRegistry(), sharedCursorLine(theme, "spread", (ns) => fixInstant(this.store, ns))],
        hooks: { draw: [(chart) => this.drawMarks(chart)] },
      },
      [[], [], []],
      this.host,
    );
    this.dirty = true;
  }

  /** The time marks of the session (warm-up, injections, alerts) over the plot. */
  private drawMarks(chart: uPlot): void {
    const scale = chart.scales.x;
    if (scale.min == null || scale.max == null) return;
    const marks = marksInWindow(useMarks.getState().marks, scale.min * 1e9, scale.max * 1e9, this.store.feed.feed);
    const { left, top, width, height } = chart.bbox;
    const dpr = devicePixelRatio || 1;
    // Measured from the top of the plot (the overlay of uPlot sits on it), in CSS pixels.
    const inset = topLegendInset(chart.over);
    drawTimeMarks(chart.ctx, this.theme, marks, (ns) => chart.valToPos(ns / 1e9, "x", true), { left, top, width, height }, this.t, dpr, 0, inset);
  }
}
