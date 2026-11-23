// The tape: every trade, newest first, on a 2D canvas that only ever draws the rows in view.

import type { FeedStore } from "../../core/store";
import type { Formatters } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { createCanvas, forceRaster, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";

/** Right edge of the time and of the price columns, as a share of the width; the quantity takes the rest. */
const COLUMNS = [0.31, 0.62];
/** A size bar is full at this many lots (one base unit); it grows with the square root of the size. */
const FULL_BAR_LOTS = 100_000;

export interface TapeLabels {
  time: string;
  price: string;
  qty: string;
}

export interface TapeCallbacks {
  /** The view left the newest trades, or came back to them. */
  onLiveChange(live: boolean): void;
}

export class TapeRenderer implements PanelRenderer {
  readonly id = "tape";

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly callbacks: TapeCallbacks;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private fmt: Formatters;
  private labels: TapeLabels;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private minLots = 0;
  /** Sequence number of the trade on the first row while scrolled back; -1 while following the newest. */
  private anchor = -1;
  private seenVersion = -1;
  private dirty = true;
  private readonly rowSeq: number[] = [];

  constructor(container: HTMLElement, store: FeedStore, fmt: Formatters, labels: TapeLabels, callbacks: TapeCallbacks) {
    this.store = store;
    this.fmt = fmt;
    this.labels = labels;
    this.callbacks = callbacks;
    this.theme = readTheme();
    this.canvas = createCanvas(container, "ml-tape__canvas");
    const ctx = this.canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
  }

  setI18n(fmt: Formatters, labels: TapeLabels): void {
    this.fmt = fmt;
    this.labels = labels;
    this.dirty = true;
  }

  /** Hides the trades smaller than `lots`. */
  setMinLots(lots: number): void {
    this.minLots = lots;
    this.dirty = true;
  }

  /** Goes back to the newest trades. */
  goLive(): void {
    this.anchor = -1;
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
    this.canvas.remove();
  }

  frame(): boolean {
    if (this.width < 2 || this.height < 2) return false;
    if (this.store.version === this.seenVersion && !this.dirty) return false;
    this.seenVersion = this.store.version;
    this.dirty = false;
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  private get visibleRows(): number {
    return Math.max(1, Math.floor((this.height - this.theme.tableHeaderHeight) / this.theme.rowHeight));
  }

  /** Fills `rowSeq` with the sequence numbers of the trades to draw, newest first. */
  private selectRows(): void {
    const trades = this.store.trades;
    const rows = this.visibleRows;
    const out = this.rowSeq;
    out.length = 0;
    const first = trades.first;
    let seq = this.anchor < 0 ? trades.count - 1 : Math.min(this.anchor, trades.count - 1);
    if (this.minLots <= 0) {
      for (; seq >= first && out.length < rows; seq--) out.push(seq);
      return;
    }
    const { q, mask } = trades;
    for (; seq >= first && out.length < rows; seq--) {
      if (q[seq & mask] >= this.minLots) out.push(seq);
    }
  }

  private draw(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const trades = store.trades;
    const { width, height, dpr } = this;
    const ROW_HEIGHT = theme.rowHeight;
    const HEADER_HEIGHT = theme.tableHeaderHeight;
    const barHeight = ROW_HEIGHT - theme.hairline;
    const pad = theme.space4;
    const half = theme.markerSize / 2;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, width, height);

    // Columns: time, side marker and price, quantity (right-aligned).
    const timeRight = Math.round(width * COLUMNS[0]);
    const priceRight = Math.round(width * COLUMNS[1]);
    const qtyRight = width - pad;
    const barRight = width - theme.space2;
    const barWidth = barRight - priceRight - pad;

    ctx.fillStyle = theme.surface2;
    ctx.fillRect(0, 0, width, HEADER_HEIGHT);
    ctx.fillStyle = theme.border;
    ctx.fillRect(0, HEADER_HEIGHT - theme.hairline, width, theme.hairline);
    ctx.font = canvasFont(theme, theme.textSm, theme.weightMedium);
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    ctx.fillStyle = theme.ink3;
    ctx.fillText(this.labels.time, timeRight, HEADER_HEIGHT / 2);
    ctx.fillText(this.labels.price, priceRight, HEADER_HEIGHT / 2);
    ctx.fillText(this.labels.qty, qtyRight, HEADER_HEIGHT / 2);

    this.selectRows();
    const rows = this.rowSeq;
    const tick = store.feed.tick_size;
    const lot = store.feed.lot_size;
    const base = store.feed.price_base;
    const decimals = Math.max(0, Math.round(-Math.log10(tick)));
    const { ts, p, q, a, mask } = trades;

    for (let row = 0; row < rows.length; row++) {
      const at = rows[row] & mask;
      const y = HEADER_HEIGHT + row * ROW_HEIGHT;
      const buy = a[at] > 0;
      ctx.fillStyle = buy ? theme.sideBidBar : theme.sideAskBar;
      const w = Math.max(1, Math.min(1, Math.sqrt(q[at] / FULL_BAR_LOTS)) * barWidth);
      ctx.fillRect(barRight - w, y, w, barHeight);
      // Aggressor marker: a triangle pointing up for a buy and down for a sell.
      const mx = timeRight + pad + half;
      const my = y + barHeight / 2;
      ctx.fillStyle = buy ? theme.sideBid : theme.sideAsk;
      ctx.beginPath();
      if (buy) {
        ctx.moveTo(mx - half, my + half);
        ctx.lineTo(mx + half, my + half);
        ctx.lineTo(mx, my - half);
      } else {
        ctx.moveTo(mx - half, my - half);
        ctx.lineTo(mx + half, my - half);
        ctx.lineTo(mx, my + half);
      }
      ctx.fill();
    }

    ctx.font = canvasFont(theme);
    ctx.textAlign = "right";
    for (let row = 0; row < rows.length; row++) {
      const at = rows[row] & mask;
      const y = HEADER_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
      ctx.fillStyle = theme.ink3;
      ctx.fillText(fmt.clock(ts[at], 2), timeRight, y);
      ctx.fillStyle = theme.ink1;
      ctx.fillText(fmt.fixed((base + p[at]) * tick, decimals), priceRight, y);
      ctx.fillStyle = q[at] >= FULL_BAR_LOTS / 10 ? theme.ink1 : theme.ink2;
      ctx.fillText(fmt.fixed(q[at] * lot, 4), qtyRight, y);
    }
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const trades = this.store.trades;
    const step = Math.max(1, Math.round(Math.abs(event.deltaY) / 30));
    const top = this.anchor < 0 ? trades.count - 1 : this.anchor;
    // Wheel down goes back in time; wheel up returns towards the newest trade.
    const next = event.deltaY > 0 ? Math.max(trades.first, top - step) : top + step;
    const live = next >= trades.count - 1;
    const wasLive = this.anchor < 0;
    this.anchor = live ? -1 : next;
    if (live !== wasLive) this.callbacks.onLiveChange(live);
    this.dirty = true;
  };
}
