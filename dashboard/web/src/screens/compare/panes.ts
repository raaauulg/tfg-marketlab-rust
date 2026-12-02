// The two canvases of a column of the comparison: the heat map of the book (with the trades, the mid, the
// perpetual at the level of the spot, the stretches without a valid book and the playhead) and the price chart
// below it (mid and perpetual). Each canvas also holds its price axis on the right and its time axis below.
// Both columns read the same `SharedView`: the same clock, the same window of time and, when the columns are
// synchronised, the same price range and colour scale.

import { DEPTH_LN_MAX, DEPTH_META_STRIDE, type FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { setCanvasLabels, type CanvasLabel } from "../../panels/shared/canvasLabels";
import { createCanvas, niceStep, sizeCanvas, type PanelRenderer } from "../../panels/shared/renderer";
import { buildRampLut, canvasFont, hexToRgb, readTheme, type Theme } from "../../ui";
import { clipIntervals, type Interval } from "./spans";
import { depthIndex, lodFor, touchIndex, type ColumnKind, type PriceRange, type SharedFrame, type SharedView } from "./view";

/** Width of the price axis and height of the time axis, in CSS pixels (the approved design: 54 and 18). */
export const AXIS_W = 54;
export const TIME_H = 18;
/** Shortest time between two paints, in ms. */
const MIN_PAINT_MS = 120;
/** Most trades drawn in one paint (the newest). */
const MAX_BUBBLES = 6000;

export interface PaneInputs {
  kind: ColumnKind;
  view: SharedView;
  /** The store of the column now (it changes when the session does). */
  store: () => FeedStore | null;
  /** Stretches without a valid book of the real tape, in ns of session time (drawn on the real column only). */
  invalid: () => readonly Interval[];
  /**
   * How far from the best price of each side the book of the column is known for sure, in ticks (the band of the
   * real tape, §6.3); null or absent when the whole book is sent. Beyond it the heat is shaded, not left empty.
   */
  reach?: () => number | null;
}

/** Time ticks of a window: a round step that gives at most `maxTicks`. */
export function timeTicks(fromQ: number, endQ: number, quantumNs: number, maxTicks = 6): number[] {
  const seconds = ((endQ - fromQ) * quantumNs) / 1e9;
  const stepS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800].find((s) => seconds / s <= maxTicks) ?? 3600;
  const stepQ = Math.round((stepS * 1e9) / quantumNs);
  const out: number[] = [];
  for (let q = Math.ceil(fromQ / stepQ) * stepQ; q < endQ; q += stepQ) if (q > fromQ) out.push(q);
  return out;
}

/** Price ticks of a range in absolute ticks, with the decimals their labels need. */
export function priceTicks(range: PriceRange, tickSize: number, maxTicks: number): { ticks: number[]; decimals: number } {
  const step = niceStep((range[1] - range[0]) * tickSize, maxTicks) / tickSize;
  const decimals = Math.max(0, Math.ceil(-Math.log10(step * tickSize) - 1e-9));
  const ticks: number[] = [];
  for (let p = Math.ceil(range[0] / step) * step; p <= range[1]; p += step) ticks.push(p);
  return { ticks, decimals };
}

/** A canvas of a column with its axes: the shared drawing of both panes. */
abstract class Pane implements PanelRenderer {
  readonly id: string;
  protected readonly canvas: HTMLCanvasElement;
  protected readonly ctx: CanvasRenderingContext2D;
  protected theme: Theme;
  protected t: Translate;
  protected fmt: Formatters;
  protected width = 0;
  protected height = 0;
  protected dpr = 1;
  protected labels: CanvasLabel[] = [];
  private seen = "";
  private lastPaint = 0;
  private hatch: CanvasPattern | null = null;

  constructor(container: HTMLElement, id: string, protected readonly inputs: PaneInputs, t: Translate, fmt: Formatters) {
    this.id = id;
    this.canvas = createCanvas(container, "ml-compare-pane__canvas");
    this.canvas.dataset.testid = id;
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.t = t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.themeChanged();
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.seen = "";
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.canvas, width, height, dpr);
    this.seen = "";
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.hatch = null;
    this.themeChanged();
    this.seen = "";
  }

  dispose(): void {
    this.canvas.remove();
  }

  /** Repaints when the shared frame or the size changed, a few times a second at most. */
  frame(now: number): boolean {
    if (this.width < 40 || this.height < 30) return false;
    const shared = this.inputs.view.frame(now);
    const store = this.inputs.store();
    const key = shared && store ? `${shared.endQ}|${store.version}|${this.keyOf(shared)}|${this.width}|${this.height}|${this.inputs.view.synced}` : `none|${this.width}|${this.height}`;
    if (key === this.seen || now - this.lastPaint < MIN_PAINT_MS) return false;
    this.seen = key;
    this.lastPaint = now;
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    this.labels = [];
    ctx.fillStyle = this.theme.surface0;
    ctx.fillRect(0, 0, this.plotW, this.plotH);
    if (shared && store) this.paint(shared, store);
    this.paintFrame();
    setCanvasLabels(this.canvas, this.id, this.labels);
    return true;
  }

  protected get plotW(): number {
    return Math.max(0, this.width - AXIS_W);
  }

  protected get plotH(): number {
    return Math.max(0, this.height - TIME_H);
  }

  protected themeChanged(): void {}

  protected keyOf(shared: SharedFrame): string {
    const range = this.rangeOf(shared);
    return range ? `${range[0].toFixed(2)}|${range[1].toFixed(2)}` : "";
  }

  protected abstract rangeOf(shared: SharedFrame): PriceRange | null;
  protected abstract paint(shared: SharedFrame, store: FeedStore): void;

  /** The axes' frame: the border of the price axis and of the time axis, and the unit in the corner. */
  private paintFrame(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    ctx.fillStyle = theme.axis;
    ctx.fillRect(this.plotW, 0, 1, this.height);
    ctx.fillRect(0, this.plotH, this.width, 1);
    const unit = this.inputs.store()?.feed.quote ?? "";
    if (unit) this.text(unit, this.plotW + AXIS_W / 2, this.plotH + TIME_H / 2, { align: "center", colour: theme.ink3 });
  }

  /** Paints a label and registers it for the overflow checker. */
  protected text(
    text: string,
    x: number,
    y: number,
    options: { align?: CanvasTextAlign; colour?: string; weight?: number; within?: CanvasLabel["within"]; plate?: boolean } = {},
  ): CanvasLabel {
    const ctx = this.ctx;
    const theme = this.theme;
    ctx.font = canvasFont(theme, theme.textXs, options.weight ?? theme.weightRegular);
    ctx.textBaseline = "middle";
    ctx.textAlign = options.align ?? "left";
    const width = ctx.measureText(text).width;
    const left = options.align === "center" ? x - width / 2 : options.align === "right" ? x - width : x;
    const height = theme.textXs + 2;
    if (options.plate) {
      const pad = theme.space3;
      ctx.fillStyle = theme.scrim;
      ctx.fillRect(left - pad, y - height / 2 - 2, width + 2 * pad, height + 4);
      ctx.strokeStyle = theme.borderStrong;
      ctx.lineWidth = 1;
      ctx.strokeRect(left - pad + 0.5, y - height / 2 - 1.5, width + 2 * pad - 1, height + 3);
    }
    ctx.fillStyle = options.colour ?? theme.ink2;
    ctx.fillText(text, x, y);
    const label: CanvasLabel = { text, x: left, y: y - height / 2, width, height, ...(options.within ? { within: options.within } : {}) };
    this.labels.push(label);
    return label;
  }

  protected measure(text: string, weight = this.theme.weightRegular): number {
    this.ctx.font = canvasFont(this.theme, this.theme.textXs, weight);
    return this.ctx.measureText(text).width;
  }

  /** x of an instant (ns) in the plot. */
  protected xOf(ns: number, shared: SharedFrame, quantumNs: number): number {
    const fromNs = (shared.endQ - shared.spanQ) * quantumNs;
    const toNs = shared.endQ * quantumNs;
    return ((ns - fromNs) / (toNs - fromNs)) * this.plotW;
  }

  /** The grid of the plot (price and time ticks) and the labels of both axes. */
  protected paintAxes(shared: SharedFrame, store: FeedStore, range: PriceRange, maxPriceTicks: number, nowLabel: boolean): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const w = this.plotW;
    const h = this.plotH;
    const { ticks, decimals } = priceTicks(range, store.feed.tick_size, maxPriceTicks);
    const quantumNs = store.quantumNs;
    const fromQ = shared.endQ - shared.spanQ;
    const times = timeTicks(fromQ, shared.endQ, quantumNs, Math.max(2, Math.floor(w / 110)));
    ctx.strokeStyle = theme.hover;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const p of ticks) {
      const y = Math.round(((range[1] - p) / (range[1] - range[0])) * h) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    for (const q of times) {
      const x = Math.round(((q - fromQ) / shared.spanQ) * w) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.stroke();
    for (const p of ticks) {
      const y = ((range[1] - p) / (range[1] - range[0])) * h;
      if (y < 7 || y > h - 7) continue;
      this.text(this.fmt.fixed(p * store.feed.tick_size, decimals), w + 5, y);
    }
    const nowText = this.t("compare.now");
    const nowW = nowLabel ? this.measure(nowText, theme.weightBold) : 0;
    if (nowLabel) this.text(nowText, w - 4, h + TIME_H / 2 + 1, { align: "right", colour: theme.ink1, weight: theme.weightBold });
    for (const q of times) {
      const x = ((q - fromQ) / shared.spanQ) * w;
      const label = this.fmt.clock(q * quantumNs, 0);
      const half = this.measure(label) / 2;
      if (x - half < 2 || x + half > w - (nowLabel ? nowW + 10 : 2)) continue;
      this.text(label, x, h + TIME_H / 2 + 1, { align: "center" });
    }
  }

  /** The hatch of a stretch without a valid book. */
  protected hatchPattern(): CanvasPattern | string {
    if (this.hatch) return this.hatch;
    const tile = document.createElement("canvas");
    tile.width = tile.height = 6;
    const g = tile.getContext("2d");
    if (!g) return this.theme.markGap;
    const [sr, sg, sb] = hexToRgb(this.theme.surface0);
    const [ir, ig, ib] = hexToRgb(this.theme.ink2);
    g.fillStyle = `rgba(${sr}, ${sg}, ${sb}, 0.92)`;
    g.fillRect(0, 0, 6, 6);
    g.strokeStyle = `rgba(${ir}, ${ig}, ${ib}, 0.3)`;
    g.lineWidth = 1.6;
    g.beginPath();
    for (let k = -6; k <= 12; k += 6) {
      g.moveTo(k, 0);
      g.lineTo(k + 6, 6);
    }
    g.stroke();
    this.hatch = this.ctx.createPattern(tile, "repeat");
    return this.hatch ?? this.theme.markGap;
  }

  /** The stretches without a valid book in view, hatched; returns them in pixels. */
  protected paintInvalid(shared: SharedFrame, store: FeedStore): Array<{ x0: number; x1: number; from: number; to: number }> {
    if (this.inputs.kind !== "real") return [];
    const quantumNs = store.quantumNs;
    const fromNs = (shared.endQ - shared.spanQ) * quantumNs;
    const toNs = shared.endQ * quantumNs;
    const ctx = this.ctx;
    const out: Array<{ x0: number; x1: number; from: number; to: number }> = [];
    const [ir, ig, ib] = hexToRgb(this.theme.ink2);
    for (const [from, to] of clipIntervals(this.inputs.invalid(), fromNs, toNs)) {
      const x0 = Math.floor(this.xOf(from, shared, quantumNs));
      const x1 = Math.max(x0 + 2, Math.ceil(this.xOf(to, shared, quantumNs)));
      ctx.fillStyle = this.hatchPattern();
      ctx.fillRect(x0, 0, x1 - x0, this.plotH);
      ctx.fillStyle = `rgba(${ir}, ${ig}, ${ib}, 0.4)`;
      ctx.fillRect(x0, 0, 1, this.plotH);
      ctx.fillRect(x1 - 1, 0, 1, this.plotH);
      out.push({ x0, x1, from, to });
    }
    return out;
  }

  /** The mid (solid) and the perpetual at the level of the spot (dots) over the window. */
  protected paintLines(shared: SharedFrame, store: FeedStore, range: PriceRange): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const w = this.plotW;
    const h = this.plotH;
    const fromQ = shared.endQ - shared.spanQ;
    const base = store.feed.price_base;
    const yOf = (price: number) => ((range[1] - price) / (range[1] - range[0])) * h;
    const touch = store.touch;
    const firstRef = store.refs.count === 0 ? Infinity : store.refs.count > store.refs.capacity ? -Infinity : store.refs.ts[0];
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    const basis = shared.basisTicks;
    if (basis === basis) {
      ctx.fillStyle = theme.seriesReference;
      let lastX = -Infinity;
      for (let x = 0; x < w; x++) {
        if (x - lastX < 5) continue;
        const q = fromQ + Math.floor(((x + 0.5) * shared.spanQ) / w);
        const i = touchIndex(store, q);
        if (i < 0 || (q + 1) * store.quantumNs <= firstRef) continue;
        const ref = touch.ref.at(i);
        if (ref !== ref) continue;
        lastX = x;
        ctx.beginPath();
        ctx.arc(x, yOf(base + ref - basis), 1.2, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    ctx.beginPath();
    let pen = false;
    // The mid of the real tape is not drawn across a stretch without a valid book (its touch is not usable there).
    const gaps = this.inputs.kind === "real" ? clipIntervals(this.inputs.invalid(), fromQ * store.quantumNs, shared.endQ * store.quantumNs) : [];
    let gap = 0;
    for (let x = 0; x < w; x++) {
      const q = fromQ + Math.floor(((x + 0.5) * shared.spanQ) / w);
      const i = touchIndex(store, q);
      const atNs = (q + 0.5) * store.quantumNs;
      while (gap < gaps.length && gaps[gap][1] <= atNs) gap++;
      const hidden = gap < gaps.length && gaps[gap][0] <= atNs;
      const mid = i >= 0 && !hidden ? touch.mid.at(i) : Number.NaN;
      if (mid !== mid) {
        pen = false;
        continue;
      }
      const y = yOf(base + mid);
      if (pen) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      pen = true;
    }
    ctx.strokeStyle = theme.seriesMid;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.restore();
  }
}

/** The heat map of the book of one column. */
export class HeatPane extends Pane {
  private lut: { bid: Uint8Array; ask: Uint8Array } = { bid: new Uint8Array(0), ask: new Uint8Array(0) };
  /** The colour of the cells beyond the reach of the band (the book is not known there). */
  private beyond: [number, number, number] = [0, 0, 0];
  private image: ImageData | null = null;
  private readonly scratch = document.createElement("canvas");

  constructor(container: HTMLElement, inputs: PaneInputs, t: Translate, fmt: Formatters) {
    super(container, `compare-heat-${inputs.kind}`, inputs, t, fmt);
    // The fields of this class are set after the base constructor ran: the ramps are built again here.
    this.themeChanged();
  }

  protected override themeChanged(): void {
    this.lut = { bid: buildRampLut(this.theme.surface0, this.theme.heatBid), ask: buildRampLut(this.theme.surface0, this.theme.heatAsk) };
    const surface = hexToRgb(this.theme.surface0);
    const ink = hexToRgb(this.theme.ink2);
    this.beyond = [0, 1, 2].map((k) => Math.round(surface[k] + (ink[k] - surface[k]) * 0.14)) as [number, number, number];
  }

  override resize(width: number, height: number, dpr: number): void {
    super.resize(width, height, dpr);
    this.image = null;
    this.inputs.view.heatHeight = Math.max(1, height - TIME_H);
  }

  protected rangeOf(shared: SharedFrame): PriceRange | null {
    return shared.heat[this.inputs.kind];
  }

  protected paint(shared: SharedFrame, store: FeedStore): void {
    const range = shared.heat[this.inputs.kind];
    if (!range) return;
    this.paintHeat(shared, store, range);
    this.paintAxes(shared, store, range, Math.max(3, Math.floor(this.plotH / 60)), false);
    const gaps = this.paintInvalid(shared, store);
    this.paintLines(shared, store, range);
    this.paintTrades(shared, store, range);
    this.paintGapLabels(gaps, store);
    // The playhead: the common clock, at the right edge.
    const ctx = this.ctx;
    ctx.globalAlpha = 0.75;
    ctx.fillStyle = this.theme.ink1;
    ctx.fillRect(this.plotW - 2, 0, 2, this.plotH);
    ctx.globalAlpha = 1;
    if (this.inputs.kind === "real") {
      const text = this.t("compare.lacks");
      const within = { x: 0, y: 0, width: this.plotW, height: this.plotH };
      if (this.measure(text) + 24 < this.plotW) this.text(text, this.theme.space5, this.plotH - this.theme.space6, { plate: true, within });
    }
  }

  private paintHeat(shared: SharedFrame, store: FeedStore, range: PriceRange): void {
    const depth = store.depth;
    const w = Math.floor(this.plotW);
    const h = Math.floor(this.plotH);
    if (!depth || w < 1 || h < 1) return;
    let image = this.image;
    if (!image || image.width !== w || image.height !== h) image = this.image = new ImageData(w, h);
    const pixels = image.data;
    const surface = this.lut.bid;
    const ticksPerPx = (range[1] - range[0]) / h;
    const lod = lodFor(depth.lods, depth.rows, ticksPerPx, range[1] - range[0]);
    const lodTicks = depth.lods[lod];
    const half = depth.rows / 2;
    const base = store.feed.price_base;
    const colour = shared.colour[this.inputs.kind];
    const lnLo = colour ? colour[0] : Math.log(200);
    const lnHi = colour ? colour[1] : Math.log(150_000);
    const scale = 254 / Math.max(1e-9, lnHi - lnLo);
    const colourOf = new Uint8Array(256);
    for (let v = 1; v < 256; v++) {
      const ln = ((v - 1) / 254) * DEPTH_LN_MAX;
      colourOf[v] = Math.max(1, Math.min(255, Math.round(1 + (ln - lnLo) * scale)));
    }
    const fromQ = shared.endQ - shared.spanQ;
    const reach = this.inputs.reach?.() ?? null;
    const beyond = this.beyond;
    for (let x = 0; x < w; x++) {
      const q = fromQ + Math.floor(((x + 0.5) * shared.spanQ) / w);
      const index = depthIndex(store, q);
      const known = index >= 0;
      const slot = known ? index % depth.capacity : 0;
      const center = known ? depth.meta[slot * DEPTH_META_STRIDE] : 0;
      const rowBase = slot * depth.rowBytes + lod * depth.rows * 2;
      // The band of the real tape: below `lowest` and above `highest` the book of this quantum is not known.
      let lowest = -Infinity;
      let highest = Infinity;
      if (reach !== null && known) {
        const i = touchIndex(store, q);
        const bid = i >= 0 ? store.touch.bid.at(i) : Number.NaN;
        const ask = i >= 0 ? store.touch.ask.at(i) : Number.NaN;
        if (bid === bid) lowest = bid - reach;
        if (ask === ask) highest = ask + reach;
      }
      for (let y = 0; y < h; y++) {
        const o = (y * w + x) * 4;
        let r = surface[0];
        let g = surface[1];
        let b = surface[2];
        const price = range[1] - (y + 0.5) * ticksPerPx - base;
        if (known && (price < lowest || price > highest)) {
          r = beyond[0];
          g = beyond[1];
          b = beyond[2];
        } else if (known) {
          const bucket = Math.floor((price - center) / lodTicks) + half;
          if (bucket >= 0 && bucket < depth.rows) {
            const bid = depth.data[rowBase + bucket * 2];
            const ask = depth.data[rowBase + bucket * 2 + 1];
            if (bid > 0 || ask > 0) {
              const lut = bid >= ask ? this.lut.bid : this.lut.ask;
              const c = colourOf[bid >= ask ? bid : ask] * 4;
              r = lut[c];
              g = lut[c + 1];
              b = lut[c + 2];
            }
          }
        }
        pixels[o] = r;
        pixels[o + 1] = g;
        pixels[o + 2] = b;
        pixels[o + 3] = 255;
      }
    }
    const scratch = this.scratch;
    if (scratch.width !== w || scratch.height !== h) {
      scratch.width = w;
      scratch.height = h;
    }
    scratch.getContext("2d")?.putImageData(image, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.drawImage(scratch, 0, 0, w, h);
  }

  /** The trades of the window: a dot at their price, its area by their size, its colour by the aggressor. */
  private paintTrades(shared: SharedFrame, store: FeedStore, range: PriceRange): void {
    const trades = store.trades;
    if (trades.count === 0) return;
    const ctx = this.ctx;
    const theme = this.theme;
    const quantumNs = store.quantumNs;
    const fromNs = (shared.endQ - shared.spanQ) * quantumNs;
    const toNs = shared.endQ * quantumNs;
    const first = Math.max(trades.lowerBound(fromNs), trades.count - MAX_BUBBLES);
    const base = store.feed.price_base;
    const lot = store.feed.lot_size;
    const h = this.plotH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, this.plotW, h);
    ctx.clip();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = theme.surface0;
    for (let seq = first; seq < trades.count; seq++) {
      const k = seq & trades.mask;
      const ts = trades.ts[k];
      if (ts > toNs) break;
      const x = this.xOf(ts, shared, quantumNs);
      const y = ((range[1] - (base + trades.p[k])) / (range[1] - range[0])) * h;
      const size = trades.q[k] * lot;
      const radius = (3 + 6 * Math.sqrt(Math.min(4, Math.max(0, size)))) / 2;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, 2 * Math.PI);
      ctx.fillStyle = trades.a[k] > 0 ? theme.sideBid : theme.sideAsk;
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  /** The label of the stretches without a valid book: left of the stretch, or right when there is no room. */
  private paintGapLabels(gaps: Array<{ x0: number; x1: number; from: number; to: number }>, store: FeedStore): void {
    const within = { x: 0, y: 0, width: this.plotW, height: this.plotH };
    let lastRight = -Infinity;
    for (const gap of gaps) {
      const text = this.t("compare.invalid.label", { from: this.fmt.clock(gap.from, 0), to: this.fmt.clock(gap.to, 0) });
      const width = this.measure(text);
      const pad = this.theme.space3;
      let left = gap.x0 - 6 - width - pad;
      if (left - pad < 2) left = gap.x1 + 6 + pad;
      if (left + width + pad > this.plotW - 4 || left - pad < lastRight) continue;
      this.text(text, left, this.theme.space4 + 8, { plate: true, colour: this.theme.ink1, within });
      lastRight = left + width + pad + 4;
    }
    void store;
  }
}

/** The price chart of one column: the mid and the perpetual at the level of the spot. */
export class PricePane extends Pane {
  constructor(container: HTMLElement, inputs: PaneInputs, t: Translate, fmt: Formatters) {
    super(container, `compare-price-${inputs.kind}`, inputs, t, fmt);
  }

  protected rangeOf(shared: SharedFrame): PriceRange | null {
    return shared.price[this.inputs.kind];
  }

  protected paint(shared: SharedFrame, store: FeedStore): void {
    const range = shared.price[this.inputs.kind];
    if (!range) return;
    this.paintAxes(shared, store, range, Math.max(2, Math.floor(this.plotH / 45)), true);
    this.paintInvalid(shared, store);
    this.paintLines(shared, store, range);
  }
}
