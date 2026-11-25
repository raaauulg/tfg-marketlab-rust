// The lanes of «Línea de tiempo»: one common time axis on top and, under it, one lane per series (the book as a
// heat map, the price, perp − spot, the spread, the flow by family, the studies, the events), each with its scale
// on the right. A single cursor crosses every lane; its card reads all the series at that instant.

import { useApp } from "../../app/appState";
import { GROUP_OWN_DESK, GROUP_SEEDED } from "../../core/protocol/types";
import { marksInWindow, useMarks, type TimeMark } from "../../core/marks";
import type { FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import type { StudyRun } from "../../studies/run";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { HeatmapRenderer } from "../heatmap/renderer";
import { drawAxisFlag, drawCard, type CardRow } from "../shared/card";
import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { sharedCursor } from "../shared/cursor";
import { drawInstantLine, fixInstant, useInstant } from "../shared/instant";
import { drawFlag, drawStatusIcon, markLabel, watchMarks } from "../shared/marks";
import { createCanvas, forceRaster, niceStep, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";
import { endBackQuanta, useTimelineView } from "./view";

export type LaneKind = "book" | "price" | "perp-spot" | "spread" | "flow" | "study" | "events";

export interface LaneBox {
  id: string;
  kind: LaneKind;
  /** Top and height inside the plots, CSS pixels from the top of the panel's plot area (under the time axis). */
  top: number;
  height: number;
  /** Name of the lane in the cursor's card. */
  name: string;
  /** For a study lane: the run and the output it draws. */
  run?: StudyRun | null;
  output?: number;
  /** Formats a value of the lane for the card. */
  format?: (value: number) => string;
}

/** Stacking order of the families in the flow lane; the last slot holds the trades of no family. */
const FLOW_SLOTS = 6;
const OTHER_SLOT = 5;
const OWN_SLOT = 4;
/** Bucket lengths of the flow lane, in seconds. */
const FLOW_BUCKETS_S = [1, 2, 5, 10, 15, 30, 60];
const FLOW_BARS = 40;

/** Length of a bar of the flow lane for a window of `spanS` seconds. */
export function flowBucketSeconds(spanS: number): number {
  return FLOW_BUCKETS_S.find((b) => spanS / b <= FLOW_BARS) ?? 60;
}
/** How fast the scales of the lanes follow the data (share of the gap per redraw). */
const SCALE_EASING = 0.25;

interface Scale {
  lo: number;
  hi: number;
}

function decimalsFor(step: number): number {
  return Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
}

export class TimelineRenderer implements PanelRenderer {
  readonly id = "timeline";
  readonly heat: HeatmapRenderer;

  private readonly store: FeedStore;
  private theme: Theme;
  private t: Translate;
  private fmt: Formatters;
  private readonly heatZone: HTMLDivElement;
  private readonly base: HTMLCanvasElement;
  private readonly over: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly octx: CanvasRenderingContext2D;
  private readonly stopMarks: () => void;
  private readonly stopCursor: () => void;
  private readonly stopInstant: () => void;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private lanes: LaneBox[] = [];
  private axisHeight = 28;
  /** Horizontal extent of the clock labels of the time axis drawn last (left edge and width, CSS px). */
  private axisLabels: { x: number; w: number }[] = [];
  private seenVersion = -1;
  private dirty = true;
  private overDirty = true;
  /** Nothing is drawn on the canvas over the lanes (it is then hidden, so the page composites one canvas less). */
  private overBlank = false;
  private windowS = 0;
  private headNs: number | null = null;
  private pointer: { x: number; y: number } | null = null;
  private readonly scales = new Map<string, Scale>();
  /** Close of the last candle drawn in the price lane (tick offset), flagged on its scale. */
  private priceNow = Number.NaN;
  private readonly familyOfGroup = new Int8Array(256).fill(OTHER_SLOT);
  private familiesFor: unknown = null;

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters) {
    this.store = store;
    this.t = t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.base = createCanvas(container, "ml-timeline__canvas");
    this.heatZone = document.createElement("div");
    this.heatZone.className = "ml-zone ml-timeline__heat";
    container.appendChild(this.heatZone);
    this.heat = new HeatmapRenderer(this.heatZone, store, t, fmt, { onFollowChange: () => undefined }, {
      priceAxis: true,
      timeAxis: false,
      marks: false,
      readout: false,
      cursorSource: "timeline",
      axisWidth: this.theme.laneScaleWidth,
      externalPrice: true,
      instant: false,
    });
    this.over = createCanvas(container, "ml-timeline__over");
    const ctx = this.base.getContext("2d", { alpha: false });
    const octx = this.over.getContext("2d");
    if (!ctx || !octx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.octx = octx;
    this.base.addEventListener("pointermove", this.onPointerMove);
    this.base.addEventListener("pointerleave", this.onPointerLeave);
    this.base.addEventListener("click", this.onClick);
    this.heatZone.addEventListener("pointermove", this.onPointerMove);
    this.heatZone.addEventListener("pointerleave", this.onPointerLeave);
    this.heatZone.addEventListener("click", this.onClick);
    this.stopMarks = watchMarks(() => {
      this.dirty = true;
      this.overDirty = true;
    });
    this.stopCursor = sharedCursor.watch(() => (this.overDirty = true));
    this.stopInstant = useInstant.subscribe(() => (this.overDirty = true));
  }

  get available(): boolean {
    return this.heat.available;
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.heat.setI18n(t, fmt);
    this.dirty = true;
    this.overDirty = true;
  }

  /** The lanes in view and the height of the time axis above them. */
  setLanes(lanes: LaneBox[], axisHeight: number): void {
    this.lanes = lanes;
    this.axisHeight = axisHeight;
    this.placeHeat();
    this.dirty = true;
    this.overDirty = true;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.base, width, height, dpr);
    sizeCanvas(this.over, width, height, dpr);
    this.overBlank = false;
    this.placeHeat();
    this.dirty = true;
    this.overDirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.heat.setTheme(theme);
    this.resize(this.width, this.height, this.dpr);
  }

  dispose(): void {
    this.stopMarks();
    this.stopCursor();
    this.stopInstant();
    sharedCursor.set("timeline", null);
    this.heat.dispose();
    this.heatZone.remove();
    this.base.remove();
    this.over.remove();
  }

  private placeHeat(): void {
    const book = this.lanes.find((lane) => lane.kind === "book");
    if (!book) {
      this.heatZone.style.display = "none";
      return;
    }
    this.heatZone.style.display = "";
    const top = this.axisHeight + book.top;
    this.heatZone.style.top = `${top}px`;
    this.heatZone.style.left = "0px";
    this.heatZone.style.width = `${this.width}px`;
    this.heatZone.style.height = `${book.height}px`;
    this.heat.resize(this.width, Math.max(1, book.height), this.dpr);
  }

  /**
   * The price range of the book lane follows the mid over the whole window, like the scales of the other lanes:
   * a lane that only followed the last price would leave the earlier part of the window, when the price was
   * elsewhere, empty.
   */
  private fitBookPrices(win: { endBack: number; spanQuanta: number }): void {
    const book = this.lanes.find((lane) => lane.kind === "book");
    if (!book) return;
    const touch = this.store.touch;
    const head = touch.t.total - 1 - win.endBack;
    const from = Math.max(touch.t.first, head - win.spanQuanta);
    if (head < from) return;
    const stride = Math.max(1, Math.floor((head - from) / 600));
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = head; i >= from; i -= stride) {
      const bid = touch.bid.at(i);
      const ask = touch.ask.at(i);
      const mid = touch.mid.at(i);
      for (const v of [bid, ask, mid]) {
        if (v !== v) continue;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (lo > hi) return;
    const plotH = Math.max(1, book.height);
    // Never closer than a tick per few pixels: a quiet market stays readable instead of filling the lane with one level.
    const minSpan = plotH / this.theme.space4;
    const centre = (lo + hi) / 2;
    if (hi - lo < minSpan) {
      lo = centre - minSpan / 2;
      hi = centre + minSpan / 2;
    }
    const scale = this.easeScale("book-view", lo, hi);
    this.heat.setPriceView((scale.lo + scale.hi) / 2, (scale.hi - scale.lo) / plotH);
  }

  private get plotW(): number {
    return Math.max(1, this.width - this.theme.laneScaleWidth);
  }

  /** Right edge of the window and its span, in ns of session time; and the quanta from the edge to the newest. */
  private window(): { headNs: number; spanNs: number; endBack: number; spanQuanta: number } {
    const store = this.store;
    const view = useTimelineView.getState();
    const endBack = endBackQuanta(view.headNs, store.timeNs, store.quantumNs);
    const spanQuanta = Math.max(10, Math.round((view.windowS * 1e9) / store.quantumNs));
    return { headNs: store.timeNs - endBack * store.quantumNs, spanNs: spanQuanta * store.quantumNs, endBack, spanQuanta };
  }

  frame(now: number): boolean {
    if (this.width < 2 || this.height < 2) return false;
    const view = useTimelineView.getState();
    if (view.windowS !== this.windowS) {
      this.windowS = view.windowS;
      this.heat.setWindowSeconds(view.windowS);
      this.dirty = true;
      this.overDirty = true;
    }
    // Dragging the window in the rewinder moves the lanes and the time axis even when the session is paused and
    // the store does not change.
    if (view.headNs !== this.headNs) {
      this.headNs = view.headNs;
      this.dirty = true;
      this.overDirty = true;
    }
    const win = this.window();
    this.heat.setViewEnd(win.endBack);
    this.fitBookPrices(win);
    const drewHeat = this.lanes.some((lane) => lane.kind === "book") ? this.heat.frame(now) : false;
    let drew = drewHeat;
    if (this.store.version !== this.seenVersion || this.dirty) {
      this.seenVersion = this.store.version;
      this.dirty = false;
      this.overDirty = true;
      this.drawBase(win);
      drew = true;
    }
    if (this.overDirty) {
      this.overDirty = false;
      this.drawOver(win);
      drew = true;
    }
    if (drew && renderFlags.forceFinish) {
      forceRaster(this.ctx);
      forceRaster(this.octx);
    }
    return drew;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Lanes

  private drawBase(win: { headNs: number; spanNs: number; endBack: number; spanQuanta: number }): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const plotW = this.plotW;
    const painted: CanvasLabel[] = [];
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, this.width, this.height);
    this.drawTimeAxis(win, painted);
    const xOfNs = (ns: number): number => plotW - ((win.headNs - ns) / win.spanNs) * plotW;
    const touch = this.store.touch;
    const headIdx = touch.t.total - 1 - win.endBack;
    const xOfIdx = (i: number): number => plotW - ((headIdx - i) / win.spanQuanta) * plotW;
    const fromIdx = Math.max(touch.t.first, headIdx - win.spanQuanta);

    for (const lane of this.lanes) {
      const top = this.axisHeight + lane.top;
      const h = lane.height;
      ctx.fillStyle = theme.grid;
      ctx.fillRect(0, top + h - theme.hairline, this.width, theme.hairline);
      if (lane.kind === "book") continue;
      if (lane.kind === "events") {
        this.drawEvents(lane, top, xOfNs, win, painted);
        continue;
      }
      ctx.fillStyle = theme.surface0;
      ctx.fillRect(0, top, plotW, h - theme.hairline);
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, top, plotW, h - theme.hairline);
      ctx.clip();
      let scale: Scale | null = null;
      switch (lane.kind) {
        case "price":
          scale = this.drawPrice(lane, top, h, xOfNs, win);
          break;
        case "perp-spot":
          scale = this.drawLine(lane, top, h, fromIdx, headIdx, xOfIdx, (i) => this.basisAt(i), theme.seriesMid, true);
          break;
        case "spread":
          scale = this.drawLine(lane, top, h, fromIdx, headIdx, xOfIdx, (i) => touch.spread.at(i), theme.seriesMid, false, 0);
          break;
        case "flow":
          scale = this.drawFlow(lane, top, h, xOfNs, win);
          break;
        case "study": {
          const run = lane.run;
          if (run && lane.output !== undefined && run.t.total > 0) {
            const ring = run.series[lane.output];
            const runHead = run.t.total - 1 - Math.max(0, this.store.lastQ - run.lastQ) - win.endBack;
            const runFrom = Math.max(run.t.first, runHead - win.spanQuanta);
            const xOfRun = (i: number): number => plotW - ((runHead - i) / win.spanQuanta) * plotW;
            const range = run.def.outputs[lane.output]?.range;
            scale = this.drawLine(lane, top, h, runFrom, runHead, xOfRun, (i) => ring.at(i), theme.seriesMid, range?.[0] !== undefined && range[0] < 0, undefined);
          }
          break;
        }
      }
      ctx.restore();
      if (scale) this.drawScale(lane, top, h, scale, painted);
    }
    // The left edge of the scale column.
    ctx.fillStyle = theme.axis;
    ctx.fillRect(plotW, this.axisHeight, theme.hairline, this.height - this.axisHeight);
    setCanvasLabels(this.base, "timeline", painted);
  }

  private drawTimeAxis(win: { headNs: number; spanNs: number; endBack: number }, painted: CanvasLabel[]): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const plotW = this.plotW;
    const h = this.axisHeight;
    ctx.fillStyle = theme.axis;
    ctx.fillRect(0, h - theme.hairline, this.width, theme.hairline);
    ctx.font = canvasFont(theme, theme.textXs);
    ctx.textBaseline = "middle";
    const y = h / 2;
    const spanS = win.spanNs / 1e9;
    const headS = win.headNs / 1e9;
    const labelW = ctx.measureText(this.fmt.clock(0, 0)).width;
    const step = Math.max(1, niceStep(spanS, Math.max(2, Math.floor(plotW / (labelW * 2.4)))));
    let rightLimit = plotW;
    if (win.endBack === 0) {
      const now = this.t("panel.heatmap.now");
      const w = ctx.measureText(now).width;
      ctx.textAlign = "right";
      ctx.fillStyle = theme.ink1;
      ctx.fillText(now, plotW - theme.space3, y);
      painted.push({ text: now, x: plotW - theme.space3 - w, y: 0, width: w, height: h });
      rightLimit = plotW - theme.space3 - w - theme.space6;
    }
    ctx.textAlign = "center";
    this.axisLabels = [];
    for (let s = Math.floor(headS / step) * step; s > headS - spanS; s -= step) {
      if (s < 0) break;
      const x = plotW - ((headS - s) / spanS) * plotW;
      const text = this.fmt.clock(s * 1e9, 0);
      const w = ctx.measureText(text).width;
      if (x - w / 2 < theme.space3 || x + w / 2 > rightLimit) continue;
      ctx.fillStyle = theme.grid;
      ctx.fillRect(Math.round(x), h - theme.space2, theme.hairline, theme.space2);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(text, x, y);
      painted.push({ text, x: x - w / 2, y: 0, width: w, height: h });
      this.axisLabels.push({ x: x - w / 2, w });
    }
    // The head of the scale column.
    const scaleText = this.t("panel.timeline.scale");
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink3;
    ctx.fillText(scaleText, plotW + theme.space3, y);
    painted.push({ text: scaleText, x: plotW + theme.space3, y: 0, width: ctx.measureText(scaleText).width, height: h });
  }

  /** Basis of the perpetual over the spot mid, in basis points, at a quantum of the touch series. */
  private basisAt(i: number): number {
    const touch = this.store.touch;
    const mid = touch.mid.at(i);
    const ref = touch.ref.at(i);
    const base = this.store.feed.price_base;
    return ((ref - mid) / (base + mid)) * 1e4;
  }

  /** Eases the scale of a lane towards the range of what it shows. */
  private easeScale(id: string, lo: number, hi: number): Scale {
    if (!(hi > lo)) {
      const mid = Number.isFinite(lo) ? lo : 0;
      lo = mid - 1;
      hi = mid + 1;
    }
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
    const old = this.scales.get(id);
    const next = old ? { lo: old.lo + (lo - old.lo) * SCALE_EASING, hi: old.hi + (hi - old.hi) * SCALE_EASING } : { lo, hi };
    // A scale that lags behind the data would clip it: never narrower than the data.
    next.lo = Math.min(next.lo, lo + pad);
    next.hi = Math.max(next.hi, hi - pad);
    this.scales.set(id, next);
    return next;
  }

  /** A series as a line with its envelope per pixel column. */
  private drawLine(
    lane: LaneBox,
    top: number,
    h: number,
    from: number,
    to: number,
    xOf: (i: number) => number,
    value: (i: number) => number,
    colour: string,
    zeroLine: boolean,
    floor?: number,
  ): Scale | null {
    const ctx = this.ctx;
    const theme = this.theme;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i <= to; i++) {
      const v = value(i);
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (lo > hi) return null;
    if (floor !== undefined) lo = Math.min(lo, floor);
    if (zeroLine) {
      lo = Math.min(lo, 0);
      hi = Math.max(hi, 0);
    }
    const scale = this.easeScale(lane.id, lo, hi);
    const inset = theme.space2;
    const yOf = (v: number): number => top + inset + (1 - (v - scale.lo) / (scale.hi - scale.lo)) * (h - 2 * inset);
    if (zeroLine && scale.lo < 0 && scale.hi > 0) {
      ctx.fillStyle = theme.axis;
      ctx.fillRect(0, Math.round(yOf(0)), this.plotW, theme.hairline);
    }
    ctx.beginPath();
    let column = Number.NaN;
    let first = 0;
    let min = 0;
    let max = 0;
    let last = 0;
    let pen = false;
    const flush = (): void => {
      if (column !== column) return;
      if (!pen) {
        ctx.moveTo(column, yOf(first));
        pen = true;
      } else ctx.lineTo(column, yOf(first));
      if (max > min) {
        ctx.lineTo(column, yOf(min));
        ctx.lineTo(column, yOf(max));
      }
      ctx.lineTo(column, yOf(last));
    };
    for (let i = from; i <= to; i++) {
      const v = value(i);
      if (!Number.isFinite(v)) {
        flush();
        column = Number.NaN;
        pen = false;
        continue;
      }
      const x = Math.round(xOf(i));
      if (x !== column) {
        flush();
        column = x;
        first = min = max = last = v;
      } else {
        if (v < min) min = v;
        if (v > max) max = v;
        last = v;
      }
    }
    flush();
    ctx.strokeStyle = colour;
    ctx.lineWidth = theme.lineWidth;
    ctx.lineJoin = "round";
    ctx.stroke();
    return scale;
  }

  /** Candles of the price, at an interval that gives a few dozen of them across the window. */
  private drawPrice(lane: LaneBox, top: number, h: number, xOfNs: (ns: number) => number, win: { headNs: number; spanNs: number }): Scale | null {
    const ctx = this.ctx;
    const theme = this.theme;
    const intervalS = win.spanNs / 1e9 <= 90 ? 1 : win.spanNs / 1e9 <= 900 ? 5 : 60;
    const candles = this.store.candles.get(intervalS as 1 | 5 | 60);
    if (!candles || candles.t.total === 0) return null;
    const fromS = (win.headNs - win.spanNs) / 1e9 - intervalS;
    const headS = win.headNs / 1e9;
    let first = candles.t.total - 1;
    while (first > candles.t.first && candles.t.at(first - 1) >= fromS) first--;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = first; i < candles.t.total; i++) {
      if (candles.t.at(i) > headS) break;
      const l = candles.low.at(i);
      const hh = candles.high.at(i);
      if (Number.isFinite(l) && l < lo) lo = l;
      if (Number.isFinite(hh) && hh > hi) hi = hh;
    }
    if (lo > hi) return null;
    const scale = this.easeScale(lane.id, lo, hi);
    const inset = theme.space2;
    const yOf = (v: number): number => top + inset + (1 - (v - scale.lo) / (scale.hi - scale.lo)) * (h - 2 * inset);
    const pxPer = (intervalS * 1e9 * this.plotW) / win.spanNs;
    const body = Math.max(1, Math.min(theme.candlePitch * 2, Math.floor(pxPer * 0.62)));
    this.priceNow = Number.NaN;
    for (let i = first; i < candles.t.total; i++) {
      const t0 = candles.t.at(i);
      if (t0 > headS) break;
      const o = candles.open.at(i);
      const c = candles.close.at(i);
      const l = candles.low.at(i);
      const hh = candles.high.at(i);
      if (!Number.isFinite(o) || !Number.isFinite(c)) continue;
      this.priceNow = c;
      const x = Math.round(xOfNs((t0 + intervalS / 2) * 1e9));
      const colour = c >= o ? theme.sideBid : theme.sideAsk;
      ctx.fillStyle = colour;
      ctx.fillRect(x, Math.round(yOf(hh)), theme.hairline, Math.max(1, Math.round(yOf(l) - yOf(hh))));
      const y0 = Math.round(yOf(Math.max(o, c)));
      const y1 = Math.round(yOf(Math.min(o, c)));
      ctx.fillRect(x - Math.floor(body / 2), y0, body, Math.max(theme.hairline, y1 - y0));
    }
    return scale;
  }

  /** Aggressor volume per bucket, stacked by the family of the taker. */
  private drawFlow(lane: LaneBox, top: number, h: number, xOfNs: (ns: number) => number, win: { headNs: number; spanNs: number }): Scale | null {
    const ctx = this.ctx;
    const theme = this.theme;
    const store = this.store;
    this.mapFamilies();
    const spanS = win.spanNs / 1e9;
    const bucketS = flowBucketSeconds(spanS);
    const bucketNs = bucketS * 1e9;
    const firstBucket = Math.floor((win.headNs - win.spanNs) / bucketNs);
    const lastBucket = Math.floor((win.headNs - 1) / bucketNs);
    const n = lastBucket - firstBucket + 1;
    if (n <= 0) return null;
    const sums = new Float64Array(n * FLOW_SLOTS);
    const trades = store.trades;
    const fromNs = firstBucket * bucketNs;
    for (let seq = this.firstTradeAt(fromNs); seq < trades.count; seq++) {
      const at = seq & trades.mask;
      const ts = trades.ts[at];
      if (ts >= win.headNs) break;
      const k = Math.floor(ts / bucketNs) - firstBucket;
      if (k < 0 || k >= n) continue;
      sums[k * FLOW_SLOTS + this.familyOfGroup[trades.tg[at]]] += trades.q[at];
    }
    let max = 0;
    for (let k = 0; k < n; k++) {
      let total = 0;
      for (let s = 0; s < FLOW_SLOTS; s++) total += sums[k * FLOW_SLOTS + s];
      max = Math.max(max, total);
    }
    const scale = this.easeScale(lane.id, 0, Math.max(store.qtyOf(max), 1e-9));
    scale.lo = 0;
    const inset = theme.space2;
    const usable = h - inset - theme.hairline;
    const pxPerLot = (usable / scale.hi) * store.feed.lot_size;
    const colours = [...theme.families.slice(0, 4), theme.families[OWN_SLOT] ?? theme.accent, theme.ink3];
    for (let k = 0; k < n; k++) {
      const x0 = Math.round(xOfNs((firstBucket + k) * bucketNs)) + theme.hairline;
      const x1 = Math.round(xOfNs((firstBucket + k + 1) * bucketNs)) - theme.hairline;
      if (x1 <= 0) continue;
      let y = top + h - theme.hairline;
      for (let s = 0; s < FLOW_SLOTS; s++) {
        const v = sums[k * FLOW_SLOTS + s];
        if (v <= 0) continue;
        const bh = Math.max(theme.hairline, v * pxPerLot);
        ctx.fillStyle = colours[s];
        ctx.fillRect(x0, y - bh, Math.max(1, x1 - x0), bh);
        y -= bh;
      }
    }
    return scale;
  }

  /** The family slot of every group of the feed (rebuilt when the groups change). */
  private mapFamilies(): void {
    const agents = this.store.agents;
    const groups = agents?.groups ?? null;
    if (groups === this.familiesFor) return;
    this.familiesFor = groups;
    this.familyOfGroup.fill(OTHER_SLOT);
    for (const group of groups ?? []) this.familyOfGroup[group.g] = group.familyIndex >= 0 ? group.familyIndex : OTHER_SLOT;
    this.familyOfGroup[GROUP_OWN_DESK] = OWN_SLOT;
    this.familyOfGroup[GROUP_SEEDED] = OTHER_SLOT;
  }

  private firstTradeAt(tsNs: number): number {
    const trades = this.store.trades;
    let lo = trades.first;
    let hi = trades.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (trades.ts[mid & trades.mask] < tsNs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Two or three round values of the lane's scale, on the right. */
  private drawScale(lane: LaneBox, top: number, h: number, scale: Scale, painted: CanvasLabel[]): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const plotW = this.plotW;
    const inset = theme.space2;
    const span = scale.hi - scale.lo;
    const ticks = Math.max(2, Math.min(4, Math.floor(h / (theme.rowHeight * 1.6))));
    const step = niceStep(span, ticks);
    if (!(step > 0)) return;
    const decimals = decimalsFor(step);
    const yOf = (v: number): number => top + inset + (1 - (v - scale.lo) / span) * (h - 2 * inset);
    ctx.font = canvasFont(theme, theme.textXs);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const half = theme.rowHeight / 2;
    // The price lane flags its last close on the scale, so a round value of the grid never reads as the price.
    let flagY = Number.NaN;
    if (lane.kind === "price" && this.priceNow === this.priceNow) {
      const y = Math.min(top + h - half, Math.max(top + half, yOf(this.priceNow)));
      const tick = this.store.feed.tick_size;
      const text = this.fmt.fixed(this.store.priceOf(this.priceNow), Math.max(0, Math.round(-Math.log10(tick))));
      painted.push(drawAxisFlag(ctx, theme, text, plotW + theme.hairline, y, "left", this.width));
      ctx.font = canvasFont(theme, theme.textXs);
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      flagY = y;
    }
    let lastY = Infinity;
    // Prices are tick offsets from the base of the feed: the round values are round in price, not in offset.
    const origin = lane.kind === "price" ? this.store.feed.price_base : 0;
    for (let v = Math.ceil((scale.lo + origin) / step) * step - origin; v <= scale.hi; v += step) {
      const y = yOf(v);
      if (y < top + half || y > top + h - half || lastY - y < theme.rowHeight || Math.abs(y - flagY) < theme.rowHeight) continue;
      let text: string;
      if (lane.kind === "price") text = this.fmt.fixed(this.store.priceOf(v), Math.max(0, decimalsFor(step * this.store.feed.tick_size)));
      else if (lane.kind === "perp-spot") text = this.fmt.signed(v, decimals);
      else text = this.fmt.fixed(v, decimals);
      const w = ctx.measureText(text).width;
      if (plotW + theme.space3 + w > this.width - theme.space2) continue;
      ctx.fillStyle = theme.grid;
      ctx.fillRect(0, Math.round(y), plotW, theme.hairline);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(text, plotW + theme.space3, y);
      painted.push({ text, x: plotW + theme.space3, y: y - half, width: w, height: theme.rowHeight });
      lastY = y;
    }
  }

  /** The events lane: injections and alerts, each with its icon and its name. */
  private drawEvents(lane: LaneBox, top: number, xOfNs: (ns: number) => number, win: { headNs: number; spanNs: number }, painted: CanvasLabel[]): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const plotW = this.plotW;
    const marks = this.pointMarks(win);
    const cy = top + lane.height / 2;
    ctx.font = canvasFont(theme, theme.textSm);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const icon = theme.iconSize;
    // Every icon is drawn; a name goes beside its icon only where it covers no other icon and no other name.
    const iconXs = marks.map((mark) => xOfNs(mark.tsNs)).filter((x) => x >= 0 && x <= plotW);
    const clear = (from: number, to: number, own: number): boolean =>
      iconXs.every((x) => x === own || x + icon / 2 + theme.space2 <= from || x - icon / 2 - theme.space2 >= to);
    let lastRight = -Infinity;
    for (const mark of marks) {
      const x = xOfNs(mark.tsNs);
      if (x < 0 || x > plotW) continue;
      // Spans of the injections: a bar along the top of the lane.
      if (mark.endNs !== undefined && mark.kind === "injection") {
        ctx.fillStyle = theme.markFlagLine;
        const x1 = Math.min(plotW, xOfNs(mark.endNs));
        ctx.fillRect(x, top, Math.max(theme.hairline, x1 - x), theme.space2);
      }
      if (mark.kind === "injection") drawFlag(ctx, theme, x - icon / 2, cy - icon / 2, icon * 0.8, icon);
      else drawStatusIcon(ctx, theme, mark.severity, x, cy, icon);
      const text = markLabel(mark, this.t);
      if (!text) continue;
      const w = ctx.measureText(text).width;
      // The name goes on the side with room; a name that would cover the previous one is left to the card.
      const right = x + icon / 2 + theme.space3;
      const left = x - icon / 2 - theme.space3 - w;
      const fits = (tx: number): boolean => tx >= theme.space2 && tx + w <= plotW - theme.space2 && tx >= lastRight + theme.space5 && clear(tx, tx + w, x);
      const tx = fits(right) ? right : fits(left) ? left : Number.NaN;
      if (tx !== tx) continue;
      ctx.fillStyle = mark.kind === "injection" ? theme.ink2 : theme.ink1;
      ctx.fillText(text, tx, cy);
      painted.push({ text, x: tx, y: cy - theme.rowHeight / 2, width: w, height: theme.rowHeight });
      lastRight = tx + w;
    }
  }

  /** Injections and alerts inside the window. */
  private pointMarks(win: { headNs: number; spanNs: number }): TimeMark[] {
    return marksInWindow(useMarks.getState().marks, win.headNs - win.spanNs, win.headNs, this.store.feed.feed).filter(
      (mark) => mark.kind === "injection" || mark.kind === "alert",
    );
  }

  // ---------------------------------------------------------------------------------------------------------
  // Cursor and marks across the lanes

  private drawOver(win: { headNs: number; spanNs: number; endBack: number; spanQuanta: number }): void {
    const ctx = this.octx;
    const theme = this.theme;
    const plotW = this.plotW;
    const painted: CanvasLabel[] = [];
    const marks = this.pointMarks(win);
    const app = useApp.getState();
    const cursor = sharedCursor.get();
    const cursorInView = cursor !== null && cursor.timeNs <= win.headNs && cursor.timeNs >= win.headNs - win.spanNs;
    const instant = useInstant.getState().tNs;
    const instantInView = instant !== null && instant <= win.headNs && instant >= win.headNs - win.spanNs;
    // Nothing to draw over the lanes (playing, no marks, no cursor, no instant): the canvas is left as it is, blank
    // and hidden, instead of being cleared and composited again at every new quantum.
    const blank = marks.length === 0 && app.status !== "paused" && !cursorInView && !instantInView;
    if (blank && this.overBlank) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    this.overBlank = blank;
    this.over.style.visibility = blank ? "hidden" : "";
    if (blank) {
      setCanvasLabels(this.over, "timeline.cursor", painted);
      return;
    }
    const xOfNs = (ns: number): number => plotW - ((win.headNs - ns) / win.spanNs) * plotW;
    const top = this.axisHeight;
    const bottom = this.height;

    // Every event marks every lane at its instant.
    for (const mark of marks) {
      const x = Math.round(xOfNs(mark.tsNs)) + 0.5;
      if (x < 0 || x > plotW) continue;
      ctx.strokeStyle = mark.kind === "injection" ? theme.markFlagLine : theme.markAlertLine;
      ctx.lineWidth = theme.hairline;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }

    // The session paused: the instant it stopped, in the accent across every lane, named on the time axis.
    if (app.status === "paused") {
      const stopNs = this.store.timeNs;
      const x = Math.round(xOfNs(stopNs));
      if (x >= 0 && x <= plotW + 1) {
        ctx.fillStyle = theme.accent;
        const w = Math.max(1, Math.round(1.5 * theme.hairline));
        ctx.fillRect(Math.min(x, plotW - w), top, w, bottom - top);
        const text = this.t("marks.pausedAt", { clock: this.fmt.clock(stopNs, 1) });
        ctx.font = canvasFont(theme, theme.textXs);
        const pad = theme.space2 + theme.hairline;
        const boxW = ctx.measureText(text).width + 2 * pad;
        const bx = Math.max(0, x - theme.space2 - boxW);
        const h = theme.rowHeight;
        const by = this.axisHeight / 2 - h / 2;
        // A clock label of the axis the plate would only half cover is hidden whole, not left peeping out.
        ctx.fillStyle = theme.surface1;
        for (const label of this.axisLabels) {
          if (label.x + label.w < bx - theme.space2 || label.x > bx + boxW + theme.space2) continue;
          ctx.fillRect(label.x - theme.hairline, 0, label.w + 2 * theme.hairline, this.axisHeight - theme.space2);
        }
        ctx.fillStyle = theme.surface2;
        ctx.fillRect(bx, by, boxW, h);
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = theme.hairline;
        ctx.strokeRect(bx + 0.5, by + 0.5, boxW - 1, h - 1);
        ctx.fillStyle = theme.ink1;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(text, bx + pad, by + h / 2);
        painted.push({ text, x: bx + pad, y: by, width: boxW - 2 * pad, height: h, cover: true });
      }
    }

    // The fixed instant: a line across every lane and its time on the axis.
    if (instant !== null && instantInView) {
      const before = (left: number, width: number): void => {
        // A clock label of the axis the plate would only half cover is hidden whole, as under the plate of a pause.
        ctx.fillStyle = theme.surface1;
        for (const label of this.axisLabels) {
          if (label.x + label.w < left - theme.space2 || label.x > left + width + theme.space2) continue;
          ctx.fillRect(label.x - theme.hairline, 0, label.w + 2 * theme.hairline, this.axisHeight - theme.space2);
        }
      };
      painted.push(...drawInstantLine(ctx, theme, xOfNs(instant), top, bottom, { text: this.fmt.clock(instant, 1), y: this.axisHeight / 2, maxX: plotW, before }));
    }

    if (cursor && cursorInView) {
      const x = Math.round(xOfNs(cursor.timeNs)) + 0.5;
      ctx.strokeStyle = theme.crosshair;
      ctx.lineWidth = theme.hairline;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
      const clock = this.fmt.clock(cursor.timeNs, 1);
      painted.push(drawAxisFlag(ctx, theme, clock, x, this.axisHeight / 2, "center", plotW));
      const index = this.store.touch.t.total - 1 - win.endBack - Math.round((win.headNs - cursor.timeNs) / this.store.quantumNs);
      const rows = this.cursorRows(index, x);
      // Before the first quantum there is nothing to read: the line and the flag, no card.
      if (cursor.source === "timeline" && this.pointer && rows.length > 0) {
        const book = this.lanes.find((lane) => lane.kind === "book");
        const cardTop = top + (book ? book.top : 0);
        const cardH = book ? book.height : this.height - top;
        ctx.save();
        ctx.translate(0, cardTop);
        painted.push(
          ...drawCard(ctx, theme, { title: clock, aside: this.t("panel.timeline.cursorReading"), rows }, x, theme.space4 + cardH / 2, plotW, Math.max(cardH, this.height - cardTop)).map(
            (label) => ({ ...label, y: label.y + cardTop }),
          ),
        );
        ctx.restore();
      }
    }
    setCanvasLabels(this.over, "timeline.cursor", painted);
  }

  /** The rows of the cursor's card, and a dot on each line lane at the instant. */
  private cursorRows(index: number, x: number): CardRow[] {
    const store = this.store;
    const touch = store.touch;
    const theme = this.theme;
    const fmt = this.fmt;
    const t = this.t;
    const rows: CardRow[] = [];
    if (index < touch.t.first || index >= touch.t.total) return rows;
    const tick = store.feed.tick_size;
    const decimals = Math.max(0, Math.round(-Math.log10(tick)));
    const mid = touch.mid.at(index);
    rows.push({ swatch: { kind: "line", colour: theme.seriesMid }, label: t("panel.timeline.card.mid"), value: `${fmt.fixed(store.priceOf(mid), decimals + 1)} ${t("unit.quote")}` });
    for (const lane of this.lanes) {
      if (lane.kind === "perp-spot") {
        const v = this.basisAt(index);
        if (Number.isFinite(v)) rows.push({ swatch: { kind: "dotted", colour: theme.seriesReference }, label: lane.name, value: `${fmt.signed(v, 2)} ${t("unit.bp")}` });
        this.dot(lane, x, v);
      } else if (lane.kind === "flow") {
        // Aggressor volume of the bar under the cursor.
        const bucketS = flowBucketSeconds(useTimelineView.getState().windowS);
        const bucketNs = bucketS * 1e9;
        const atNs = touch.t.at(index) * 1e9;
        const from = Math.floor(atNs / bucketNs) * bucketNs;
        const trades = store.trades;
        let lots = 0;
        for (let seq = this.firstTradeAt(from); seq < trades.count; seq++) {
          const at = seq & trades.mask;
          if (trades.ts[at] >= from + bucketNs) break;
          lots += trades.q[at];
        }
        rows.push({
          swatch: { kind: "none", colour: theme.ink2 },
          label: t("panel.timeline.card.flow", { s: fmt.integer(bucketS) }),
          value: `${fmt.fixed(store.qtyOf(lots), 3)} ${t("unit.base")}`,
        });
      } else if (lane.kind === "spread") {
        const v = touch.spread.at(index);
        rows.push({ swatch: { kind: "none", colour: theme.ink2 }, label: lane.name, value: t(v === 1 ? "panel.ladder.tick" : "panel.ladder.ticks", { n: fmt.integer(v) }) });
        this.dot(lane, x, v);
      } else if (lane.kind === "study" && lane.run && lane.output !== undefined) {
        const run = lane.run;
        const runIdx = run.t.total - 1 - Math.max(0, store.lastQ - run.lastQ) - (touch.t.total - 1 - index);
        if (runIdx < run.t.first || runIdx >= run.t.total) continue;
        const v = run.series[lane.output].at(runIdx);
        rows.push({ swatch: { kind: "none", colour: theme.ink2 }, label: lane.name, value: Number.isFinite(v) && lane.format ? lane.format(v) : "–" });
        this.dot(lane, x, v);
      }
    }
    return rows;
  }

  /** A dot where the cursor crosses the line of a lane. */
  private dot(lane: LaneBox, x: number, value: number): void {
    const scale = this.scales.get(lane.id);
    if (!scale || !Number.isFinite(value)) return;
    const ctx = this.octx;
    const theme = this.theme;
    const top = this.axisHeight + lane.top;
    const inset = theme.space2;
    const y = top + inset + (1 - (value - scale.lo) / (scale.hi - scale.lo)) * (lane.height - 2 * inset);
    if (y < top || y > top + lane.height) return;
    ctx.beginPath();
    ctx.arc(x, y, theme.markerSize / 2 + theme.hairline, 0, 2 * Math.PI);
    ctx.fillStyle = theme.ink1;
    ctx.fill();
    ctx.lineWidth = theme.hairline;
    ctx.strokeStyle = theme.surface0;
    ctx.stroke();
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    const rect = this.base.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    this.pointer = { x, y };
    const plotW = this.plotW;
    if (x < 0 || x >= plotW || y < this.axisHeight) {
      sharedCursor.set("timeline", null);
      return;
    }
    const win = this.window();
    const ns = win.headNs - ((plotW - x) / plotW) * win.spanNs;
    sharedCursor.set("timeline", Math.max(0, Math.round(ns / this.store.quantumNs) * this.store.quantumNs));
    this.overDirty = true;
  };

  private readonly onPointerLeave = (): void => {
    this.pointer = null;
    sharedCursor.set("timeline", null);
    this.overDirty = true;
  };

  /** A click on a lane fixes the instant under the pointer. */
  private readonly onClick = (event: MouseEvent): void => {
    const rect = this.base.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const plotW = this.plotW;
    if (x < 0 || x >= plotW || y < this.axisHeight) return;
    const win = this.window();
    fixInstant(this.store, win.headNs - ((plotW - x) / plotW) * win.spanNs);
  };
}
