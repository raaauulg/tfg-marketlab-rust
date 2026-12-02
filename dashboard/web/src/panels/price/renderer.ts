// Price: candles of the trades with the mid and the reference price, on uPlot.
//
// uPlot draws the axes, the two lines, the cursor and the legend; the candles are painted by a hook of ours on
// uPlot's canvas, between the grid and the lines.

import { marksInWindow, useMarks } from "../../core/marks";
import type { CandleIntervalS, FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { readTheme, type Theme } from "../../ui";
import { drawTimeMarks, labelHeadroom, topLegendInset, watchMarks } from "../shared/marks";
import { fixInstant } from "../shared/instant";
import { renderFlags, type PanelRenderer } from "../shared/renderer";
import { axisLabelRegistry, chartPadding, cursor, idleLegend, plotSurface, sharedCursorLine, streamData, timeAxis, uPlot, valueAxis } from "../shared/uplot";

/** Index of the series in the aligned data. */
const OPEN = 1;
const HIGH = 2;
const LOW = 3;
const CLOSE = 4;
/** Share of its pitch that the body of a candle takes. */
const BODY_SHARE = 0.7;

export class PriceChartRenderer implements PanelRenderer {
  readonly id = "price";

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly host: HTMLDivElement;
  private chart: uPlot | null = null;
  /** Height of the legend laid over the top of the plot, in CSS pixels (kept free of candles). */
  private legendInset = 0;
  private t: Translate;
  private fmt: Formatters;
  private interval: CandleIntervalS = 1;
  /** When set, the chart shows this many candles regardless of its width (benchmark). */
  private fixedCount = 0;
  private width = 0;
  private height = 0;
  private seenVersion = -1;
  private dirty = true;
  private readonly stopMarks: () => void;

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

  setIntervalSeconds(seconds: CandleIntervalS): void {
    this.interval = seconds;
    this.dirty = true;
  }

  /** Shows a fixed number of candles instead of as many as fit (used to measure large windows). */
  setFixedCount(count: number): void {
    this.fixedCount = count;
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
    if (this.store.version === this.seenVersion && !this.dirty) return false;
    const candles = this.store.candles.get(this.interval);
    if (!candles || candles.total === 0) return false;
    this.seenVersion = this.store.version;
    this.dirty = false;

    const count = this.fixedCount > 0 ? this.fixedCount : Math.max(20, Math.floor(chart.bbox.width / devicePixelRatio / this.theme.candlePitch));
    const t = candles.t.tail(count);
    const seconds = candles.intervalNs / 1e9;
    const last = t[t.length - 1];
    // While there are fewer candles than room, the window starts at the first one (not before the session).
    const xMin = t.length < count ? t[0] : last + seconds - count * seconds;
    streamData(
      chart,
      [t, candles.open.tail(count), candles.high.tail(count), candles.low.tail(count), candles.close.tail(count), candles.mid.tail(count), candles.ref.tail(count)],
      xMin,
      last + seconds,
    );
    if (renderFlags.forceFinish) chart.ctx.getImageData(0, 0, 1, 1);
    return true;
  }

  private rebuild(): void {
    if (this.width < 2 || this.height < 2) return;
    this.chart?.destroy();
    const { theme, fmt, t, store } = this;
    const decimals = Math.max(0, Math.round(-Math.log10(store.feed.tick_size)));
    const price = (offset: number | null): string => (offset === null ? "–" : fmt.fixed(store.priceOf(offset), decimals));
    const hidden = (label: string): uPlot.Series => ({
      label,
      stroke: theme.ink3,
      paths: () => null,
      points: { show: false },
      value: (_u, value) => price(value),
    });
    this.chart = new uPlot(
      {
        width: this.width,
        height: this.height,
        padding: chartPadding(theme),
        // The top of the plot stays free of candles for the labels of the marks (the warm-up, injections).
        scales: { x: { time: false }, y: { auto: true, range: labelHeadroom(theme, () => this.legendInset) } },
        series: [
          { label: t("panel.price.series.time"), value: (_u, value) => (value === null ? "–" : fmt.axisTime(value)) },
          hidden(t("panel.price.series.open")),
          hidden(t("panel.price.series.high")),
          hidden(t("panel.price.series.low")),
          hidden(t("panel.price.series.close")),
          {
            label: t("panel.price.series.mid"),
            stroke: theme.seriesMid,
            width: theme.lineWidth,
            points: { show: false },
            value: (_u, value) => (value === null ? "–" : fmt.fixed(store.priceOf(value), decimals + 1)),
          },
          {
            label: t("panel.price.series.ref"),
            stroke: theme.seriesReference,
            width: theme.lineWidth,
            // Dotted: the texture tells the perpetual from the mid as well as the ink does.
            dash: [theme.dotDash * (devicePixelRatio || 1), (theme.dotGap + theme.lineWidth) * (devicePixelRatio || 1)],
            cap: "round",
            points: { show: false },
            value: (_u, value) => price(value),
          },
        ],
        axes: [timeAxis(theme, fmt.axisTime), valueAxis(theme, (offset) => fmt.fixed(store.priceOf(offset), decimals))],
        cursor: cursor(theme),
        legend: { show: true, live: true },
        plugins: [plotSurface(theme), idleLegend({ hide: true }), axisLabelRegistry(), sharedCursorLine(theme, "price", (ns) => fixInstant(store, ns))],
        hooks: {
          drawSeries: [
            (chart, seriesIndex) => {
              if (seriesIndex === CLOSE) this.drawCandles(chart);
            },
          ],
          draw: [(chart) => this.drawMarks(chart)],
        },
      },
      [[], [], [], [], [], [], []],
      this.host,
    );
    this.dirty = true;
  }

  /** Candles: a one-pixel wick from low to high and a body from open to close, coloured by direction. */
  private drawCandles(chart: uPlot): void {
    const data = chart.data;
    const xs = data[0];
    const count = xs.length;
    if (count === 0) return;
    const open = data[OPEN];
    const high = data[HIGH];
    const low = data[LOW];
    const close = data[CLOSE];
    const ctx = chart.ctx;
    const seconds = this.interval;
    const pitch = Math.abs(chart.valToPos(xs[0] + seconds, "x", true) - chart.valToPos(xs[0], "x", true));
    const body = Math.max(1, Math.floor(pitch * BODY_SHARE));
    const wick = Math.max(1, Math.round(this.theme.hairline * devicePixelRatio));
    const { left, top, width, height } = chart.bbox;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, width, height);
    ctx.clip();
    for (const rising of [true, false]) {
      ctx.fillStyle = rising ? this.theme.sideBid : this.theme.sideAsk;
      for (let i = 0; i < count; i++) {
        const o = open[i] as number;
        const c = close[i] as number;
        if (c >= o !== rising) continue;
        const x = Math.round(chart.valToPos(xs[i] + seconds / 2, "x", true));
        const yHigh = Math.round(chart.valToPos(high[i] as number, "y", true));
        const yLow = Math.round(chart.valToPos(low[i] as number, "y", true));
        const yOpen = Math.round(chart.valToPos(o, "y", true));
        const yClose = Math.round(chart.valToPos(c, "y", true));
        ctx.fillRect(x - Math.floor(wick / 2), yHigh, wick, Math.max(1, yLow - yHigh));
        const yTop = Math.min(yOpen, yClose);
        ctx.fillRect(x - Math.floor(body / 2), yTop, body, Math.max(1, Math.abs(yClose - yOpen)));
      }
    }
    ctx.restore();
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
    this.legendInset = inset;
    drawTimeMarks(chart.ctx, this.theme, marks, (ns) => chart.valToPos(ns / 1e9, "x", true), { left, top, width, height }, this.t, dpr, 0, inset);
  }
}
