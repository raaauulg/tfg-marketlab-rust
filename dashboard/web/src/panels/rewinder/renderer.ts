// The track of the rewinder: the whole retained session as a line of the mid, the warm-up, the events, the fixed
// instant and the visible window of the lanes, which can be dragged; a click elsewhere moves the window there, a
// click on an event centres the window on it, and Shift with a click fixes the instant there (the window moves only
// to bring it into view).

import { marksInWindow, useMarks, type TimeMark } from "../../core/marks";
import type { FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { setCanvasLabels, type CanvasLabel } from "../shared/canvasLabels";
import { sharedCursor } from "../shared/cursor";
import { drawInstantLine, fixInstant, useInstant } from "../shared/instant";
import { drawFlag, drawStatusIcon, watchMarks } from "../shared/marks";
import { createCanvas, forceRaster, niceStep, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";
import { useTimelineView } from "../timeline/view";

/** Redraws of the track while the session runs, at most this often (ms): it shows minutes, not frames. */
const REDRAW_MS = 250;
/** How close to the right end a dragged window snaps back to «en directo» (share of the window). */
const LIVE_SNAP = 0.02;

export interface TrackSpan {
  /** Retained span of the session, in ns of session time. */
  fromNs: number;
  toNs: number;
}

/** The retained span of a store: what the lanes can still show. */
export function retainedSpan(store: FeedStore): TrackSpan {
  const touch = store.touch;
  let quanta = touch.t.length;
  const depth = store.depth;
  if (depth) quanta = Math.min(quanta, depth.total - depth.first);
  const toNs = store.timeNs;
  return { fromNs: Math.max(0, toNs - quanta * store.quantumNs), toNs };
}

/** The injections and alerts of the session on screen, oldest first. */
export function sessionEvents(store: FeedStore, fromNs = 0, toNs = Number.POSITIVE_INFINITY): TimeMark[] {
  return marksInWindow(useMarks.getState().marks, fromNs, toNs, store.feed.feed).filter((mark) => mark.kind === "injection" || mark.kind === "alert");
}

/** Moves the visible window, if need be, so that the instant `tNs` is in view, with it in the middle. */
export function revealInstant(store: FeedStore, tNs: number): void {
  const view = useTimelineView.getState();
  const windowNs = view.windowS * 1e9;
  const headNs = view.headNs ?? store.timeNs;
  if (tNs <= headNs && tNs >= headNs - windowNs) return;
  moveWindow(store, tNs + windowNs / 2);
}

/** Moves the visible window so that it ends at `headNs`, inside the retained span; at the end it follows live. */
export function moveWindow(store: FeedStore, headNs: number): void {
  const view = useTimelineView.getState();
  const span = retainedSpan(store);
  const windowNs = view.windowS * 1e9;
  if (headNs >= span.toNs - windowNs * LIVE_SNAP) {
    view.setHead(null);
    return;
  }
  view.setHead(Math.max(Math.min(span.toNs, span.fromNs + windowNs), Math.round(headNs)));
}

export class RewinderRenderer implements PanelRenderer {
  readonly id = "rewinder";
  private readonly store: FeedStore;
  private theme: Theme;
  private fmt: Formatters;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly stopMarks: () => void;
  private readonly stopCursor: () => void;
  private readonly stopView: () => void;
  private readonly stopInstant: () => void;
  private width = 0;
  private height = 0;
  private dpr = 1;
  private dirty = true;
  private lastDraw = 0;
  private drag: { offsetNs: number } | null = null;

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters) {
    this.store = store;
    void t;
    this.fmt = fmt;
    this.theme = readTheme();
    this.canvas = createCanvas(container, "ml-rewinder__canvas");
    const ctx = this.canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointercancel", this.onPointerUp);
    this.stopMarks = watchMarks(() => (this.dirty = true));
    this.stopCursor = sharedCursor.watch(() => (this.dirty = true));
    this.stopView = useTimelineView.subscribe(() => (this.dirty = true));
    this.stopInstant = useInstant.subscribe(() => (this.dirty = true));
  }

  setI18n(_t: Translate, fmt: Formatters): void {
    this.fmt = fmt;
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
    this.stopCursor();
    this.stopView();
    this.stopInstant();
    this.canvas.remove();
  }

  /** The track inside the canvas: the box of the line, above the row of times. */
  private get track(): { x: number; y: number; w: number; h: number } {
    const theme = this.theme;
    return { x: 0, y: 0, w: Math.max(1, this.width), h: Math.max(1, this.height - theme.axisHeight) };
  }

  private xOf(ns: number, span: TrackSpan): number {
    const track = this.track;
    const length = Math.max(1, span.toNs - span.fromNs);
    return track.x + ((ns - span.fromNs) / length) * track.w;
  }

  private nsAt(x: number, span: TrackSpan): number {
    const track = this.track;
    return span.fromNs + ((x - track.x) / track.w) * (span.toNs - span.fromNs);
  }

  frame(now: number): boolean {
    if (this.width < 2 || this.height < 2) return false;
    if (!this.dirty && now - this.lastDraw < REDRAW_MS) return false;
    this.dirty = false;
    this.lastDraw = now;
    this.draw();
    if (renderFlags.forceFinish) forceRaster(this.ctx);
    return true;
  }

  private draw(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const store = this.store;
    const span = retainedSpan(store);
    const track = this.track;
    const painted: CanvasLabel[] = [];
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = theme.surface1;
    ctx.fillRect(0, 0, this.width, this.height);
    ctx.fillStyle = theme.surface0;
    ctx.fillRect(track.x, track.y, track.w, track.h);
    ctx.strokeStyle = theme.axis;
    ctx.lineWidth = theme.hairline;
    ctx.strokeRect(track.x + 0.5, track.y + 0.5, track.w - 1, track.h - 1);

    // The warm-up and the spans a calendar keeps closed, inside the retained span.
    for (const mark of useMarks.getState().marks) {
      if ((mark.kind !== "warmup" && mark.kind !== "closed") || (mark.feed !== undefined && mark.feed !== store.feed.feed)) continue;
      const x0 = Math.max(track.x, this.xOf(mark.tsNs, span));
      const x1 = Math.min(track.x + track.w, this.xOf(mark.endNs ?? mark.tsNs, span));
      if (x1 > x0) {
        ctx.fillStyle = mark.kind === "warmup" ? theme.markWarmup : mark.kind === "closed" ? theme.markClosed : theme.markGap;
        ctx.fillRect(x0, track.y, x1 - x0, track.h);
      }
    }

    // The visible window.
    const view = useTimelineView.getState();
    const windowNs = view.windowS * 1e9;
    const headNs = view.headNs ?? span.toNs;
    const wx0 = Math.max(track.x, this.xOf(headNs - windowNs, span));
    const wx1 = Math.min(track.x + track.w, this.xOf(headNs, span));
    ctx.fillStyle = theme.accentFaint;
    ctx.fillRect(wx0, track.y, Math.max(theme.hairline, wx1 - wx0), track.h);

    // The mid over the retained span, one envelope per pixel column.
    const touch = store.touch;
    const from = touch.t.total - Math.round((span.toNs - span.fromNs) / store.quantumNs);
    const to = touch.t.total - 1;
    let lo = Infinity;
    let hi = -Infinity;
    const step = Math.max(1, Math.floor((to - from) / (track.w * 4)));
    for (let i = Math.max(from, touch.t.first); i <= to; i += step) {
      const v = touch.mid.at(i);
      if (!Number.isFinite(v)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi >= lo) {
      if (hi === lo) {
        hi += 1;
        lo -= 1;
      }
      const inset = theme.space3;
      const yOf = (v: number): number => track.y + inset + (1 - (v - lo) / (hi - lo)) * (track.h - 2 * inset);
      const xOfIdx = (i: number): number => track.x + ((i - from) / Math.max(1, to - from)) * track.w;
      ctx.beginPath();
      let pen = false;
      for (let i = Math.max(from, touch.t.first); i <= to; i += step) {
        const v = touch.mid.at(i);
        if (!Number.isFinite(v)) {
          pen = false;
          continue;
        }
        const x = xOfIdx(i);
        if (pen) ctx.lineTo(x, yOf(v));
        else ctx.moveTo(x, yOf(v));
        pen = true;
      }
      ctx.strokeStyle = theme.seriesMuted;
      ctx.lineWidth = theme.lineWidth;
      ctx.stroke();
    }

    // Events: a line and the icon at the top.
    const icon = theme.iconSize;
    for (const mark of sessionEvents(store, span.fromNs, span.toNs)) {
      const x = Math.round(this.xOf(mark.tsNs, span)) + 0.5;
      ctx.strokeStyle = mark.kind === "injection" ? theme.markFlagLine : theme.markAlertLine;
      ctx.lineWidth = theme.hairline;
      ctx.beginPath();
      ctx.moveTo(x, track.y + icon + theme.space2);
      ctx.lineTo(x, track.y + track.h);
      ctx.stroke();
      if (mark.kind === "injection") drawFlag(ctx, theme, x, track.y + theme.space1, icon * 0.8, icon);
      else drawStatusIcon(ctx, theme, mark.severity, x, track.y + theme.space1 + icon / 2, icon);
    }

    // The edges of the window, as handles.
    const handle = theme.space2;
    ctx.fillStyle = theme.accent;
    ctx.fillRect(wx0, track.y, handle, track.h);
    ctx.fillStyle = theme.accentInk;
    ctx.fillRect(Math.max(wx0, wx1 - handle), track.y, handle, track.h);

    // The fixed instant.
    const instant = useInstant.getState().tNs;
    if (instant !== null && instant >= span.fromNs && instant <= span.toNs) drawInstantLine(ctx, theme, this.xOf(instant, span), track.y, track.y + track.h);

    // The cursor of the lanes.
    const cursor = sharedCursor.get();
    if (cursor && cursor.timeNs >= span.fromNs && cursor.timeNs <= span.toNs) {
      const x = Math.round(this.xOf(cursor.timeNs, span)) + 0.5;
      ctx.strokeStyle = theme.crosshair;
      ctx.beginPath();
      ctx.moveTo(x, track.y);
      ctx.lineTo(x, track.y + track.h);
      ctx.stroke();
    }

    // Times under the track: the start, round instants, and the end (now) in primary ink.
    ctx.font = canvasFont(theme, theme.textXs);
    ctx.textBaseline = "middle";
    const y = track.y + track.h + theme.axisHeight / 2;
    const endText = this.fmt.clock(span.toNs, 1);
    const startText = this.fmt.clock(span.fromNs, 0);
    const endW = ctx.measureText(endText).width;
    const startW = ctx.measureText(startText).width;
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink2;
    ctx.fillText(startText, track.x, y);
    painted.push({ text: startText, x: track.x, y: y - theme.rowHeight / 2, width: startW, height: theme.rowHeight });
    ctx.fillStyle = theme.ink1;
    ctx.fillText(endText, track.x + track.w - endW, y);
    painted.push({ text: endText, x: track.x + track.w - endW, y: y - theme.rowHeight / 2, width: endW, height: theme.rowHeight });
    const spanS = (span.toNs - span.fromNs) / 1e9;
    if (spanS > 0) {
      const stepS = Math.max(1, niceStep(spanS, Math.max(1, Math.floor(track.w / (startW * 2.5)))));
      ctx.textAlign = "center";
      ctx.fillStyle = theme.ink2;
      for (let s = Math.ceil(span.fromNs / 1e9 / stepS) * stepS; s * 1e9 < span.toNs; s += stepS) {
        const x = this.xOf(s * 1e9, span);
        const text = this.fmt.clock(s * 1e9, 0);
        const w = ctx.measureText(text).width;
        if (x - w / 2 < track.x + startW + theme.space6 || x + w / 2 > track.x + track.w - endW - theme.space6) continue;
        ctx.fillText(text, x, y);
        painted.push({ text, x: x - w / 2, y: y - theme.rowHeight / 2, width: w, height: theme.rowHeight });
      }
    }
    setCanvasLabels(this.canvas, "rewinder", painted);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const store = this.store;
    const span = retainedSpan(store);
    const x = event.offsetX;
    const view = useTimelineView.getState();
    const windowNs = view.windowS * 1e9;
    const headNs = view.headNs ?? span.toNs;
    // Shift and a click: the instant is fixed there, and the window does not move.
    if (event.shiftKey) {
      const at = fixInstant(store, this.nsAt(x, span));
      if (at !== null) revealInstant(store, at);
      return;
    }
    // An event under the pointer: centre the window on it.
    const near = this.theme.iconSize;
    for (const mark of sessionEvents(store, span.fromNs, span.toNs)) {
      if (Math.abs(this.xOf(mark.tsNs, span) - x) <= near / 2 + this.theme.space1 && event.offsetY <= near * 2) {
        moveWindow(store, mark.tsNs + windowNs / 2);
        return;
      }
    }
    const ns = this.nsAt(x, span);
    if (ns >= headNs - windowNs && ns <= headNs) this.drag = { offsetNs: headNs - ns };
    else {
      moveWindow(store, ns + windowNs / 2);
      this.drag = { offsetNs: windowNs / 2 };
    }
    this.canvas.setPointerCapture(event.pointerId);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.drag) return;
    const span = retainedSpan(this.store);
    moveWindow(this.store, this.nsAt(event.offsetX, span) + this.drag.offsetNs);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    this.drag = null;
    if (this.canvas.hasPointerCapture(event.pointerId)) this.canvas.releasePointerCapture(event.pointerId);
  };
}
