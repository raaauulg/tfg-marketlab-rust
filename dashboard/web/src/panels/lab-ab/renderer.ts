// The two heat maps of «Market A against B»: the book of A and of its twin B over the same window, on one price
// axis and one colour scale, with the mid (solid), the perpetual (dots), the injections of A (a line, a span for
// the ones that last, a flag with their text) and the own orders (a dot on the mid of A).
//
// The books come from the depth history of each store (`DepthHistory`): one row of quantised quantities per
// quantum, centred on the mid of that quantum, at several resolutions. Both panes are painted into one image
// per pane at CSS resolution and scaled to the device pixels, a few times a second at most.

import { DEPTH_LN_MAX, DEPTH_META_STRIDE } from "../../core/store/depthHistory";
import type { FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { buildRampLut, canvasFont, readTheme, type Theme } from "../../ui";
import type { ActionRecord } from "../../screens/lab/actions";
import type { FeedSeries } from "../../screens/lab/series";
import { createCanvas, niceStep, sizeCanvas, type PanelRenderer } from "../shared/renderer";

/** Width of the shared price axis and height of the time axes, in CSS pixels. */
export const PRICE_AXIS_W = 60;
export const TIME_AXIS_H = 20;
/** Shortest time between two paints, in ms. */
const MIN_PAINT_MS = 200;

export interface AbFeed {
  store: FeedStore;
  series: FeedSeries;
}

export interface AbMark {
  record: ActionRecord;
  label: string;
  /** End of the span the action covers (a shock, a withdrawal), in ns; NaN for an instant. */
  endNs: number;
}

export interface AbScale {
  /** Ends of the colour scale, in lots per bucket (NaN before the first paint), and the bucket in ticks. */
  lo: number;
  hi: number;
  bucketTicks: number;
}

export class AbRenderer implements PanelRenderer {
  readonly id = "ab-compare";
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private theme: Theme;
  private t: Translate;
  private fmt: Formatters;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private a: AbFeed | null = null;
  private b: AbFeed | null = null;
  private marks: AbMark[] = [];
  private bLabel = "";
  private windowQuanta = 1800;
  private lut: { bid: Uint8Array; ask: Uint8Array } = { bid: new Uint8Array(0), ask: new Uint8Array(0) };
  private lnLo = Number.NaN;
  private lnHi = Number.NaN;
  private bucketTicks = 1;
  private seen = "";
  private lastPaint = 0;
  private images: [ImageData | null, ImageData | null] = [null, null];
  private readonly scratch = document.createElement("canvas");

  constructor(container: HTMLElement, t: Translate, fmt: Formatters) {
    this.canvas = createCanvas(container, "ml-lab-ab__canvas");
    const ctx = this.canvas.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.t = t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.buildLut();
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.seen = "";
  }

  setFeeds(a: AbFeed | null, b: AbFeed | null): void {
    this.a = a;
    this.b = b;
    this.seen = "";
  }

  setMarks(marks: AbMark[], bLabel: string): void {
    this.marks = marks;
    this.bLabel = bLabel;
    this.seen = "";
  }

  setWindowSeconds(seconds: number, quantumNs: number): void {
    this.windowQuanta = Math.max(10, Math.round((seconds * 1e9) / quantumNs));
    this.seen = "";
  }

  get scale(): AbScale {
    return { lo: Math.exp(this.lnLo), hi: Math.exp(this.lnHi), bucketTicks: this.bucketTicks };
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.canvas, width, height, dpr);
    this.images = [null, null];
    this.seen = "";
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.buildLut();
    this.seen = "";
  }

  dispose(): void {
    this.canvas.remove();
  }

  private buildLut(): void {
    this.lut = { bid: buildRampLut(this.theme.surface0, this.theme.heatBid), ask: buildRampLut(this.theme.surface0, this.theme.heatAsk) };
  }

  /** Width of one pane and height of the plots, in CSS pixels. */
  private get geometry(): { paneW: number; plotH: number } {
    return { paneW: Math.max(0, Math.floor((this.width - PRICE_AXIS_W - 1) / 2)), plotH: Math.max(0, this.height - TIME_AXIS_H) };
  }

  frame(now: number): boolean {
    const a = this.a;
    if (!a || this.width < 40 || this.height < 40) return false;
    const key = `${a.store.version}|${this.b?.store.version ?? -1}|${this.width}|${this.height}`;
    if (key === this.seen || now - this.lastPaint < MIN_PAINT_MS) return false;
    this.seen = key;
    this.lastPaint = now;
    this.paint();
    return true;
  }

  /** The newest quantum both feeds have (A alone without B). */
  private endQ(): number {
    const a = this.a!;
    const b = this.b;
    const endA = a.store.nextQ;
    return b && b.store.nextQ > 0 ? Math.min(endA, b.store.nextQ) : endA;
  }

  /** Price range in view, in absolute ticks: the mids and perpetuals of both feeds with a margin. */
  private priceRange(fromQ: number, toQ: number): [number, number] {
    let lo = Infinity;
    let hi = -Infinity;
    for (const feed of [this.a, this.b]) {
      if (!feed) continue;
      const series = feed.series;
      const step = Math.max(1, Math.floor((toQ - fromQ) / 400));
      for (let q = fromQ; q < toQ; q += step) {
        const s = series.slot(q);
        if (s < 0) continue;
        for (const v of [series.mid[s], series.ref[s]]) {
          if (Number.isFinite(v)) {
            lo = Math.min(lo, v);
            hi = Math.max(hi, v);
          }
        }
      }
    }
    if (!Number.isFinite(lo)) {
      const mid = this.a!.store.touch.mid.last();
      const base = this.a!.store.feed.price_base;
      lo = hi = Number.isFinite(mid) ? base + mid : base;
    }
    // At least ±4 bp around the middle, and a fifth of the range as margin.
    const middle = (lo + hi) / 2;
    const half = Math.max((hi - lo) / 2 * 1.2, middle * 4e-4);
    return [middle - half, middle + half];
  }

  private paint(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const dpr = this.dpr;
    const { paneW, plotH } = this.geometry;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const endQ = this.endQ();
    const fromQ = endQ - this.windowQuanta;
    const [lo, hi] = this.priceRange(fromQ, endQ);
    const ticksPerPx = (hi - lo) / Math.max(1, plotH);
    this.updateScale(fromQ, endQ, lo, hi, plotH);
    const feeds = [this.a, this.b];
    for (let pane = 0; pane < 2; pane++) {
      const x0 = pane * (paneW + 1);
      ctx.fillStyle = theme.surface0;
      ctx.fillRect(x0, 0, paneW, plotH);
      const feed = feeds[pane];
      if (!feed) continue;
      this.paintHeat(pane, feed, x0, paneW, plotH, fromQ, endQ, hi, ticksPerPx);
      this.paintGrid(x0, paneW, plotH, lo, hi, fromQ, endQ, feed.store.quantumNs);
      if (pane === 0) this.paintMarks(feed, x0, paneW, plotH, fromQ, endQ, hi, ticksPerPx);
      this.paintLines(feed, x0, paneW, plotH, fromQ, endQ, hi, ticksPerPx);
      this.paintTimeAxis(x0, paneW, plotH, fromQ, endQ, feed.store.quantumNs);
      if (pane === 1 && this.bLabel) this.paintNote(this.bLabel, x0 + paneW - theme.space4, plotH - theme.space4);
    }
    this.paintPriceAxis(2 * paneW + 1, plotH, lo, hi);
  }

  /** The colour scale shared by both panes: the 10th to 99.5th percentile of the buckets in view, eased. */
  private updateScale(fromQ: number, endQ: number, lo: number, hi: number, plotH: number): void {
    const histogram = new Uint32Array(256);
    let occupied = 0;
    const ticksPerPx = (hi - lo) / Math.max(1, plotH);
    for (const feed of [this.a, this.b]) {
      const depth = feed?.store.depth;
      if (!feed || !depth || depth.total === 0) continue;
      const lod = this.lodFor(feed.store, ticksPerPx, hi - lo);
      const index = depth.total - 1 - (feed.store.nextQ - endQ);
      if (index < depth.first) continue;
      const slot = index % depth.capacity;
      const base = slot * depth.rowBytes + lod * depth.rows * 2;
      for (let i = 0; i < depth.rows * 2; i++) {
        const v = depth.data[base + i];
        if (v > 0) {
          histogram[v]++;
          occupied++;
        }
      }
      void fromQ;
    }
    if (occupied < 4) return;
    const quantile = (p: number): number => {
      let seen = 0;
      for (let v = 1; v < 256; v++) {
        seen += histogram[v];
        if (seen >= p * occupied) return v;
      }
      return 255;
    };
    const nextLo = ((quantile(0.1) - 1) / 254) * DEPTH_LN_MAX - 0.7;
    const nextHi = Math.max(nextLo + 2, ((quantile(0.995) - 1) / 254) * DEPTH_LN_MAX + 0.3);
    if (!Number.isFinite(this.lnLo)) {
      this.lnLo = nextLo;
      this.lnHi = nextHi;
    } else {
      this.lnLo += (nextLo - this.lnLo) * 0.2;
      this.lnHi += (nextHi - this.lnHi) * 0.2;
    }
  }

  /** The finest level of detail whose buckets are about a pixel tall and whose window covers the view. */
  private lodFor(store: FeedStore, ticksPerPx: number, span: number): number {
    const depth = store.depth!;
    for (let i = 0; i < depth.lods.length; i++) {
      const ticks = depth.lods[i];
      if (ticks * 2 >= ticksPerPx && ticks * depth.rows >= span * 1.1) return i;
    }
    return depth.lods.length - 1;
  }

  private paintHeat(pane: 0 | 1 | number, feed: AbFeed, x0: number, w: number, h: number, fromQ: number, endQ: number, top: number, ticksPerPx: number): void {
    const store = feed.store;
    const depth = store.depth;
    if (!depth || w < 1 || h < 1) return;
    let image = this.images[pane as 0 | 1];
    if (!image || image.width !== w || image.height !== h) {
      image = new ImageData(w, h);
      this.images[pane as 0 | 1] = image;
    }
    const pixels = image.data;
    const surface = this.lut.bid;
    const lod = this.lodFor(store, ticksPerPx, ticksPerPx * h);
    const lodTicks = depth.lods[lod];
    this.bucketTicks = lodTicks;
    const half = depth.rows / 2;
    const span = endQ - fromQ;
    const base = store.feed.price_base;
    const lnLo = Number.isFinite(this.lnLo) ? this.lnLo : Math.log(200);
    const lnHi = Number.isFinite(this.lnHi) ? this.lnHi : Math.log(150_000);
    const scale = 254 / Math.max(1e-9, lnHi - lnLo);
    // The colour of every quantised byte, once per paint.
    const colourOf = new Uint8Array(256);
    for (let v = 1; v < 256; v++) {
      const ln = ((v - 1) / 254) * DEPTH_LN_MAX;
      colourOf[v] = Math.max(1, Math.min(255, Math.round(1 + (ln - lnLo) * scale)));
    }
    const latest = depth.total - 1;
    for (let x = 0; x < w; x++) {
      const q = fromQ + Math.floor(((x + 0.5) * span) / w);
      const index = latest - (store.nextQ - 1 - q);
      const known = q >= 0 && index >= depth.first && index <= latest;
      const slot = known ? index % depth.capacity : 0;
      const center = known ? depth.meta[slot * DEPTH_META_STRIDE] : 0;
      const rowBase = slot * depth.rowBytes + lod * depth.rows * 2;
      for (let y = 0; y < h; y++) {
        const o = (y * w + x) * 4;
        let r = surface[0];
        let g = surface[1];
        let bl = surface[2];
        if (known) {
          const price = top - (y + 0.5) * ticksPerPx - base;
          const bucket = Math.floor((price - center) / lodTicks) + half;
          if (bucket >= 0 && bucket < depth.rows) {
            const bid = depth.data[rowBase + bucket * 2];
            const ask = depth.data[rowBase + bucket * 2 + 1];
            if (bid > 0 || ask > 0) {
              const lut = bid >= ask ? this.lut.bid : this.lut.ask;
              const c = colourOf[bid >= ask ? bid : ask] * 4;
              r = lut[c];
              g = lut[c + 1];
              bl = lut[c + 2];
            }
          }
        }
        pixels[o] = r;
        pixels[o + 1] = g;
        pixels[o + 2] = bl;
        pixels[o + 3] = 255;
      }
    }
    const scratch = this.scratch;
    if (scratch.width !== w || scratch.height !== h) {
      scratch.width = w;
      scratch.height = h;
    }
    scratch.getContext("2d")!.putImageData(image, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.drawImage(scratch, x0, 0, w, h);
  }

  private paintGrid(x0: number, w: number, h: number, lo: number, hi: number, fromQ: number, endQ: number, quantumNs: number): void {
    const ctx = this.ctx;
    const tick = this.a!.store.feed.tick_size;
    ctx.strokeStyle = this.theme.hover;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const step = niceStep((hi - lo) * tick, 5) / tick;
    for (let p = Math.ceil(lo / step) * step; p <= hi; p += step) {
      const y = Math.round(((hi - p) / (hi - lo)) * h) + 0.5;
      ctx.moveTo(x0, y);
      ctx.lineTo(x0 + w, y);
    }
    for (const q of this.timeTicks(fromQ, endQ, quantumNs)) {
      const x = Math.round(x0 + ((q - fromQ) / (endQ - fromQ)) * w) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.stroke();
  }

  private timeTicks(fromQ: number, endQ: number, quantumNs: number): number[] {
    const seconds = ((endQ - fromQ) * quantumNs) / 1e9;
    const stepS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800].find((s) => seconds / s <= 6) ?? 3600;
    const stepQ = Math.round((stepS * 1e9) / quantumNs);
    const out: number[] = [];
    // No mark before the start of the session (a window that reaches back past it while A rebuilds): its clock
    // would read 00:00:00 again.
    for (let q = Math.ceil(fromQ / stepQ) * stepQ; q < endQ; q += stepQ) if (q > fromQ && q >= 0) out.push(q);
    return out;
  }

  private paintLines(feed: AbFeed, x0: number, w: number, h: number, fromQ: number, endQ: number, top: number, ticksPerPx: number): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const series = feed.series;
    const span = endQ - fromQ;
    const yOf = (price: number) => (top - price) / ticksPerPx;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, w, h);
    ctx.clip();
    // The perpetual: dots every few pixels.
    ctx.fillStyle = theme.ink2;
    let lastX = -Infinity;
    for (let x = 0; x < w; x++) {
      const q = fromQ + Math.floor(((x + 0.5) * span) / w);
      const s = series.slot(q);
      if (s < 0 || !Number.isFinite(series.ref[s]) || x - lastX < 5) continue;
      lastX = x;
      ctx.beginPath();
      ctx.arc(x0 + x, yOf(series.ref[s]), 1.2, 0, 2 * Math.PI);
      ctx.fill();
    }
    // The mid.
    ctx.beginPath();
    let pen = false;
    for (let x = 0; x < w; x++) {
      const q = fromQ + Math.floor(((x + 0.5) * span) / w);
      const s = series.slot(q);
      const v = s >= 0 ? series.mid[s] : Number.NaN;
      if (!Number.isFinite(v)) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(x0 + x, yOf(v));
      else ctx.moveTo(x0 + x, yOf(v));
      pen = true;
    }
    ctx.strokeStyle = theme.seriesMid;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.restore();
  }

  private paintMarks(feed: AbFeed, x0: number, w: number, h: number, fromQ: number, endQ: number, top: number, ticksPerPx: number): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const quantumNs = feed.store.quantumNs;
    const fromNs = fromQ * quantumNs;
    const toNs = endQ * quantumNs;
    const xOf = (ns: number) => x0 + ((ns - fromNs) / (toNs - fromNs)) * w;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x0, 0, w, h);
    ctx.clip();
    let row = 0;
    for (const mark of this.marks) {
      const at = mark.record.atNs;
      const end = Number.isFinite(mark.endNs) ? mark.endNs : at;
      if (end < fromNs || at > toNs) continue;
      const x = Math.round(xOf(at)) + 0.5;
      if (end > at) {
        ctx.fillStyle = theme.markFlagSpan;
        ctx.fillRect(x, 0, Math.max(1, xOf(Math.min(end, toNs)) - x), h);
      }
      ctx.strokeStyle = theme.markFlagLine;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      if (mark.record.kind === "large_order") {
        const s = feed.series.slot(Math.floor(at / quantumNs));
        const mid = s >= 0 ? feed.series.mid[s] : Number.NaN;
        if (Number.isFinite(mid)) {
          const y = (top - mid) / ticksPerPx;
          ctx.beginPath();
          ctx.arc(x, y, 5.5, 0, 2 * Math.PI);
          ctx.fillStyle = theme.accent;
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = theme.ink1;
          ctx.stroke();
        }
      }
      this.paintFlag(mark.label, Math.max(x0 + 2, x + 6), theme.space3 + row * (theme.textXs + 12), x0 + w);
      row = (row + 1) % 3;
    }
    ctx.restore();
  }

  /** A flag with the text of an injection: a box on the scrim with the accent mark. */
  private paintFlag(text: string, x: number, y: number, maxX: number): void {
    const ctx = this.ctx;
    const theme = this.theme;
    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const pad = theme.space3;
    const boxH = theme.textXs + 8;
    const textW = ctx.measureText(text).width;
    const boxW = textW + 2 * pad + 10;
    const bx = Math.min(x, maxX - boxW - 2);
    ctx.fillStyle = theme.scrim;
    ctx.fillRect(bx, y, boxW, boxH);
    ctx.strokeStyle = theme.borderStrong;
    ctx.lineWidth = 1;
    ctx.strokeRect(bx + 0.5, y + 0.5, boxW - 1, boxH - 1);
    ctx.fillStyle = theme.accentInk;
    ctx.fillRect(bx + pad, y + 3, 1.5, boxH - 6);
    ctx.fillStyle = theme.ink1;
    ctx.fillText(text, bx + pad + 8, y + boxH / 2);
  }

  /** A note in the corner of a pane (bottom right). */
  private paintNote(text: string, right: number, bottom: number): void {
    const ctx = this.ctx;
    const theme = this.theme;
    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const pad = theme.space3;
    const h = theme.textXs + 8;
    const w = ctx.measureText(text).width + 2 * pad;
    ctx.fillStyle = theme.scrim;
    ctx.fillRect(right - w, bottom - h, w, h);
    ctx.strokeStyle = theme.borderStrong;
    ctx.strokeRect(right - w + 0.5, bottom - h + 0.5, w - 1, h - 1);
    ctx.fillStyle = theme.ink2;
    ctx.fillText(text, right - w + pad, bottom - h / 2);
  }

  private paintTimeAxis(x0: number, w: number, plotH: number, fromQ: number, endQ: number, quantumNs: number): void {
    const ctx = this.ctx;
    const theme = this.theme;
    ctx.fillStyle = theme.axis;
    ctx.fillRect(x0, plotH, w, 1);
    ctx.font = canvasFont(theme);
    ctx.textBaseline = "top";
    const nowText = this.t("lab.ab.now");
    ctx.font = canvasFont(theme, theme.textXs, theme.weightBold);
    const nowW = ctx.measureText(nowText).width;
    ctx.fillStyle = theme.ink1;
    ctx.textAlign = "right";
    ctx.fillText(nowText, x0 + w - 4, plotH + 5);
    ctx.font = canvasFont(theme);
    ctx.fillStyle = theme.ink2;
    ctx.textAlign = "center";
    for (const q of this.timeTicks(fromQ, endQ, quantumNs)) {
      const x = x0 + ((q - fromQ) / (endQ - fromQ)) * w;
      const text = this.fmt.clock(q * quantumNs, 0);
      const half = ctx.measureText(text).width / 2;
      if (x - half < x0 + 2 || x + half > x0 + w - nowW - 10) continue;
      ctx.fillText(text, x, plotH + 5);
    }
  }

  private paintPriceAxis(x0: number, plotH: number, lo: number, hi: number): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const tick = this.a!.store.feed.tick_size;
    ctx.fillStyle = theme.axis;
    ctx.fillRect(x0, 0, 1, plotH + TIME_AXIS_H);
    ctx.fillRect(x0, plotH, PRICE_AXIS_W, 1);
    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink2;
    const stepTicks = niceStep((hi - lo) * tick, 5) / tick;
    const decimals = Math.max(0, Math.ceil(-Math.log10(stepTicks * tick) - 1e-9));
    for (let p = Math.ceil(lo / stepTicks) * stepTicks; p <= hi; p += stepTicks) {
      const y = ((hi - p) / (hi - lo)) * plotH;
      if (y < 6 || y > plotH - 6) continue;
      ctx.fillText(this.fmt.fixed(p * tick, decimals), x0 + 6, y);
    }
    ctx.fillStyle = theme.ink3;
    ctx.textAlign = "center";
    ctx.fillText(this.a!.store.feed.quote ?? this.t("unit.quote"), x0 + PRICE_AXIS_W / 2, plotH + TIME_AXIS_H / 2);
  }
}
