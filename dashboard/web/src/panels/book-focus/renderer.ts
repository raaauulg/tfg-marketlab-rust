// The book in three zones on one price axis (design: «Libro protagonista»): «antes», the depth over time as a
// heat map; «ahora», one row per price bucket with the quantity resting on each side; «acumulado», the total
// resting from the touch out to each price. A row of «ahora» is exactly as tall as its bucket is in the heat map,
// so a price reads across the three zones on one line.

import type { Book, FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { HeatmapRenderer } from "../heatmap/renderer";
import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { instantKey, instantView } from "../shared/instant";
import { lotDecimals, quantityText } from "../shared/quantity";
import { createCanvas, forceRaster, niceStep, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";

/** Smallest bar, as a share of its column, so that a level that exists is always seen. */
const MIN_BAR = 0.02;
/** How fast the scales of the bars and of the cumulative curve follow the data (share of the gap per frame). */
const SCALE_EASING = 0.2;

export interface BookFocusCallbacks {
  /** The user moved the view away from the touch, or asked to centre again. */
  onCenterChange(centered: boolean): void;
}

function zone(container: HTMLElement, name: string): HTMLDivElement {
  const div = document.createElement("div");
  div.className = `ml-zone ml-zone--${name}`;
  container.appendChild(div);
  return div;
}

export class BookFocusRenderer implements PanelRenderer {
  readonly id = "book-focus";
  /** The «antes» zone. */
  readonly heat: HeatmapRenderer;

  private readonly store: FeedStore;
  private theme: Theme;
  private t: Translate;
  private fmt: Formatters;
  private readonly callbacks: BookFocusCallbacks;
  private readonly heatZone: HTMLDivElement;
  private readonly nowZone: HTMLDivElement;
  private readonly cumZone: HTMLDivElement;
  private readonly nowCanvas: HTMLCanvasElement;
  private readonly cumCanvas: HTMLCanvasElement;
  private readonly now: CanvasRenderingContext2D;
  private readonly cum: CanvasRenderingContext2D;

  private width = 0;
  private height = 0;
  private dpr = 1;
  /** Ticks per row. */
  private group = 1;
  private centered = true;
  /** Price at the vertical middle, tick offset (also while not centred). */
  private center = Number.NaN;
  private barScale = 0;
  private cumScale = 0;
  private seenVersion = -1;
  private dirty = true;
  private pointerY: number | null = null;
  private seenInstant = -1;
  /** The book drawn (the live one, or the one at the fixed instant; none when that instant is not retained). */
  private book: Book | null = null;
  /** The fixed instant drawn, or null for now. */
  private instantNs: number | null = null;

  // Per row of the view (row 0 at the top): bucket, quantity on each side, cumulative from the touch.
  private rows = 0;
  private kTop = 0;
  private bidQty = new Float64Array(0);
  private askQty = new Float64Array(0);
  private bidCum = new Float64Array(0);
  private askCum = new Float64Array(0);

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters, callbacks: BookFocusCallbacks) {
    this.store = store;
    this.t = t;
    this.fmt = fmt;
    this.callbacks = callbacks;
    this.theme = readTheme();
    this.heatZone = zone(container, "heat");
    this.nowZone = zone(container, "now");
    this.cumZone = zone(container, "cum");
    this.heat = new HeatmapRenderer(this.heatZone, store, t, fmt, { onFollowChange: () => undefined }, {
      priceAxis: false,
      timeAxis: true,
      externalPrice: true,
      cursorSource: "book-focus",
    });
    this.nowCanvas = createCanvas(this.nowZone, "ml-zone__canvas");
    this.cumCanvas = createCanvas(this.cumZone, "ml-zone__canvas");
    const now = this.nowCanvas.getContext("2d", { alpha: false });
    const cum = this.cumCanvas.getContext("2d", { alpha: false });
    if (!now || !cum) throw new Error("2D canvas unavailable");
    this.now = now;
    this.cum = cum;
    for (const canvas of [this.nowCanvas, this.cumCanvas]) {
      canvas.addEventListener("wheel", this.onWheel, { passive: false });
      canvas.addEventListener("pointermove", this.onPointerMove);
      canvas.addEventListener("pointerleave", this.onPointerLeave);
    }
  }

  get available(): boolean {
    return this.heat.available;
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.heat.setI18n(t, fmt);
    this.dirty = true;
  }

  setWindowSeconds(seconds: number): void {
    this.heat.setWindowSeconds(seconds);
  }

  setGroup(ticks: number): void {
    this.group = ticks;
    this.barScale = 0;
    this.cumScale = 0;
    this.dirty = true;
  }

  setCentered(centered: boolean): void {
    this.centered = centered;
    this.dirty = true;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    const theme = this.theme;
    const nowW = theme.focusNowWidth;
    const cumW = theme.focusCumWidth;
    const heatW = Math.max(1, width - nowW - cumW);
    this.heatZone.style.left = "0px";
    this.heatZone.style.width = `${heatW}px`;
    this.nowZone.style.left = `${heatW}px`;
    this.nowZone.style.width = `${nowW}px`;
    this.cumZone.style.left = `${heatW + nowW}px`;
    this.cumZone.style.width = `${cumW}px`;
    this.heat.resize(heatW, height, dpr);
    sizeCanvas(this.nowCanvas, nowW, height, dpr);
    sizeCanvas(this.cumCanvas, cumW, height, dpr);
    this.dirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.heat.setTheme(theme);
    this.resize(this.width, this.height, this.dpr);
  }

  dispose(): void {
    this.heat.dispose();
    this.heatZone.remove();
    this.nowZone.remove();
    this.cumZone.remove();
  }

  private get plotHeight(): number {
    return Math.max(1, this.height - this.theme.axisHeight);
  }

  private get ticksPerPx(): number {
    return this.group / this.theme.rowHeight;
  }

  private priceToY(price: number): number {
    return this.plotHeight / 2 - (price - this.center) / this.ticksPerPx;
  }

  frame(now: number): boolean {
    if (this.width < 2 || this.height < 2) return false;
    const store = this.store;
    const view = instantView(store);
    const key = instantKey(view);
    if (key !== this.seenInstant) {
      this.seenInstant = key;
      this.barScale = 0;
      this.cumScale = 0;
      this.dirty = true;
    }
    const touch = store.touch;
    // At a fixed instant «antes» ends at it, and «ahora» and «acumulado» show the book at it.
    const index = view.kind === "at" ? view.index : touch.t.total - 1;
    this.heat.setViewEnd(view.kind === "at" ? touch.t.total - 1 - view.index : 0);
    const mid = view.kind === "outside" || index < touch.t.first ? Number.NaN : touch.mid.at(index);
    if (mid === mid && (this.centered || this.center !== this.center)) {
      // The middle of the touch bucket at the middle of the view.
      const goal = (Math.floor(mid / this.group) + 0.5) * this.group;
      if (goal !== this.center) {
        this.center = goal;
        this.dirty = true;
      }
    }
    if (this.center === this.center) this.heat.setPriceView(this.center, this.ticksPerPx);
    const drew = this.heat.frame(now);
    if ((view.kind !== "live" || store.version === this.seenVersion) && !this.dirty) return drew;
    this.book = view.kind === "live" ? store.book : view.kind === "at" ? view.book : null;
    this.instantNs = view.kind === "live" ? null : view.tNs;
    this.seenVersion = store.version;
    this.dirty = false;
    this.collect();
    this.drawNow();
    this.drawCum();
    if (renderFlags.forceFinish) {
      forceRaster(this.now);
      forceRaster(this.cum);
    }
    return true;
  }

  /** Quantities per row of the view, and the totals from the touch outwards. */
  private collect(): void {
    const rowH = this.theme.rowHeight;
    const plotH = this.plotHeight;
    const g = this.group;
    const rows = Math.ceil(plotH / rowH) + 2;
    if (rows !== this.rows) {
      this.rows = rows;
      this.bidQty = new Float64Array(rows);
      this.askQty = new Float64Array(rows);
      this.bidCum = new Float64Array(rows);
      this.askCum = new Float64Array(rows);
    }
    this.bidQty.fill(0);
    this.askQty.fill(0);
    this.bidCum.fill(0);
    this.askCum.fill(0);
    if (this.center !== this.center || !this.book) return;
    // Bucket of the top row: the one holding the price at the top edge of the plot.
    this.kTop = Math.floor((this.center + (plotH / 2) * this.ticksPerPx) / g);
    const kTop = this.kTop;
    const { bids, asks } = this.book;
    let maxQty = 0;
    let cum = 0;
    let maxCum = 0;
    for (let i = bids.bestIndex; i >= 0; i--) {
      const row = kTop - Math.floor(bids.prices[i] / g);
      if (row >= rows) break;
      cum += bids.qtys[i];
      if (row < 0) continue;
      this.bidQty[row] += bids.qtys[i];
      this.bidCum[row] = cum;
      maxQty = Math.max(maxQty, this.bidQty[row]);
      maxCum = Math.max(maxCum, cum);
    }
    cum = 0;
    for (let i = asks.bestIndex; i >= 0 && i < asks.length; i++) {
      const row = kTop - Math.floor(asks.prices[i] / g);
      if (row < 0) break;
      cum += asks.qtys[i];
      if (row >= rows) continue;
      this.askQty[row] += asks.qtys[i];
      this.askCum[row] = cum;
      maxQty = Math.max(maxQty, this.askQty[row]);
      maxCum = Math.max(maxCum, cum);
    }
    // A bucket without a level between two that have one keeps the total reached so far: the curve steps,
    // it does not slant across the gap.
    let bidLast = -1;
    for (let row = this.rows - 1; row >= 0; row--) if (this.bidCum[row] > 0) {
      bidLast = row;
      break;
    }
    let running = 0;
    for (let row = 0; row <= bidLast; row++) {
      if (this.bidCum[row] > 0) running = this.bidCum[row];
      else if (running > 0) this.bidCum[row] = running;
    }
    let askLast = this.rows;
    for (let row = 0; row < this.rows; row++) if (this.askCum[row] > 0) {
      askLast = row;
      break;
    }
    running = 0;
    for (let row = this.rows - 1; row >= askLast; row--) {
      if (this.askCum[row] > 0) running = this.askCum[row];
      else if (running > 0) this.askCum[row] = running;
    }
    this.barScale = this.barScale === 0 ? maxQty : this.barScale + (maxQty - this.barScale) * SCALE_EASING;
    this.cumScale = this.cumScale === 0 ? maxCum : this.cumScale + (maxCum - this.cumScale) * SCALE_EASING;
  }

  /** «Ahora»: price and quantity per bucket; the touch on the raised surface. */
  private drawNow(): void {
    const ctx = this.now;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const w = theme.focusNowWidth;
    const plotH = this.plotHeight;
    const rowH = theme.rowHeight;
    const g = this.group;
    const pad = theme.space4;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, w, this.height);
    const painted: CanvasLabel[] = [];
    const empty = { bestIndex: -1, prices: new Int32Array(0) };
    const bids = this.book?.bids ?? empty;
    const asks = this.book?.asks ?? empty;
    const bestBidK = bids.bestIndex >= 0 ? Math.floor(bids.prices[bids.bestIndex] / g) : Number.NaN;
    const bestAskK = asks.bestIndex >= 0 ? Math.floor(asks.prices[asks.bestIndex] / g) : Number.NaN;
    const tick = store.feed.tick_size;
    const lot = store.feed.lot_size;
    const base = store.feed.price_base;
    const decimals = Math.max(0, Math.round(-Math.log10(tick * g)));
    ctx.font = canvasFont(theme, theme.textSm);
    // The price column is as wide as the widest price in view needs, and never narrower than the design's.
    const widest = fmt.fixed((base + (this.kTop + 1) * g) * tick, decimals);
    const priceW = Math.max(theme.focusPriceWidth, Math.ceil(ctx.measureText(widest).width) + 2 * pad);
    const barW = w - priceW - pad;
    const scale = this.barScale > 0 ? this.barScale : 1;
    ctx.textBaseline = "middle";

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, plotH);
    ctx.clip();
    for (let row = 0; row < this.rows; row++) {
      const k = this.kTop - row;
      const top = this.priceToY((k + 1) * g);
      if (top >= plotH) break;
      if (top + rowH <= 0) continue;
      const cy = top + rowH / 2;
      const touch = k === bestBidK || k === bestAskK;
      if (touch) {
        ctx.fillStyle = theme.surface3;
        ctx.fillRect(0, top, w, rowH - theme.hairline);
      } else if (this.pointerY !== null && this.pointerY >= top && this.pointerY < top + rowH) {
        ctx.fillStyle = theme.hover;
        ctx.fillRect(0, top, w, rowH - theme.hairline);
      }
      const bid = this.bidQty[row];
      const ask = this.askQty[row];
      const price = fmt.fixed((base + k * g) * tick, decimals);
      ctx.textAlign = "left";
      ctx.fillStyle = touch ? theme.ink1 : theme.ink2;
      ctx.fillText(price, pad, cy);
      if (cy > rowH / 2 && cy < plotH - rowH / 2) painted.push({ text: price, x: pad, y: top, width: ctx.measureText(price).width, height: rowH });
      if (bid > 0 && ask > 0) {
        // A bucket that holds both sides (a coarse grouping): both quantities, each after its swatch.
        const sw = theme.swatchDot + theme.hairline;
        const text = quantityText(fmt, bid * lot, lotDecimals(lot));
        const text2 = quantityText(fmt, ask * lot, lotDecimals(lot));
        let x = priceW;
        ctx.fillStyle = theme.sideBid;
        ctx.fillRect(x, cy - sw / 2, sw, sw);
        x += sw + theme.space2;
        ctx.fillStyle = theme.ink1;
        ctx.fillText(text, x, cy);
        x += ctx.measureText(text).width + theme.space3;
        ctx.fillStyle = theme.sideAsk;
        ctx.fillRect(x, cy - sw / 2, sw, sw);
        x += sw + theme.space2;
        ctx.fillStyle = theme.ink1;
        ctx.fillText(text2, x, cy);
        x += ctx.measureText(text2).width + theme.space3;
        const label = this.t("panel.bookFocus.touch");
        if (x + ctx.measureText(label).width <= w - pad) {
          ctx.fillStyle = theme.ink2;
          ctx.fillText(label, x, cy);
        }
        continue;
      }
      const qty = bid > 0 ? bid : ask;
      if (qty <= 0) continue;
      const barLen = Math.max(MIN_BAR, Math.min(1, qty / scale)) * barW;
      ctx.fillStyle = bid > 0 ? theme.sideBidBar : theme.sideAskBar;
      ctx.fillRect(priceW, top + theme.hairline, barLen, rowH - 2 * theme.hairline);
      const text = quantityText(fmt, qty * lot, lotDecimals(lot));
      ctx.fillStyle = theme.ink1;
      ctx.fillText(text, priceW + theme.space2, cy);
      if (touch) {
        const label = this.t("panel.bookFocus.touch");
        const lw = ctx.measureText(label).width;
        if (priceW + theme.space2 + ctx.measureText(text).width + theme.space4 + lw <= w - pad) {
          ctx.textAlign = "right";
          ctx.fillStyle = theme.ink2;
          ctx.fillText(label, w - pad, cy);
        }
      }
    }
    ctx.restore();

    // Axis row: the instant the zone shows.
    ctx.fillStyle = theme.axis;
    ctx.fillRect(0, plotH, w, theme.hairline);
    ctx.fillRect(0, 0, theme.hairline, this.height);
    const nowText =
      this.instantNs === null ? this.t("panel.bookFocus.nowAt", { clock: fmt.clock(store.timeNs, 1) }) : this.t("instant.at", { clock: fmt.clock(this.instantNs, 1) });
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink1;
    ctx.font = canvasFont(theme, theme.textSm);
    ctx.fillText(nowText, pad, plotH + theme.axisHeight / 2 + theme.hairline);
    painted.push({ text: nowText, x: pad, y: plotH, width: ctx.measureText(nowText).width, height: theme.axisHeight });
    setCanvasLabels(this.nowCanvas, "book-focus.now", painted);
  }

  /** «Acumulado»: from the touch outwards, the total resting on each side, as two step areas. */
  private drawCum(): void {
    const ctx = this.cum;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const w = theme.focusCumWidth;
    const plotH = this.plotHeight;
    const g = this.group;
    const pad = theme.space4;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = theme.surface0;
    ctx.fillRect(0, 0, w, this.height);
    const painted: CanvasLabel[] = [];
    const lot = store.feed.lot_size;
    const scaleLots = this.cumScale > 0 ? this.cumScale * 1.08 : 1;
    const plotW = w - 2 * pad;
    const xOf = (lots: number): number => pad + Math.min(1, lots / scaleLots) * plotW;

    // Grid at round totals.
    const step = niceStep(scaleLots * lot, 3);
    ctx.fillStyle = theme.grid;
    for (let v = step; v < scaleLots * lot; v += step) ctx.fillRect(Math.round(xOf(v / lot)), 0, theme.hairline, plotH);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, plotH);
    ctx.clip();
    for (const [cums, fill, stroke] of [
      [this.askCum, theme.sideAskWash, theme.sideAsk],
      [this.bidCum, theme.sideBidWash, theme.sideBid],
    ] as const) {
      ctx.beginPath();
      let started = false;
      let lastY = 0;
      for (let row = 0; row < this.rows; row++) {
        const c = cums[row];
        if (c <= 0) continue;
        const k = this.kTop - row;
        const top = this.priceToY((k + 1) * g);
        const bottom = top + theme.rowHeight;
        const x = xOf(c);
        if (!started) {
          ctx.moveTo(pad, top);
          started = true;
        }
        ctx.lineTo(x, top);
        ctx.lineTo(x, bottom);
        lastY = bottom;
      }
      if (!started) continue;
      ctx.lineTo(pad, lastY);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = theme.lineWidth;
      ctx.stroke();
    }
    ctx.restore();

    // The totals of each side in view, at the end where that side is.
    ctx.font = canvasFont(theme, theme.textSm);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    let askTotal = 0;
    let bidTotal = 0;
    for (let row = 0; row < this.rows; row++) {
      askTotal = Math.max(askTotal, this.askCum[row]);
      bidTotal = Math.max(bidTotal, this.bidCum[row]);
    }
    const line = theme.rowHeight;
    const labelBox = (y: number, colour: string, title: string, note: string): void => {
      const sw = theme.swatchDot + theme.hairline;
      const tw = ctx.measureText(title).width;
      const nw = ctx.measureText(note).width;
      const showTitle = pad + sw + theme.space2 + tw <= w - theme.space2;
      const showNote = pad + nw <= w - theme.space2;
      // The label sits on a backing of the panel's surface, so the outline of the curve never runs through it.
      const backW = Math.max(sw + (showTitle ? theme.space2 + tw : 0), showNote ? nw : 0);
      ctx.fillStyle = theme.surface0;
      ctx.fillRect(pad - theme.space1, y - line / 2, backW + 2 * theme.space1, showNote ? 2 * line : line);
      ctx.fillStyle = colour;
      ctx.fillRect(pad, y - sw / 2, sw, sw);
      ctx.fillStyle = theme.ink1;
      if (showTitle) {
        ctx.fillText(title, pad + sw + theme.space2, y);
        painted.push({ text: title, x: pad + sw + theme.space2, y: y - line / 2, width: tw, height: line });
      }
      ctx.fillStyle = theme.ink2;
      if (showNote) {
        ctx.fillText(note, pad, y + line);
        painted.push({ text: note, x: pad, y: y + line / 2, width: nw, height: line });
      }
    };
    const unit = this.t("unit.base");
    labelBox(theme.space4 + line / 2, theme.sideAsk, `${this.t("panel.bookFocus.ask")} ${fmt.fixed(askTotal * lot, 1)} ${unit}`, this.t("panel.bookFocus.askNote"));
    labelBox(plotH - theme.space4 - line * 1.5, theme.sideBid, `${this.t("panel.bookFocus.bid")} ${fmt.fixed(bidTotal * lot, 1)} ${unit}`, this.t("panel.bookFocus.bidNote"));

    // Axis row: 0 … the top of the scale, in base units.
    ctx.fillStyle = theme.axis;
    ctx.fillRect(0, plotH, w, theme.hairline);
    ctx.fillRect(0, 0, theme.hairline, this.height);
    ctx.font = canvasFont(theme, theme.textXs);
    const ay = plotH + theme.axisHeight / 2 + theme.hairline;
    const ticks: [number, string][] = [[0, fmt.integer(0)]];
    for (let v = step; v < scaleLots * lot; v += step) ticks.push([v, fmt.compact(v, 3)]);
    let lastRight = -Infinity;
    ticks.forEach(([v, text], i) => {
      const label = i === ticks.length - 1 ? `${text} ${unit}` : text;
      const tw = ctx.measureText(label).width;
      const x = Math.max(pad, Math.min(w - pad - tw, xOf(v / lot) - tw / 2));
      if (x < lastRight + theme.space3) return;
      ctx.fillStyle = theme.ink2;
      ctx.fillText(label, x, ay);
      painted.push({ text: label, x, y: plotH, width: tw, height: theme.axisHeight });
      lastRight = x + tw;
    });
    setCanvasLabels(this.cumCanvas, "book-focus.cum", painted);
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (this.center !== this.center) return;
    const rows = Math.max(1, Math.round(Math.abs(event.deltaY) / 40));
    this.center += (event.deltaY < 0 ? rows : -rows) * this.group;
    if (this.centered) {
      this.centered = false;
      this.callbacks.onCenterChange(false);
    }
    this.dirty = true;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const rect = (event.target as HTMLElement).getBoundingClientRect();
    const y = event.clientY - rect.top;
    this.pointerY = y >= 0 && y < this.plotHeight ? y : null;
    this.dirty = true;
  };

  private readonly onPointerLeave = (): void => {
    this.pointerY = null;
    this.dirty = true;
  };
}
