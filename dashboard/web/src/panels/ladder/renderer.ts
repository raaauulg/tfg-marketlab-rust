// The price ladder: the levels of the book around the touch, one row per price bucket, on a 2D canvas.
//
// Design («Libro»): a header row (acum. · bid · precio · ask · acum.), the asks above with the best ask at the
// bottom of their block, a band with the mid and the spread, the bids below with the best bid at the top of
// theirs. Rows are price buckets of the chosen grouping; bids are grouped downwards and asks upwards, so a
// grouped price never looks better than the orders behind it. The wheel moves the band to look deeper into one
// side; «Centrado» puts it back in the middle.

import { OWNER_SLOT_SEEDED, OWNER_SLOTS } from "../../core/agents";
import { FAMILIES } from "../../core/agents/families";
import type { Book, FeedStore } from "../../core/store";
import type { Formatters } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { instantKey, instantView } from "../shared/instant";
import { lotDecimals, quantityText } from "../shared/quantity";
import { createCanvas, forceRaster, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";

/** How fast the bar scale follows the visible maximum (share of the gap closed per frame). */
const SCALE_EASING = 0.2;
/** Smallest bar, as a share of its column, so that a level that exists is always seen. */
const MIN_BAR = 0.02;

/** How the quantity bars are coloured: by side of the book, or by the family that owns the liquidity. */
export type LadderColouring = "side" | "owner";

export interface LadderLabels {
  cumBid: string;
  bid: string;
  price: string;
  ask: string;
  cumAsk: string;
  /** Words of the band: «mid», «spread», the quote unit and «{n} tick(s)» for n. */
  mid: string;
  spread: string;
  quote: string;
  ticks(n: number): string;
}

export interface LadderCallbacks {
  /** The user moved the band away from the middle, or asked to centre again. */
  onCenterChange(centered: boolean): void;
}

interface Side {
  qty: Float64Array;
  cum: Float64Array;
  flash: Float32Array;
  owners: Float64Array;
}

function side(rows: number): Side {
  return { qty: new Float64Array(rows), cum: new Float64Array(rows), flash: new Float32Array(rows), owners: new Float64Array(rows * OWNER_SLOTS) };
}

export class LadderRenderer implements PanelRenderer {
  readonly id = "ladder";

  private readonly store: FeedStore;
  private theme: Theme;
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
  /** Rows the band is moved down from the middle (more asks in view); 0 is centred. */
  private shift = 0;

  private rows = 0;
  private askRows = 0;
  private bestBidBucket = 0;
  private bestAskBucket = 0;
  private hasBids = false;
  private hasAsks = false;
  private bids = side(0);
  private asks = side(0);
  private barScale = 0;
  private colouring: LadderColouring = "side";
  private readonly ownerScratch = new Float64Array(OWNER_SLOTS);
  private seenOwners = -1;

  private seenVersion = -1;
  private dirty = true;
  private flashing = false;
  /** The book drawn: the live one, or the one at the fixed instant; null when that instant is not retained. */
  private book: Book | null = null;
  /** True while a fixed instant is shown: no flashes and no owners, which are those of now. */
  private atInstant = false;
  private seenInstant = -1;
  /** Hovered row: asks are 0 … askRows − 1, bids askRows … rows − 1; −1 for none. */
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
    this.group = ticks;
    this.dirty = true;
  }

  /** Colours the bars by side, or by the family that owns the liquidity (needs the `own` block of the feed). */
  setColouring(colouring: LadderColouring): void {
    this.colouring = colouring;
    this.dirty = true;
  }

  setCentered(centered: boolean): void {
    if (centered) this.shift = 0;
    this.dirty = true;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.canvas, width, height, dpr);
    const room = height - this.theme.tableHeaderHeight - this.theme.ladderBandHeight;
    const rows = Math.max(0, Math.floor(room / this.theme.rowHeight));
    if (rows !== this.rows) {
      this.rows = rows;
      this.bids = side(rows);
      this.asks = side(rows);
    }
    this.dirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.dirty = true;
  }

  dispose(): void {
    this.canvas.remove();
  }

  frame(now: number): boolean {
    const store = this.store;
    if (this.width < 2 || this.height < 2) return false;
    const owners = store.agents?.owners.version ?? -1;
    const view = instantView(store);
    const key = instantKey(view);
    if (key !== this.seenInstant) {
      this.seenInstant = key;
      this.dirty = true;
    }
    // At a fixed instant what is drawn does not move with the session.
    const moved = view.kind === "live" && (store.version !== this.seenVersion || owners !== this.seenOwners || this.flashing);
    if (!moved && !this.dirty) return false;
    this.book = view.kind === "live" ? store.book : view.kind === "at" ? view.book : null;
    this.atInstant = view.kind !== "live";
    this.seenVersion = store.version;
    this.seenOwners = owners;
    this.dirty = false;
    this.collect(now);
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  /** Aggregates the book into the visible rows of each side and marks the rows that changed recently. */
  private collect(now: number): void {
    const { rows, group } = this;
    const b = this.bids;
    const a = this.asks;
    for (const s of [a, b]) {
      s.qty.fill(0);
      s.cum.fill(0);
      s.flash.fill(0);
      s.owners.fill(0);
    }
    const book = this.book;
    if (!book) {
      this.hasBids = this.hasAsks = false;
      this.flashing = false;
      return;
    }
    const { bids, asks, changes } = book;
    this.askRows = Math.max(0, Math.min(rows, Math.floor(rows / 2) + this.shift));
    const askRows = this.askRows;
    const bidRows = rows - askRows;
    this.hasBids = bids.bestIndex >= 0;
    this.hasAsks = asks.bestIndex >= 0;
    const bestBid = this.hasBids ? Math.floor(bids.prices[bids.bestIndex] / group) : NaN;
    const bestAsk = this.hasAsks ? Math.ceil(asks.prices[asks.bestIndex] / group) : NaN;
    this.bestBidBucket = this.hasBids ? bestBid : bestAsk - 1;
    this.bestAskBucket = this.hasAsks ? bestAsk : bestBid + 1;
    const owners = this.colouring === "owner" && !this.atInstant ? (this.store.agents?.owners ?? null) : null;
    const scratch = this.ownerScratch;
    let maxQty = 0;

    // Bids from the best downwards: row r holds bucket bestBidBucket − r.
    let cum = 0;
    for (let i = bids.length - 1; i >= 0 && this.hasBids; i--) {
      const row = this.bestBidBucket - Math.floor(bids.prices[i] / group);
      if (row >= bidRows) break;
      cum += bids.qtys[i];
      b.qty[row] += bids.qtys[i];
      b.cum[row] = cum;
      if (owners?.familiesAt(1, bids.prices[i], scratch)) {
        for (let slot = 0; slot < OWNER_SLOTS; slot++) b.owners[row * OWNER_SLOTS + slot] += scratch[slot];
      }
      if (b.qty[row] > maxQty) maxQty = b.qty[row];
    }
    // Asks from the best upwards: depth d holds bucket bestAskBucket + d, drawn at row askRows − 1 − d.
    cum = 0;
    for (let i = 0; i < asks.length && this.hasAsks; i++) {
      const depth = Math.ceil(asks.prices[i] / group) - this.bestAskBucket;
      if (depth >= askRows) break;
      cum += asks.qtys[i];
      a.qty[depth] += asks.qtys[i];
      a.cum[depth] = cum;
      if (owners?.familiesAt(-1, asks.prices[i], scratch)) {
        for (let slot = 0; slot < OWNER_SLOTS; slot++) a.owners[depth * OWNER_SLOTS + slot] += scratch[slot];
      }
      if (a.qty[depth] > maxQty) maxQty = a.qty[depth];
    }
    // At a fixed instant nothing moves, so the scale is set at once rather than eased.
    this.barScale = this.barScale === 0 || this.atInstant ? maxQty : this.barScale + (maxQty - this.barScale) * SCALE_EASING;

    // Recent changes, newest first, until they are older than the flash. With reduced motion the flash lasts
    // nothing and no row is marked.
    let flashing = false;
    const flashMs = this.atInstant ? 0 : this.theme.flashMs;
    const oldest = flashMs > 0 ? Math.max(0, changes.count - changes.capacity) : changes.count;
    for (let n = changes.count - 1; n >= oldest; n--) {
      const i = n % changes.capacity;
      const age = now - changes.at[i];
      if (age >= flashMs) break;
      const isBid = changes.side[i] > 0;
      const depth = isBid ? this.bestBidBucket - Math.floor(changes.price[i] / group) : Math.ceil(changes.price[i] / group) - this.bestAskBucket;
      if (depth < 0 || depth >= (isBid ? bidRows : askRows)) continue;
      const strength = 1 - Math.max(0, age) / flashMs;
      const target = isBid ? b.flash : a.flash;
      if (strength > target[depth]) target[depth] = strength;
      flashing = true;
    }
    this.flashing = flashing;
  }

  private draw(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const labels = this.labels;
    const { width, height, dpr, rows, askRows, group } = this;
    const ROW = theme.rowHeight;
    const HEAD = theme.tableHeaderHeight;
    const BAND = theme.ladderBandHeight;
    const barHeight = ROW - theme.hairline;
    const pad = theme.space3;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, width, height);

    // Columns: cumulative bid | bid | price | ask | cumulative ask.
    const cumW = theme.ladderCumWidth;
    const priceW = theme.ladderPriceWidth;
    const sideW = Math.max(0, (width - 2 * cumW - priceW) / 2);
    const xBid = cumW;
    const xPrice = Math.round(cumW + sideW);
    const xAsk = xPrice + priceW;

    const painted: CanvasLabel[] = [];
    // One entry per visible row, with its texts as painted: «bid|ask<TAB>price<TAB>quantity<TAB>cumulative» (an
    // empty field when that text is not painted). Boxes of zero width: they describe the rows for the end-to-end
    // checks and take no part in the overlap audit.
    const rowEntries: CanvasLabel[] = [];
    const text = (value: string, x: number, y: number, align: CanvasTextAlign, colour: string, room: number, h = ROW): number => {
      const w = ctx.measureText(value).width;
      if (w > room) return 0;
      ctx.textAlign = align;
      ctx.fillStyle = colour;
      ctx.fillText(value, x, y);
      const left = align === "right" ? x - w : align === "left" ? x : x - w / 2;
      painted.push({ text: value, x: left, y: y - h / 2, width: w, height: h });
      return w;
    };

    // Header: a heading that does not fit its column is left out.
    ctx.font = canvasFont(theme, theme.textXs);
    ctx.textBaseline = "middle";
    ctx.fillStyle = theme.grid;
    ctx.fillRect(0, HEAD - theme.hairline, width, theme.hairline);
    const hy = HEAD / 2;
    text(labels.cumBid, pad, hy, "left", theme.ink3, cumW - pad, HEAD);
    text(labels.bid, xPrice - pad, hy, "right", theme.ink3, sideW - 2 * pad, HEAD);
    text(labels.price, xPrice + priceW / 2, hy, "center", theme.ink3, priceW - 2 * pad, HEAD);
    text(labels.ask, xAsk + pad, hy, "left", theme.ink3, sideW - 2 * pad, HEAD);
    text(labels.cumAsk, width - pad, hy, "right", theme.ink3, cumW - pad, HEAD);

    // Rows sit against the band; the slack of the height goes above the asks.
    const slack = height - HEAD - BAND - rows * ROW;
    const yAsks = HEAD + Math.max(0, slack);
    const yBand = yAsks + askRows * ROW;
    const yBids = yBand + BAND;

    const tick = store.feed.tick_size;
    const lot = store.feed.lot_size;
    // A level of dust keeps its digits («0,00006», as the tape) instead of a «0,000» that reads as an empty level;
    // a quantity wider than its column is left out, as any other.
    const qtyDecimals = lotDecimals(lot);
    const base = store.feed.price_base;
    const priceDecimals = Math.max(0, Math.round(-Math.log10(tick * group)));
    const barScale = this.barScale > 0 ? this.barScale : 1;
    ctx.font = canvasFont(theme, theme.textSm);

    const drawRow = (isBid: boolean, depth: number, y: number, rowIndex: number): void => {
      const s = isBid ? this.bids : this.asks;
      const bucket = isBid ? this.bestBidBucket - depth : this.bestAskBucket + depth;
      const qty = s.qty[depth];
      if (rowIndex === this.hoverRow) {
        ctx.fillStyle = theme.hover;
        ctx.fillRect(0, y, width, barHeight);
      }
      if (qty > 0) {
        const w = Math.max(MIN_BAR, Math.min(1, qty / barScale)) * sideW;
        if (!this.drawOwners(s.owners, depth, isBid ? xPrice : xAsk, isBid ? -w : w, y, barHeight)) {
          ctx.fillStyle = isBid ? theme.sideBidBar : theme.sideAskBar;
          ctx.fillRect(isBid ? xPrice - w : xAsk, y, w, barHeight);
        }
      }
      if (s.flash[depth] > 0) {
        ctx.globalAlpha = s.flash[depth];
        ctx.fillStyle = theme.flash;
        ctx.fillRect(isBid ? xBid : xAsk, y, sideW, barHeight);
        ctx.globalAlpha = 1;
      }
      const cy = y + ROW / 2;
      // Price: the leading digits muted, the last two in primary ink.
      const price = fmt.fixed((base + bucket * group) * tick, priceDecimals);
      const head = price.slice(0, -2);
      const tail = price.slice(-2);
      const wHead = ctx.measureText(head).width;
      const wTail = ctx.measureText(tail).width;
      const px = xPrice + (priceW - wHead - wTail) / 2;
      const fields = [isBid ? "bid" : "ask", "", "", ""];
      if (wHead + wTail <= priceW) {
        fields[1] = price;
        ctx.textAlign = "left";
        ctx.fillStyle = theme.ink3;
        ctx.fillText(head, px, cy);
        ctx.fillStyle = qty > 0 ? theme.ink1 : theme.ink2;
        ctx.fillText(tail, px + wHead, cy);
        painted.push({ text: price, x: px, y, width: wHead + wTail, height: ROW });
      }
      if (qty > 0) {
        const q = quantityText(fmt, qty * lot, qtyDecimals);
        const c = quantityText(fmt, s.cum[depth] * lot, qtyDecimals);
        if (isBid) {
          if (text(q, xPrice - pad, cy, "right", theme.ink1, sideW - 2 * pad) > 0) fields[2] = q;
          if (text(c, pad, cy, "left", theme.ink2, cumW - pad) > 0) fields[3] = c;
        } else {
          if (text(q, xAsk + pad, cy, "left", theme.ink1, sideW - 2 * pad) > 0) fields[2] = q;
          if (text(c, width - pad, cy, "right", theme.ink2, cumW - pad) > 0) fields[3] = c;
        }
      }
      rowEntries.push({ text: fields.join("\t"), x: 0, y, width: 0, height: ROW });
    };
    if (this.hasAsks || this.hasBids) {
      for (let r = 0; r < askRows; r++) drawRow(false, askRows - 1 - r, yAsks + r * ROW, r);
      for (let r = 0; r < rows - askRows; r++) drawRow(true, r, yBids + r * ROW, askRows + r);
    }

    // The band of the touch: «mid 84 887,195 · spread 0,01 USDT = 1 tick».
    ctx.fillStyle = theme.surface0;
    ctx.fillRect(0, yBand, width, BAND);
    const by = yBand + BAND / 2;
    if (this.hasBids && this.hasAsks && this.book) {
      const { bids, asks } = this.book;
      const bestBid = bids.prices[bids.bestIndex];
      const bestAsk = asks.prices[asks.bestIndex];
      const parts: [string, string][] = [
        [`${labels.mid} `, theme.ink2],
        [fmt.fixed((base + (bestBid + bestAsk) / 2) * tick, Math.max(0, Math.round(-Math.log10(tick))) + 1), theme.ink1],
        ["  ·  ", theme.ink3],
        [`${labels.spread} `, theme.ink2],
        [`${fmt.fixed((bestAsk - bestBid) * tick, Math.max(0, Math.round(-Math.log10(tick))))} ${labels.quote}`, theme.ink1],
        [` = ${labels.ticks(bestAsk - bestBid)}`, theme.ink2],
      ];
      // Without room for everything, the band keeps the mid and the spread in ticks.
      let shown = parts;
      const measure = (list: [string, string][]): number => list.reduce((sum, [part]) => sum + ctx.measureText(part).width, 0);
      if (measure(shown) > width - 2 * pad) shown = [parts[0], parts[1], parts[2], [`${labels.spread} `, theme.ink2], [labels.ticks(bestAsk - bestBid), theme.ink1]];
      if (measure(shown) > width - 2 * pad) shown = [parts[0], parts[1]];
      const total = measure(shown);
      if (total <= width - 2 * pad) {
        let x = (width - total) / 2;
        ctx.textAlign = "left";
        for (const [part, colour] of shown) {
          ctx.fillStyle = colour;
          ctx.fillText(part, x, by);
          x += ctx.measureText(part).width;
        }
        painted.push({ text: shown.map(([part]) => part).join(""), x: (width - total) / 2, y: yBand, width: total, height: BAND });
      }
    } else {
      text(`${labels.mid} –`, width / 2, by, "center", theme.ink2, width - 2 * pad, BAND);
    }
    setCanvasLabels(this.canvas, "ladder", painted);
    setCanvasLabels(this.canvas, "ladder.rows", rowEntries);
  }

  /**
   * Splits a quantity bar into one segment per owning family, in the fixed order of the families from the
   * price outwards, with a gap of surface between segments. `width` is negative for a bar that grows to the
   * left. Returns false when the row has no reported owners (the bar keeps the colour of its side).
   */
  private drawOwners(owners: Float64Array, row: number, from: number, width: number, y: number, height: number): boolean {
    if (this.colouring !== "owner") return false;
    let total = 0;
    for (let slot = 0; slot < OWNER_SLOTS; slot++) total += owners[row * OWNER_SLOTS + slot];
    if (total <= 0) return false;
    const ctx = this.ctx;
    const theme = this.theme;
    const gap = theme.space1;
    const direction = Math.sign(width);
    const length = Math.abs(width);
    let at = 0;
    for (let slot = 0; slot < OWNER_SLOTS; slot++) {
      const share = owners[row * OWNER_SLOTS + slot] / total;
      if (share <= 0) continue;
      const segment = share * length;
      const drawn = at > 0 ? Math.max(0, segment - gap) : segment;
      if (drawn >= 0.5) {
        ctx.fillStyle = slot < FAMILIES.length ? theme.familyBars[slot] : slot === OWNER_SLOT_SEEDED ? theme.ownerSeededBar : theme.ownerOtherBar;
        const start = at > 0 ? at + gap : at;
        ctx.fillRect(direction > 0 ? from + start : from - start - drawn, y, drawn, height);
      }
      at += segment;
    }
    return true;
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const step = Math.max(1, Math.round(Math.abs(event.deltaY) / 40));
    // Wheel up looks deeper into the asks (the band moves down), wheel down into the bids.
    const half = Math.floor(this.rows / 2);
    this.shift = Math.max(-half, Math.min(this.rows - half, this.shift + (event.deltaY < 0 ? step : -step)));
    this.callbacks.onCenterChange(this.shift === 0);
    this.dirty = true;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const rect = this.canvas.getBoundingClientRect();
    const y = event.clientY - rect.top;
    const theme = this.theme;
    const slack = Math.max(0, this.height - theme.tableHeaderHeight - theme.ladderBandHeight - this.rows * theme.rowHeight);
    const yAsks = theme.tableHeaderHeight + slack;
    const yBand = yAsks + this.askRows * theme.rowHeight;
    let hover = -1;
    if (y >= yAsks && y < yBand) hover = Math.floor((y - yAsks) / theme.rowHeight);
    else if (y >= yBand + theme.ladderBandHeight) {
      const r = Math.floor((y - yBand - theme.ladderBandHeight) / theme.rowHeight);
      if (r < this.rows - this.askRows) hover = this.askRows + r;
    }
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
