// What a panel renderer is, and the helpers the canvas renderers share.

import type { RenderTask } from "../../core/render/scheduler";
import { canvasFont, type Theme } from "../../ui";

/** A renderer owns the drawing surfaces of one panel and repaints them from the animation loop. */
export interface PanelRenderer extends RenderTask {
  /** New size of the container, in CSS pixels, and the device pixel ratio. */
  resize(width: number, height: number, dpr: number): void;
  /** The design tokens changed while the page was open: take the new ones and repaint. */
  setTheme?(theme: Theme): void;
  dispose(): void;
}

/** Benchmark switch: when set, renderers force their drawing to complete inside the time they report. */
export const renderFlags = {
  forceFinish: false,
};

export function createCanvas(container: HTMLElement, className: string): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.className = className;
  container.appendChild(canvas);
  return canvas;
}

/** Sizes a canvas for crisp output; returns true when its backing store changed. */
export function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, dpr: number): boolean {
  const w = Math.max(1, Math.round(width * dpr));
  const h = Math.max(1, Math.round(height * dpr));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  if (canvas.width === w && canvas.height === h) return false;
  canvas.width = w;
  canvas.height = h;
  return true;
}

/** Forces a 2D canvas to rasterise what was drawn on it (only for the benchmark's "forced" timings). */
export function forceRaster(ctx: CanvasRenderingContext2D): void {
  ctx.getImageData(0, 0, 1, 1);
}

/** "Nice" step (1, 2 or 5 times a power of ten) that gives at most `maxTicks` ticks over `span`. */
export function niceStep(span: number, maxTicks: number): number {
  if (!(span > 0) || maxTicks < 1) return 1;
  const raw = span / maxTicks;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  return (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
}

/**
 * Draws the box of values that follows the pointer over a chart: one line of text on a raised surface,
 * placed beside (x, y) and kept inside `[0, maxX] × [0, maxY]`.
 */
export function drawValueBox(
  ctx: CanvasRenderingContext2D,
  theme: Theme,
  text: string,
  x: number,
  y: number,
  maxX: number,
  maxY: number,
): void {
  ctx.font = canvasFont(theme);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const pad = theme.space3;
  const offset = theme.space5;
  const w = ctx.measureText(text).width + 2 * pad;
  const h = theme.rowHeight + theme.space2;
  const bx = x + offset + w > maxX ? x - offset - w : x + offset;
  const by = Math.max(0, Math.min(maxY - h, y - h - theme.space4));
  ctx.fillStyle = theme.surface2;
  ctx.fillRect(bx, by, w, h);
  ctx.strokeStyle = theme.borderStrong;
  ctx.lineWidth = theme.hairline;
  ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, h - 1);
  ctx.fillStyle = theme.ink1;
  ctx.fillText(text, bx + pad, by + h / 2);
}
