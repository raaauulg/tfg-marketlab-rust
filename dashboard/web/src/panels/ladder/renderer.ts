// The price ladder: every level of the book, one row per price, on a 2D canvas.
//
// Rows are price buckets of the chosen grouping, highest price on top. Bids are grouped downwards and asks
// upwards, as usual, so a grouped price never looks better than the orders behind it.

import type { FeedStore } from "../../core/store";
import type { Formatters } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { createCanvas, forceRaster, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";

/** Share of the width taken by each column: cumulative bid, bid, price, ask, cumulative ask. */
const COLUMNS = [0.2, 0.19, 0.22, 0.19, 0.2];
/** Share of the rows, from the top, between which the touch may wander before the view recentres. */
const CENTRE_BAND = [0.3, 0.7];
/** How fast the bar scales follow the visible maximum (share of the gap closed per frame). */
const SCALE_EASING = 0.2;

export interface LadderLabels {
  cumBid: string;
  bid: string;
  price: string;
  ask: string;
  cumAsk: string;
}

export interface LadderCallbacks {
  /** The user scrolled away from the touch, or asked to centre again. */
  onCenterChange(centered: boolean): void;
}

export class LadderRenderer implements PanelRenderer {
  readonly id = "ladder";

  private readonly store: FeedStore;
  private readonly theme: Theme;
  private readonly callbacks: LadderCallbacks;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private fmt: Formatters;
  private labels: LadderLabels;

  private width = 0;
  private height = 0;
  private dpr = 1;
  /** Ticks per row. */
  private group = 1;
  private centered = true;
  /** Bucket index (price / group) of the first row. */
  private topBucket = 0;
  private placed = false;

  private rows = 0;
  private bidQty = new Float64Array(0);
  private askQty = new Float64Array(0);
  private bidCum = new Float64Array(0);
  private askCum = new Float64Array(0);
  private bidFlash = new Float32Array(0);
  private askFlash = new Float32Array(0);
  private barScale = 0;
  private cumScale = 0;

  private seenVersion = -1;
  private dirty = true;
  private flashing = false;
  private hoverRow = -1;

  constructor(container: HTMLElement, store: FeedStore, fmt: Formatters, labels: LadderLabels, callbacks: LadderCallbacks) {
    this.store = store;
    this.fmt = fmt;
    this.labels = labels;
    this.callbacks = callbacks;
    this.theme = readTheme();
    this.canvas = createCanvas(container, "ml-ladder__canvas");
    const ctx = this.canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
  }

  setI18n(fmt: Formatters, labels: LadderLabels): void {
    this.fmt = fmt;
    this.labels = labels;
    this.dirty = true;
  }

  /** Ticks per row (1, 10, 100 or 1 000 for 0.01, 0.1, 1 and 10 quote units). */
  setGroup(ticks: number): void {
    if (ticks === this.group) return;
    // Keep the same price at the top of the view.
    this.topBucket = Math.floor((this.topBucket * this.group) / ticks);
    this.group = ticks;
    this.placed = false;
    this.dirty = true;
  }

  setCentered(centered: boolean): void {
    this.centered = centered;
    if (centered) this.placed = false;
    this.dirty = true;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.canvas, width, height, dpr);
    const rows = Math.max(1, Math.floor((height - this.theme.tableHeaderHeight) / this.theme.rowHeight));
    if (rows !== this.rows) {
      this.rows = rows;
      this.bidQty = new Float64Array(rows);
      this.askQty = new Float64Array(rows);
      this.bidCum = new Float64Array(rows);
      this.askCum = new Float64Array(rows);
      this.bidFlash = new Float32Array(rows);
      this.askFlash = new Float32Array(rows);
      this.placed = false;
    }
    this.dirty = true;
  }

  dispose(): void {
    this.canvas.remove();
  }

  frame(now: number): boolean {
    const store = this.store;
    if (this.rows === 0 || this.width < 2) return false;
    if (store.version === this.seenVersion && !this.dirty && !this.flashing) return false;
    this.seenVersion = store.version;
    this.dirty = false;
    this.layoutRows();
    this.collect(now);
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  /** Keeps the touch in view while centring is on: the view jumps only when the touch leaves the middle band. */
  private layoutRows(): void {
    const { bids, asks } = this.store.book;
    const bi = bids.bestIndex;
    const ai = asks.bestIndex;
    if (bi < 0 && ai < 0) return;
    const bestBid = bi >= 0 ? bids.prices[bi] : asks.prices[ai];
    const bestAsk = ai >= 0 ? asks.prices[ai] : bids.prices[bi];
    const touchBucket = Math.floor((bestBid + bestAsk) / 2 / this.group);
    if (!this.centered && this.placed) return;
    const row = this.topBucket - touchBucket;
    const lo = Math.floor(this.rows * CENTRE_BAND[0]);
    const hi = Math.ceil(this.rows * CENTRE_BAND[1]);
    if (!this.placed || row < lo || row > hi) {
      this.topBucket = touchBucket + Math.floor(this.rows / 2);
      this.placed = true;
    }
  }

  /** Aggregates the book into the visible rows and marks the rows that changed recently. */
  private collect(now: number): void {
    const { rows, group, topBucket } = this;
    const { bids, asks, changes } = this.store.book;
    const { bidQty, askQty, bidCum, askCum, bidFlash, askFlash } = this;
    bidQty.fill(0);
    askQty.fill(0);
    bidCum.fill(0);
    askCum.fill(0);
    bidFlash.fill(0);
    askFlash.fill(0);

    // Bids from the best downwards; a bucket holds the prices in [bucket, bucket + 1) * group.
    let cum = 0;
    let maxQty = 0;
    let maxCum = 0;
    for (let i = bids.length - 1; i >= 0; i--) {
      const row = topBucket - Math.floor(bids.prices[i] / group);
      if (row >= rows) break;
      cum += bids.qtys[i];
      if (row >= 0) {
        bidQty[row] += bids.qtys[i];
        bidCum[row] = cum;
        if (bidQty[row] > maxQty) maxQty = bidQty[row];
        maxCum = Math.max(maxCum, cum);
      }
    }
    // Asks from the best upwards; a bucket holds the prices in (bucket - 1, bucket] * group.
    cum = 0;
    let askMaxCum = 0;
    for (let i = 0; i < asks.length; i++) {
      const row = topBucket - Math.ceil(asks.prices[i] / group);
      if (row < 0) break;
      cum += asks.qtys[i];
      if (row < rows) {
        askQty[row] += asks.qtys[i];
        askCum[row] = cum;
        if (askQty[row] > maxQty) maxQty = askQty[row];
        askMaxCum = Math.max(askMaxCum, cum);
      }
    }
    maxCum = Math.max(maxCum, askMaxCum);
    // Rows between levels carry the running total of the side they are on, so the cumulative bars step.
    let carry = 0;
    for (let row = 0; row < rows; row++) {
      if (bidCum[row] > 0) carry = bidCum[row];
      else if (carry > 0) bidCum[row] = -carry;
    }
    carry = 0;
    for (let row = rows - 1; row >= 0; row--) {
      if (askCum[row] > 0) carry = askCum[row];
      else if (carry > 0) askCum[row] = -carry;
    }
    // Bar scales follow the visible maximum without jumping on every frame.
    this.barScale = this.barScale === 0 ? maxQty : this.barScale + (maxQty - this.barScale) * SCALE_EASING;
    this.cumScale = this.cumScale === 0 ? maxCum : this.cumScale + (maxCum - this.cumScale) * SCALE_EASING;

    // Recent changes, newest first, until they are older than the flash. With reduced motion the flash
    // lasts nothing and no row is marked.
    let flashing = false;
    const flashMs = this.theme.flashMs;
    const oldest = flashMs > 0 ? Math.max(0, changes.count - changes.capacity) : changes.count;
    for (let n = changes.count - 1; n >= oldest; n--) {
      const i = n % changes.capacity;
      const age = now - changes.at[i];
      if (age >= flashMs) break;
      const bid = changes.side[i] > 0;
      const bucket = bid ? Math.floor(changes.price[i] / group) : Math.ceil(changes.price[i] / group);
      const row = topBucket - bucket;
      if (row < 0 || row >= rows) continue;
      const strength = 1 - Math.max(0, age) / flashMs;
      const target = bid ? bidFlash : askFlash;
      if (strength > target[row]) target[row] = strength;
      flashing = true;
    }
    this.flashing = flashing;
  }

  private draw(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const { width, height, dpr, rows, group, topBucket } = this;
    const ROW_HEIGHT = theme.rowHeight;
    const HEADER_HEIGHT = theme.tableHeaderHeight;
    const barHeight = ROW_HEIGHT - theme.hairline;
    const pad = theme.space3;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, width, height);

    const x: number[] = [0];
    for (const share of COLUMNS) x.push(x[x.length - 1] + share * width);
    const [x0, x1, x2, x3, x4, x5] = x.map(Math.round);
    const bidHalf = x2 - x0;
    const askHalf = x5 - x3;

    // Header.
    ctx.fillStyle = theme.surface2;
    ctx.fillRect(0, 0, width, HEADER_HEIGHT);
    ctx.fillStyle = theme.border;
    ctx.fillRect(0, HEADER_HEIGHT - theme.hairline, width, theme.hairline);
    ctx.font = canvasFont(theme, theme.textSm, theme.weightMedium);
    ctx.textBaseline = "middle";
    ctx.fillStyle = theme.ink3;
    const labels = this.labels;
    ctx.textAlign = "right";
    ctx.fillText(labels.cumBid, x1 - pad, HEADER_HEIGHT / 2);
    ctx.fillText(labels.bid, x2 - pad, HEADER_HEIGHT / 2);
    ctx.textAlign = "center";
    ctx.fillText(labels.price, (x2 + x3) / 2, HEADER_HEIGHT / 2);
    ctx.textAlign = "left";
    ctx.fillText(labels.ask, x3 + pad, HEADER_HEIGHT / 2);
    ctx.fillText(labels.cumAsk, x4 + pad, HEADER_HEIGHT / 2);

    // Price column background.
    ctx.fillStyle = theme.surface2;
    ctx.fillRect(x2, HEADER_HEIGHT, x3 - x2, height - HEADER_HEIGHT);

    const { bidQty, askQty, bidCum, askCum, bidFlash, askFlash } = this;
    const barScale = this.barScale > 0 ? this.barScale : 1;
    const cumScale = this.cumScale > 0 ? this.cumScale : 1;
    const tick = store.feed.tick_size;
    const lot = store.feed.lot_size;
    const base = store.feed.price_base;
    const priceDecimals = Math.max(0, Math.round(-Math.log10(tick * group)));
    const bestBid = store.book.bids.bestIndex >= 0 ? Math.floor(store.book.bids.prices[store.book.bids.bestIndex] / group) : NaN;
    const bestAsk = store.book.asks.bestIndex >= 0 ? Math.ceil(store.book.asks.prices[store.book.asks.bestIndex] / group) : NaN;

    // Bars first, then text on top.
    for (let row = 0; row < rows; row++) {
      const y = HEADER_HEIGHT + row * ROW_HEIGHT;
      const bCum = Math.abs(bidCum[row]);
      if (bCum > 0) {
        ctx.fillStyle = theme.sideBidWash;
        const w = Math.min(1, bCum / cumScale) * bidHalf;
        ctx.fillRect(x2 - w, y, w, barHeight);
      }
      if (bidQty[row] > 0) {
        ctx.fillStyle = theme.sideBidBar;
        const w = Math.max(1, Math.min(1, bidQty[row] / barScale) * (x2 - x1));
        ctx.fillRect(x2 - w, y, w, barHeight);
      }
      const aCum = Math.abs(askCum[row]);
      if (aCum > 0) {
        ctx.fillStyle = theme.sideAskWash;
        ctx.fillRect(x3, y, Math.min(1, aCum / cumScale) * askHalf, barHeight);
      }
      if (askQty[row] > 0) {
        ctx.fillStyle = theme.sideAskBar;
        ctx.fillRect(x3, y, Math.max(1, Math.min(1, askQty[row] / barScale) * (x4 - x3)), barHeight);
      }
      if (bidFlash[row] > 0) {
        ctx.globalAlpha = bidFlash[row];
        ctx.fillStyle = theme.flash;
        ctx.fillRect(x1, y, x2 - x1, barHeight);
        ctx.globalAlpha = 1;
      }
      if (askFlash[row] > 0) {
        ctx.globalAlpha = askFlash[row];
        ctx.fillStyle = theme.flash;
        ctx.fillRect(x3, y, x4 - x3, barHeight);
        ctx.globalAlpha = 1;
      }
      const bucket = topBucket - row;
      if (bucket === bestBid) {
        ctx.fillStyle = theme.sideBid;
        ctx.fillRect(x2, y, theme.space1, barHeight);
      }
      if (bucket === bestAsk) {
        ctx.fillStyle = theme.sideAsk;
        ctx.fillRect(x3 - theme.space1, y, theme.space1, barHeight);
      }
      if (row === this.hoverRow) {
        ctx.fillStyle = theme.hover;
        ctx.fillRect(0, y, width, barHeight);
      }
    }

    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    for (let row = 0; row < rows; row++) {
      const y = HEADER_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
      const bucket = topBucket - row;
      const occupied = bidQty[row] > 0 || askQty[row] > 0;
      ctx.textAlign = "center";
      ctx.fillStyle = bucket === bestBid || bucket === bestAsk ? theme.ink1 : occupied ? theme.ink2 : theme.ink3;
      ctx.fillText(fmt.fixed((base + bucket * group) * tick, priceDecimals), (x2 + x3) / 2, y);
      if (bidQty[row] > 0) {
        ctx.textAlign = "right";
        ctx.fillStyle = theme.ink1;
        ctx.fillText(fmt.fixed(bidQty[row] * lot, 4), x2 - pad, y);
        ctx.fillStyle = theme.ink3;
        ctx.fillText(fmt.fixed(bidCum[row] * lot, 3), x1 - pad, y);
      }
      if (askQty[row] > 0) {
        ctx.textAlign = "left";
        ctx.fillStyle = theme.ink1;
        ctx.fillText(fmt.fixed(askQty[row] * lot, 4), x3 + pad, y);
        ctx.fillStyle = theme.ink3;
        ctx.fillText(fmt.fixed(askCum[row] * lot, 3), x4 + pad, y);
      }
    }
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const step = Math.max(1, Math.round(Math.abs(event.deltaY) / 40));
    this.topBucket += event.deltaY < 0 ? step : -step;
    if (this.centered) {
      this.centered = false;
      this.callbacks.onCenterChange(false);
    }
    this.dirty = true;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const rect = this.canvas.getBoundingClientRect();
    const row = Math.floor((event.clientY - rect.top - this.theme.tableHeaderHeight) / this.theme.rowHeight);
    const hover = row >= 0 && row < this.rows ? row : -1;
    if (hover !== this.hoverRow) {
      this.hoverRow = hover;
      this.dirty = true;
    }
  };

  private readonly onPointerLeave = (): void => {
    if (this.hoverRow !== -1) {
      this.hoverRow = -1;
      this.dirty = true;
    }
  };
}
