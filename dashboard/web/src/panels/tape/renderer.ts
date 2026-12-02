// The tape: every trade, newest first, on a 2D canvas that only ever draws the rows in view.
//
// Design («Cinta»): columns hora · precio · BTC · aggressor arrow · tomador (the group of the taker with the
// colour of its family). The price keeps its leading digits muted and its last two in primary ink, as in the
// ladder, so that the digits that move stand out.

import { FAMILIES } from "../../core/agents/families";
import { GROUP_OWN_DESK, GROUP_SEEDED } from "../../core/protocol/types";
import type { FeedStore } from "../../core/store";
import type { Formatters } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { fixedInstant, tradesEndAt } from "../shared/instant";
import { lotDecimals, quantityText } from "../shared/quantity";
import { createCanvas, forceRaster, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";

export interface TapeLabels {
  time: string;
  price: string;
  qty: string;
  taker: string;
  /** Names of the reserved takers. */
  own: string;
  seeded: string;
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
  /** The fixed instant drawn (null: the newest trades), and one past the last trade before it (-1: not retained). */
  private instant: number | null = null;
  private end = 0;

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
    const instant = fixedInstant();
    if (instant !== this.instant) {
      // A new instant: the tape shows the trades that end at it, from the top.
      this.instant = instant;
      if (this.anchor >= 0) this.callbacks.onLiveChange(true);
      this.anchor = -1;
      this.dirty = true;
    }
    // At a fixed instant the tape does not move with the session.
    if ((instant !== null || this.store.version === this.seenVersion) && !this.dirty) return false;
    this.seenVersion = this.store.version;
    this.dirty = false;
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  private get visibleRows(): number {
    return Math.max(0, Math.floor((this.height - this.theme.tableHeaderHeight) / this.theme.rowHeight));
  }

  /** Fills `rowSeq` with the sequence numbers of the trades to draw, newest first. */
  private selectRows(): void {
    const trades = this.store.trades;
    const rows = this.visibleRows;
    const out = this.rowSeq;
    out.length = 0;
    const first = trades.first;
    this.end = this.instant === null ? trades.count : tradesEndAt(this.store, this.instant);
    if (this.end < 0) return;
    let seq = this.anchor < 0 ? this.end - 1 : Math.min(this.anchor, this.end - 1);
    if (this.minLots <= 0) {
      for (; seq >= first && out.length < rows; seq--) out.push(seq);
      return;
    }
    const { q, mask } = trades;
    for (; seq >= first && out.length < rows; seq--) {
      if (q[seq & mask] >= this.minLots) out.push(seq);
    }
  }

  /** Name and colour of the group of a taker, or null when the trade carries none. */
  private taker(g: number): { name: string; colour: string } | null {
    const agents = this.store.agents;
    if (!agents) return null;
    if (g === GROUP_OWN_DESK) return { name: this.labels.own, colour: this.theme.families[FAMILIES.indexOf("own")] };
    if (g === GROUP_SEEDED) return { name: this.labels.seeded, colour: this.theme.ownerSeededBar };
    const group = agents.groups.find((candidate) => candidate.g === g);
    if (!group) return null;
    return { name: group.name, colour: group.familyIndex >= 0 ? this.theme.families[group.familyIndex] : this.theme.ink3 };
  }

  private draw(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const trades = store.trades;
    const labels = this.labels;
    const { width, height, dpr } = this;
    const ROW = theme.rowHeight;
    const HEAD = theme.tableHeaderHeight;
    const pad = theme.space4;
    const gap = theme.space2;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, width, height);

    this.selectRows();
    const rows = this.rowSeq;
    const { ts, p, q, a, tg, mask } = trades;
    // Quantities as every panel writes them (`quantityText`: «0,00012» rather than a «0,000» that reads as an
    // empty trade). The column widens to the widest one on screen.
    const lot = store.feed.lot_size;
    const qtyDecimals = lotDecimals(lot);
    const qtyText = (value: number): string => quantityText(fmt, value, qtyDecimals);
    ctx.font = canvasFont(theme, theme.textSm);
    const qtys = new Array<string>(rows.length);
    let qtyWidth = theme.tapeQtyWidth;
    for (let row = 0; row < rows.length; row++) {
      qtys[row] = qtyText(q[rows[row] & mask] * lot);
      qtyWidth = Math.max(qtyWidth, Math.ceil(ctx.measureText(qtys[row]).width));
    }

    // Columns: hora | precio | BTC | arrow | tomador.
    const xTime = pad;
    const xPrice = xTime + theme.tapeTimeWidth + gap;
    const xQty = xPrice + theme.tapePriceWidth + gap;
    const xArrow = xQty + qtyWidth + gap;
    const xTaker = xArrow + theme.tapeArrowWidth + gap;
    const takerRoom = width - pad - xTaker;
    const hasTakers = store.agents !== null;

    const painted: CanvasLabel[] = [];
    const text = (value: string, x: number, y: number, colour: string, room: number, h = ROW): void => {
      const w = ctx.measureText(value).width;
      if (w > room) return;
      ctx.fillStyle = colour;
      ctx.fillText(value, x, y);
      painted.push({ text: value, x, y: y - h / 2, width: w, height: h });
    };

    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = canvasFont(theme, theme.textXs);
    ctx.fillStyle = theme.grid;
    ctx.fillRect(0, HEAD - theme.hairline, width, theme.hairline);
    text(labels.time, xTime, HEAD / 2, theme.ink3, theme.tapeTimeWidth, HEAD);
    text(labels.price, xPrice, HEAD / 2, theme.ink3, theme.tapePriceWidth + gap + qtyWidth / 2, HEAD);
    text(labels.qty, xQty, HEAD / 2, theme.ink3, qtyWidth, HEAD);
    if (hasTakers) text(labels.taker, xTaker, HEAD / 2, theme.ink3, takerRoom, HEAD);

    const tick = store.feed.tick_size;
    const base = store.feed.price_base;
    const decimals = Math.max(0, Math.round(-Math.log10(tick)));
    const half = theme.markerSize / 2;
    const dot = theme.swatchDot;

    ctx.font = canvasFont(theme, theme.textSm);
    for (let row = 0; row < rows.length; row++) {
      const at = rows[row] & mask;
      const y = HEAD + row * ROW;
      const cy = y + ROW / 2;
      // The hour is left out while it is zero, as in the design («14:26,99»).
      let time = fmt.clock(ts[at], 2);
      if (ctx.measureText(time).width > theme.tapeTimeWidth) time = time.replace(/^00:/, "");
      text(time, xTime, cy, theme.ink2, theme.tapeTimeWidth);

      const price = fmt.fixed((base + p[at]) * tick, decimals);
      const head = price.slice(0, -2);
      const wHead = ctx.measureText(head).width;
      const wPrice = ctx.measureText(price).width;
      if (wPrice <= theme.tapePriceWidth) {
        ctx.fillStyle = theme.ink3;
        ctx.fillText(head, xPrice, cy);
        ctx.fillStyle = theme.ink1;
        ctx.fillText(price.slice(-2), xPrice + wHead, cy);
        painted.push({ text: price, x: xPrice, y, width: wPrice, height: ROW });
      }
      const qty = qtys[row];
      const wQty = ctx.measureText(qty).width;
      ctx.textAlign = "right";
      ctx.fillStyle = theme.ink1;
      ctx.fillText(qty, xQty + qtyWidth, cy);
      ctx.textAlign = "left";
      painted.push({ text: qty, x: xQty + qtyWidth - wQty, y, width: wQty, height: ROW });

      // Aggressor: a triangle pointing up for a buy and down for a sell.
      const buy = a[at] > 0;
      const mx = xArrow + theme.tapeArrowWidth / 2;
      ctx.fillStyle = buy ? theme.sideBid : theme.sideAsk;
      ctx.beginPath();
      if (buy) {
        ctx.moveTo(mx - half, cy + half);
        ctx.lineTo(mx + half, cy + half);
        ctx.lineTo(mx, cy - half);
      } else {
        ctx.moveTo(mx - half, cy - half);
        ctx.lineTo(mx + half, cy - half);
        ctx.lineTo(mx, cy + half);
      }
      ctx.fill();

      const taker = hasTakers ? this.taker(tg[at]) : null;
      if (taker && takerRoom > dot + gap) {
        ctx.fillStyle = taker.colour;
        ctx.fillRect(xTaker, Math.round(cy - dot / 2), dot, dot);
        text(taker.name, xTaker + dot + gap, cy, theme.ink2, takerRoom - dot - gap);
      }
    }
    setCanvasLabels(this.canvas, "tape", painted);
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const trades = this.store.trades;
    const step = Math.max(1, Math.round(Math.abs(event.deltaY) / 30));
    // The newest trade the tape can show: the last one, or the last one before the fixed instant.
    const end = this.instant === null ? trades.count : Math.max(trades.first, tradesEndAt(this.store, this.instant));
    const top = this.anchor < 0 ? end - 1 : this.anchor;
    // Wheel down goes back in time; wheel up returns towards the newest trade.
    const next = event.deltaY > 0 ? Math.max(trades.first, top - step) : top + step;
    const live = next >= end - 1;
    const wasLive = this.anchor < 0;
    this.anchor = live ? -1 : next;
    if (live !== wasLive) this.callbacks.onLiveChange(live);
    this.dirty = true;
  };
}
