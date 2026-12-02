// Cumulative depth on both sides of the mid, as two step areas on a 2D canvas.

import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { bisector, ticks as niceTicks } from "d3-array";
import { scaleLinear } from "d3-scale";
import { area, curveStepAfter, line } from "d3-shape";
import type { Book, BookSide, FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { instantKey, instantView } from "../shared/instant";
import { topLegendInset } from "../shared/marks";
import { createCanvas, drawValueBox, forceRaster, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";

/** Head-room kept above the highest point of the curves, as a share of it. */
const HEADROOM = 1.08;
/** How fast the vertical scale follows the data (share of the gap closed per frame). */
const SCALE_EASING = 0.25;

/** A point of a cumulative curve: price (tick offset) and total quantity from the touch to that price. */
type Point = [price: number, cumulative: number];

const byDistance = bisector<Point, number>((point) => point[0]);

export class DepthCurveRenderer implements PanelRenderer {
  readonly id = "depth-curve";

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private t: Translate;
  private fmt: Formatters;

  private width = 0;
  private height = 0;
  private dpr = 1;
  /** Half-width of the view in basis points; 0 shows the whole book. */
  private rangeBp = 5;
  private seenVersion = -1;
  private dirty = true;
  private seenInstant = -1;
  /** The book drawn: the live one, the one at the fixed instant, or none when that instant is not retained. */
  private book: Book | null = null;
  private atInstant = false;
  private pointerX: number | null = null;
  private readonly bidPoints: Point[] = [];
  private readonly askPoints: Point[] = [];
  private yMax = 0;
  /** Totals of each side inside the view and inside ±1 bp of the mid, in lots (for the key and the footer). */
  readonly totals = { bid: 0, ask: 0, bidNear: 0, askNear: 0 };

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters) {
    this.store = store;
    this.t = t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.canvas = createCanvas(container, "ml-depth-curve__canvas");
    const ctx = this.canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.dirty = true;
  }

  setRangeBp(bp: number): void {
    this.rangeBp = bp;
    this.yMax = 0;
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
    const view = instantView(this.store);
    const key = instantKey(view);
    if (key !== this.seenInstant) {
      this.seenInstant = key;
      this.dirty = true;
    }
    // At a fixed instant what is drawn does not move with the session.
    if ((view.kind !== "live" || this.store.version === this.seenVersion) && !this.dirty) return false;
    this.book = view.kind === "live" ? this.store.book : view.kind === "at" ? view.book : null;
    this.atInstant = view.kind !== "live";
    this.seenVersion = this.store.version;
    this.dirty = false;
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  /** Margins of the plot, from the tokens: the value axis on the right, the distance to the mid below. */
  private layout(): { AXIS_RIGHT: number; AXIS_BOTTOM: number; PAD_TOP: number } {
    const theme = this.theme;
    return { AXIS_RIGHT: theme.axisWidthNarrow + theme.space4, AXIS_BOTTOM: theme.axisHeight, PAD_TOP: theme.space4 };
  }

  /** Total of one side from the touch out to `reach` ticks from the mid. */
  private totalWithin(points: Point[], mid: number, reach: number): number {
    let total = 0;
    for (const [price, cumulative] of points) {
      if (Math.abs(price - mid) > reach) break;
      total = cumulative;
    }
    return total;
  }

  /** Walks one side from the touch outwards, up to `reach` ticks from the mid. */
  private accumulate(side: BookSide, mid: number, reach: number, out: Point[]): void {
    out.length = 0;
    let cumulative = 0;
    if (side.side === 1) {
      for (let i = side.length - 1; i >= 0 && mid - side.prices[i] <= reach; i--) {
        cumulative += side.qtys[i];
        out.push([side.prices[i], cumulative]);
      }
    } else {
      for (let i = 0; i < side.length && side.prices[i] - mid <= reach; i++) {
        cumulative += side.qtys[i];
        out.push([side.prices[i], cumulative]);
      }
    }
  }

  private draw(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const { width, height, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, width, height);

    if (!this.book) {
      this.totals.bid = this.totals.ask = this.totals.bidNear = this.totals.askNear = Number.NaN;
      return;
    }
    const { bids, asks } = this.book;
    if (bids.length === 0 || asks.length === 0) return;
    const bestBid = bids.prices[bids.bestIndex];
    const bestAsk = asks.prices[asks.bestIndex];
    const mid = (bestBid + bestAsk) / 2;
    const midAbsolute = store.feed.price_base + mid;
    const reach =
      this.rangeBp > 0
        ? (midAbsolute * this.rangeBp) / 1e4
        : Math.max(mid - bids.prices[0], asks.prices[asks.length - 1] - mid);
    this.accumulate(bids, mid, reach, this.bidPoints);
    this.accumulate(asks, mid, reach, this.askPoints);
    const bidPoints = this.bidPoints;
    const askPoints = this.askPoints;
    const top = Math.max(
      bidPoints.length ? bidPoints[bidPoints.length - 1][1] : 0,
      askPoints.length ? askPoints[askPoints.length - 1][1] : 0,
      1,
    );
    // The vertical scale eases towards the data so the curve does not pump on every frame.
    this.yMax = this.yMax === 0 || this.atInstant ? top * HEADROOM : this.yMax + (top * HEADROOM - this.yMax) * SCALE_EASING;

    const near = midAbsolute / 1e4;
    this.totals.bid = bidPoints.length ? bidPoints[bidPoints.length - 1][1] : 0;
    this.totals.ask = askPoints.length ? askPoints[askPoints.length - 1][1] : 0;
    this.totals.bidNear = this.totalWithin(bidPoints, mid, near);
    this.totals.askNear = this.totalWithin(askPoints, mid, near);

    const { AXIS_RIGHT, AXIS_BOTTOM, PAD_TOP } = this.layout();
    const plotLeft = 0;
    const plotRight = width - AXIS_RIGHT;
    const plotBottom = height - AXIS_BOTTOM;
    ctx.fillStyle = theme.surface0;
    ctx.fillRect(plotLeft, 0, plotRight - plotLeft, plotBottom);
    const x = scaleLinear().domain([mid - reach, mid + reach]).range([plotLeft, plotRight]);
    const y = scaleLinear().domain([0, this.yMax]).range([plotBottom, PAD_TOP]);
    const lot = store.feed.lot_size;

    // Grid and value axis on the right.
    ctx.font = canvasFont(theme, theme.textXs);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const valueLabels: CanvasLabel[] = [];
    // The key laid over the top right of the plot keeps the value labels below it.
    const legendBottom = topLegendInset(this.canvas, ".ml-legend--right");
    for (const value of niceTicks(0, this.yMax * lot, Math.max(2, Math.floor((plotBottom - PAD_TOP) / (2 * theme.rowHeight))))) {
      const yy = Math.round(y(value / lot)) + 0.5;
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = theme.hairline;
      ctx.beginPath();
      ctx.moveTo(plotLeft, yy);
      ctx.lineTo(plotRight, yy);
      ctx.stroke();
      if (yy < Math.max(theme.rowHeight / 2, legendBottom + theme.rowHeight / 2) || yy > plotBottom - theme.rowHeight / 2) continue;
      const text = fmt.compact(value);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(text, plotRight + theme.space3, yy);
      valueLabels.push({ text, x: plotRight + theme.space3, y: yy - theme.rowHeight / 2, width: ctx.measureText(text).width, height: theme.rowHeight });
    }
    const unitText = this.t("unit.base");
    ctx.fillStyle = theme.ink3;
    ctx.fillText(unitText, plotRight + theme.space3, plotBottom + AXIS_BOTTOM / 2);
    valueLabels.push({ text: unitText, x: plotRight + theme.space3, y: plotBottom, width: ctx.measureText(unitText).width, height: AXIS_BOTTOM });
    setCanvasLabels(this.canvas, "depth-curve.values", valueLabels);

    // The two curves: a wash under a thin line, stepping at every level.
    ctx.save();
    ctx.beginPath();
    ctx.rect(plotLeft, 0, plotRight - plotLeft, plotBottom);
    ctx.clip();
    const drawSide = (points: Point[], edge: number, stroke: string, fill: string): void => {
      if (points.length === 0) return;
      // Start on the axis at the best price and hold the last total out to the edge of the view.
      const path: Point[] = [[points[0][0], 0], ...points, [edge, points[points.length - 1][1]]];
      ctx.fillStyle = fill;
      ctx.beginPath();
      area<Point>()
        .x((point) => x(point[0]))
        .y0(plotBottom)
        .y1((point) => y(point[1]))
        .curve(curveStepAfter)
        .context(ctx)(path);
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = theme.lineWidth;
      ctx.lineJoin = "round";
      ctx.beginPath();
      line<Point>()
        .x((point) => x(point[0]))
        .y((point) => y(point[1]))
        .curve(curveStepAfter)
        .context(ctx)(path);
      ctx.stroke();
    };
    drawSide(bidPoints, mid - reach, theme.sideBid, theme.sideBidWash);
    drawSide(askPoints, mid + reach, theme.sideAsk, theme.sideAskWash);
    ctx.restore();

    // Horizontal axis: the mid in the middle, the distance to it at the edges and half-way.
    ctx.strokeStyle = theme.axis;
    ctx.lineWidth = theme.hairline;
    ctx.beginPath();
    ctx.moveTo(plotLeft, plotBottom + 0.5);
    ctx.lineTo(plotRight + 0.5, plotBottom + 0.5);
    ctx.lineTo(plotRight + 0.5, 0);
    ctx.moveTo(Math.round(x(mid)) + 0.5, PAD_TOP);
    ctx.lineTo(Math.round(x(mid)) + 0.5, plotBottom);
    ctx.stroke();
    const decimals = Math.max(0, Math.round(-Math.log10(store.feed.tick_size)));
    ctx.textBaseline = "middle";
    // The labels of the horizontal axis in order of importance (the mid, the edges, half-way); one that would
    // touch a label already placed is left out, so a narrow panel keeps the mid and the edges.
    const reachBp = (reach / midAbsolute) * 1e4;
    const unit = this.t("unit.bp");
    const axisLabels: Array<{ text: string; at: number; align: CanvasTextAlign; colour: string }> = [
      { text: this.t("panel.ladder.mid"), at: x(mid), align: "center", colour: theme.ink2 },
    ];
    for (const fraction of [-1, 1, -0.5, 0.5]) {
      const sign = fraction < 0 ? "−" : "+";
      axisLabels.push({
        text: `${sign}${fmt.compact(Math.abs(reachBp * fraction), 2)} ${unit}`,
        at: x(mid + reach * fraction),
        align: fraction === -1 ? "left" : fraction === 1 ? "right" : "center",
        colour: theme.ink2,
      });
    }
    const placed: CanvasLabel[] = [];
    const yLabel = plotBottom + AXIS_BOTTOM / 2;
    for (const label of axisLabels) {
      const w = ctx.measureText(label.text).width;
      const left = label.align === "left" ? label.at : label.align === "right" ? label.at - w : label.at - w / 2;
      const clear = placed.every((other) => left + w + theme.space3 <= other.x || other.x + other.width + theme.space3 <= left);
      if (!clear || left < 0 || left + w > plotRight) continue;
      ctx.fillStyle = label.colour;
      ctx.textAlign = label.align;
      ctx.fillText(label.text, label.at, yLabel);
      placed.push({ text: label.text, x: left, y: yLabel - theme.rowHeight / 2, width: w, height: theme.rowHeight });
    }
    setCanvasLabels(this.canvas, "depth-curve.axis", placed);

    if (this.pointerX !== null) this.drawReadout(x.invert(this.pointerX), mid, x, y, PAD_TOP, plotBottom, decimals);
  }

  private drawReadout(
    price: number,
    mid: number,
    x: (value: number) => number,
    y: (value: number) => number,
    plotTop: number,
    plotBottom: number,
    decimals: number,
  ): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const fmt = this.fmt;
    const store = this.store;
    const bidSide = price < mid;
    const points = bidSide ? this.bidPoints : this.askPoints;
    if (points.length === 0) return;
    // Total resting between the touch and the pointer: the last level at or inside that price.
    let index: number;
    if (bidSide) {
      index = -1;
      for (let i = 0; i < points.length && points[i][0] >= price; i++) index = i;
    } else {
      index = byDistance.right(points, price) - 1;
    }
    const cumulative = index >= 0 ? points[index][1] : 0;
    const xx = Math.round(x(price)) + 0.5;
    const yy = y(cumulative);
    ctx.strokeStyle = theme.crosshair;
    ctx.lineWidth = theme.hairline;
    ctx.beginPath();
    ctx.moveTo(xx, plotTop);
    ctx.lineTo(xx, plotBottom);
    ctx.stroke();
    // The marker: a dot in the colour of its side inside a ring of the surface colour.
    ctx.fillStyle = theme.surface0;
    ctx.beginPath();
    ctx.arc(xx, yy, theme.markerSize / 2 + theme.ringWidth, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = bidSide ? theme.sideBid : theme.sideAsk;
    ctx.beginPath();
    ctx.arc(xx, yy, theme.markerSize / 2, 0, Math.PI * 2);
    ctx.fill();

    const text = this.t("panel.depthCurve.readout", {
      unit: this.t("unit.base"),
      qty: fmt.fixed(store.qtyOf(cumulative), 3),
      price: fmt.fixed(store.priceOf(Math.round(price)), decimals),
    });
    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    drawValueBox(ctx, theme, text, xx, yy, this.width - this.layout().AXIS_RIGHT, plotBottom);
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    const rect = this.canvas.getBoundingClientRect();
    const px = event.clientX - rect.left;
    this.pointerX = px >= 0 && px <= this.width - this.layout().AXIS_RIGHT ? px : null;
    this.dirty = true;
  };

  private readonly onPointerLeave = (): void => {
    this.pointerX = null;
    this.dirty = true;
  };
}
