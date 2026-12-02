// Aggressor volume (or order messages per second) by family, as stacked bars in buckets of five seconds, on a
// 2D canvas. One bar per bucket; the families are stacked in their fixed order from the base, separated by a
// thin gap of the surface colour; only the top of a bar is rounded. Time marks (warm-up, injections, alerts)
// are drawn over the bars; pointing at a bar shows its values.

import { FAMILIES } from "../../core/agents";
import { marksInWindow, useMarks } from "../../core/marks";
import type { FeedStore } from "../../core/store";
import type { Formatters, MessageKey, Translate } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { drawTimeMarks, watchMarks } from "../shared/marks";
import { createCanvas, forceRaster, niceStep, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";
import { bucketByFamily, familyShares, FLOW_FAMILY_COUNT, type FlowBuckets, type FlowMeasure } from "./flowData";

/** Width of a bucket, in seconds of session time. */
export const BUCKET_S = 5;
/** Steps of the time axis, in seconds (whole buckets). */
const TIME_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
/** Least time between two bucket computations, in ms: the bars change at most a few times a second. */
const MIN_INTERVAL_MS = 200;

export interface FlowSummary {
  /** Share of each family (index of `FAMILIES`) over the window. */
  shares: Float64Array;
  /** Total over the window: lots of aggressor volume, or messages per second on average. */
  total: number;
  /** Buckets that hold data. */
  buckets: number;
}

export class FlowChartRenderer implements PanelRenderer {
  readonly id = "flow-by-agent";

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private t: Translate;
  private fmt: Formatters;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private windowS = 120;
  private measure: FlowMeasure = "volume";
  private kind = -1;
  private seenVersion = -1;
  private dirty = true;
  private lastComputed = 0;
  private buckets: FlowBuckets | null = null;
  private pointer: { x: number; y: number } | null = null;
  private readonly stopMarks: () => void;
  /** What the panel shows next to the chart (legend shares, footer); read by React a few times a second. */
  summary: FlowSummary = { shares: new Float64Array(FLOW_FAMILY_COUNT), total: 0, buckets: 0 };

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters) {
    this.store = store;
    this.t = t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.canvas = createCanvas(container, "ml-ag-flow__canvas");
    const ctx = this.canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
    this.stopMarks = watchMarks(() => (this.dirty = true));
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.dirty = true;
  }

  setView(windowS: number, measure: FlowMeasure, kind: number): void {
    if (windowS === this.windowS && measure === this.measure && kind === this.kind) return;
    this.windowS = windowS;
    this.measure = measure;
    this.kind = kind;
    this.buckets = null;
    this.dirty = true;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.canvas, width, height, dpr);
    this.dirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.dirty = true;
  }

  dispose(): void {
    this.stopMarks();
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
    this.canvas.remove();
  }

  frame(): boolean {
    if (this.width < 2 || this.height < 2) return false;
    const agents = this.store.agents;
    const changed = this.store.version !== this.seenVersion;
    const now = performance.now();
    // A new view is computed at once, even with the source paused; new data at most every MIN_INTERVAL_MS.
    if (agents && (this.buckets === null || (changed && now - this.lastComputed >= MIN_INTERVAL_MS))) {
      this.seenVersion = this.store.version;
      this.lastComputed = now;
      const quantumNs = this.store.quantumNs;
      const bucketQuanta = Math.max(1, Math.round((BUCKET_S * 1e9) / quantumNs));
      this.buckets = bucketByFamily(agents, {
        baseQ: this.store.baseQ,
        quanta: this.store.quanta,
        quantumNs,
        bucketQuanta,
        buckets: Math.max(1, Math.round(this.windowS / BUCKET_S)),
        measure: this.measure,
        kind: this.kind,
      });
      this.summary = this.summarise(this.buckets);
      this.dirty = true;
    }
    if (!this.dirty) return false;
    this.dirty = false;
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  private summarise(buckets: FlowBuckets): FlowSummary {
    const shares = familyShares(buckets, this.measure);
    let total = 0;
    let covered = 0;
    let held = 0;
    for (let b = 0; b < buckets.count; b++) {
      if (buckets.covered[b] === 0) continue;
      held++;
      total += buckets.totals[b] * (this.measure === "messages" ? buckets.covered[b] : 1);
      covered += buckets.covered[b];
    }
    if (this.measure === "messages") total = covered > 0 ? total / covered : 0;
    else total *= this.store.feed.lot_size;
    return { shares, total, buckets: held };
  }

  /** Value of a bucket in the unit shown (BTC or messages per second). */
  private shown(value: number): number {
    return this.measure === "volume" ? value * this.store.feed.lot_size : value;
  }

  private draw(): void {
    const { ctx, theme, fmt, width, height, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, width, height);
    const labels: CanvasLabel[] = [];
    const buckets = this.buckets;
    const font = canvasFont(theme);
    ctx.font = font;
    const textH = theme.rowHeight;

    // Layout: value axis on the right, time axis at the bottom.
    const unit = this.t(this.measure === "volume" ? "unit.base" : "agents.flow.unitRate");
    const axisW = Math.max(theme.axisWidthNarrow, Math.ceil(ctx.measureText(unit).width) + 2 * theme.space3);
    const plotLeft = theme.space2;
    const plotRight = width - axisW;
    const plotTop = theme.space4;
    const plotBottom = height - theme.axisHeight;
    const plotW = plotRight - plotLeft;
    const plotH = plotBottom - plotTop;
    if (plotW < 8 || plotH < 8 || !buckets || buckets.count === 0) {
      setCanvasLabels(this.canvas, "flow.axes", labels);
      return;
    }

    let max = 0;
    for (let b = 0; b < buckets.count; b++) max = Math.max(max, this.shown(buckets.totals[b]));
    const ticks = Math.max(1, Math.min(4, Math.floor(plotH / (2.5 * textH))));
    const step = niceStep(max > 0 ? max : 1, ticks);
    const top = Math.max(step, Math.ceil((max > 0 ? max : 1) / step - 1e-9) * step);
    const yOf = (value: number) => plotBottom - (value / top) * plotH;

    // Grid and value axis.
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.lineWidth = theme.hairline;
    for (let value = 0; value <= top + step / 2; value += step) {
      const y = Math.round(yOf(value)) + 0.5;
      ctx.strokeStyle = value === 0 ? theme.axis : theme.grid;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y);
      ctx.lineTo(plotRight, y);
      ctx.stroke();
      const text = fmt.compact(value);
      const w = ctx.measureText(text).width;
      // Keep the top label inside the canvas and clear of the unit at the bottom.
      const ly = Math.max(textH / 2, Math.min(y, plotBottom - textH / 2));
      if (value > 0 && ly > plotBottom - textH * 1.2) continue;
      ctx.fillStyle = theme.ink2;
      ctx.fillText(text, plotRight + theme.space3, ly);
      labels.push({ text, x: plotRight + theme.space3, y: ly - textH / 2, width: w, height: textH });
    }
    ctx.strokeStyle = theme.axis;
    ctx.beginPath();
    ctx.moveTo(Math.round(plotRight) + 0.5, plotTop);
    ctx.lineTo(Math.round(plotRight) + 0.5, height);
    ctx.stroke();
    // The unit, in the corner under the value axis.
    {
      const w = ctx.measureText(unit).width;
      const x = plotRight + (axisW - w) / 2;
      const y = plotBottom + theme.axisHeight / 2;
      ctx.fillStyle = theme.ink3;
      ctx.fillText(unit, x, y);
      labels.push({ text: unit, x, y: y - textH / 2, width: w, height: textH });
    }

    // Bars.
    const quantumNs = this.store.quantumNs;
    const slot = plotW / buckets.count;
    const gap = theme.space1;
    // Bars are at most 24 px wide (three spacing steps of 8 px).
    const barW = Math.max(1, Math.min(3 * theme.space4, slot - gap));
    const radius = Math.min(theme.space2, barW / 2);
    const pointed = this.pointedBucket(plotLeft, slot, buckets.count, plotTop, plotBottom);
    if (pointed >= 0) {
      ctx.fillStyle = theme.hover;
      ctx.fillRect(plotLeft + pointed * slot, plotTop, slot, plotH);
    }
    for (let b = 0; b < buckets.count; b++) {
      if (buckets.covered[b] === 0) continue;
      const x = plotLeft + b * slot + (slot - barW) / 2;
      let base = plotBottom;
      // The topmost non-empty family takes the rounded end.
      let last = -1;
      for (let f = 0; f < FLOW_FAMILY_COUNT; f++) if (buckets.values[f][b] > 0) last = f;
      for (let f = 0; f < FLOW_FAMILY_COUNT; f++) {
        const value = this.shown(buckets.values[f][b]);
        if (!(value > 0)) continue;
        const h = (value / top) * plotH;
        const y = base - h;
        // Segments above the first leave a gap of the surface colour under them.
        const drawn = base === plotBottom ? h : h - gap;
        if (drawn > 0.25) {
          ctx.fillStyle = theme.families[f];
          ctx.beginPath();
          const r = f === last ? Math.min(radius, drawn) : 0;
          if (r > 0.5) ctx.roundRect(x, y, barW, drawn, [r, r, 0, 0]);
          else ctx.rect(x, y, barW, drawn);
          ctx.fill();
        }
        base = y;
      }
    }

    // Time axis: labels at whole steps of session time, never cut by the edges.
    const firstNs = buckets.startQ[0] * quantumNs;
    const spanNs = buckets.count * BUCKET_S * 1e9;
    const xOf = (ns: number) => plotLeft + ((ns - firstNs) / spanNs) * plotW;
    const sample = fmt.axisTime(firstNs / 1e9 + buckets.count * BUCKET_S);
    const labelW = ctx.measureText(sample).width + 3 * theme.space4;
    const stepS = TIME_STEPS.find((s) => (s / (buckets.count * BUCKET_S)) * plotW >= labelW) ?? TIME_STEPS[TIME_STEPS.length - 1];
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    let lastRight = Number.NEGATIVE_INFINITY;
    // Before the session starts there is no time to name: the first label is at 0 at the earliest.
    const startS = Math.max(0, Math.ceil(firstNs / 1e9 / stepS) * stepS);
    for (let s = startS; s * 1e9 <= firstNs + spanNs; s += stepS) {
      const x = Math.round(xOf(s * 1e9)) + 0.5;
      ctx.strokeStyle = theme.axis;
      ctx.beginPath();
      ctx.moveTo(x, plotBottom);
      ctx.lineTo(x, plotBottom + theme.tickSize);
      ctx.stroke();
      const text = fmt.axisTime(s);
      const w = ctx.measureText(text).width;
      const lx = Math.max(0, Math.min(x - w / 2, plotRight - w - theme.space2));
      if (lx < lastRight + theme.space4) continue;
      lastRight = lx + w;
      const ly = plotBottom + theme.axisHeight / 2 + theme.space1;
      ctx.fillStyle = theme.ink2;
      ctx.fillText(text, lx, ly);
      labels.push({ text, x: lx, y: ly - textH / 2, width: w, height: textH });
    }
    setCanvasLabels(this.canvas, "flow.axes", labels);

    // Marks of the session over the bars.
    const marks = marksInWindow(useMarks.getState().marks, firstNs, firstNs + spanNs, this.store.feed.feed);
    drawTimeMarks(ctx, theme, marks, xOf, { left: plotLeft, top: plotTop, width: plotW, height: plotH }, this.t);

    if (pointed >= 0) this.drawReadout(buckets, pointed, plotLeft + (pointed + 0.5) * slot, plotRight, plotBottom);
  }

  private pointedBucket(plotLeft: number, slot: number, count: number, plotTop: number, plotBottom: number): number {
    const pointer = this.pointer;
    if (!pointer || pointer.y < plotTop || pointer.y > plotBottom) return -1;
    const b = Math.floor((pointer.x - plotLeft) / slot);
    return b >= 0 && b < count ? b : -1;
  }

  /** The box of values of the bucket under the pointer: its time span, each family and the total. */
  private drawReadout(buckets: FlowBuckets, b: number, x: number, maxX: number, maxY: number): void {
    const { ctx, theme, fmt, t } = this;
    const quantumNs = this.store.quantumNs;
    const startNs = buckets.startQ[b] * quantumNs;
    const unit = t(this.measure === "volume" ? "unit.base" : "agents.flow.unitRate");
    const decimals = this.measure === "volume" ? 3 : 1;
    const lines: Array<{ swatch: string | null; label: string; value: string }> = [
      { swatch: null, label: t("agents.flow.readoutSpan", { from: fmt.clock(startNs, 0), to: fmt.clock(startNs + BUCKET_S * 1e9, 0) }), value: "" },
    ];
    for (let f = FLOW_FAMILY_COUNT - 1; f >= 0; f--) {
      const value = this.shown(buckets.values[f][b]);
      if (FAMILIES[f] === "own" && !(value > 0)) continue;
      lines.push({ swatch: theme.families[f], label: t(`family.${FAMILIES[f]}` as MessageKey), value: `${fmt.fixed(value, decimals)} ${unit}` });
    }
    lines.push({ swatch: null, label: t("agents.flow.readoutTotal"), value: `${fmt.fixed(this.shown(buckets.totals[b]), decimals)} ${unit}` });

    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    const pad = theme.space3;
    const row = theme.rowHeight;
    const swatch = theme.space4;
    let labelW = 0;
    let valueW = 0;
    for (const line of lines) {
      labelW = Math.max(labelW, ctx.measureText(line.label).width + (line.swatch ? swatch + theme.space2 : 0));
      valueW = Math.max(valueW, ctx.measureText(line.value).width);
    }
    const w = labelW + valueW + 2 * pad + theme.space5;
    const h = lines.length * row + 2 * pad;
    const offset = theme.space5;
    const bx = x + offset + w > maxX ? Math.max(0, x - offset - w) : x + offset;
    const by = Math.max(0, Math.min(maxY - h, (this.pointer?.y ?? 0) - h / 2));
    ctx.fillStyle = theme.surface2;
    ctx.fillRect(bx, by, w, h);
    ctx.strokeStyle = theme.borderStrong;
    ctx.lineWidth = theme.hairline;
    ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, h - 1);
    lines.forEach((line, i) => {
      const cy = by + pad + i * row + row / 2;
      let lx = bx + pad;
      if (line.swatch) {
        ctx.fillStyle = line.swatch;
        ctx.fillRect(lx, cy - swatch / 2, swatch, swatch);
        lx += swatch + theme.space2;
      }
      ctx.textAlign = "left";
      ctx.fillStyle = i === 0 ? theme.ink1 : theme.ink2;
      ctx.fillText(line.label, lx, cy);
      ctx.textAlign = "right";
      ctx.fillStyle = theme.ink1;
      ctx.fillText(line.value, bx + w - pad, cy);
    });
    // The readout is transient: it is not registered for the overflow checker, which audits still pages.
    ctx.textAlign = "left";
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    const box = this.canvas.getBoundingClientRect();
    this.pointer = { x: event.clientX - box.left, y: event.clientY - box.top };
    this.dirty = true;
  };

  private readonly onPointerLeave = (): void => {
    this.pointer = null;
    this.dirty = true;
  };
}
