// The card of the crosshair (design: «Estado · Cursor en cruz»): next to the pointer, a box with the instant
// and the level on top, a rule, and one row per series (a swatch, its name in secondary ink, its value in
// primary ink on the right). It flips to the other side of the pointer when it would leave the plot.

import { canvasFont, type Theme } from "../../ui";
import type { CanvasLabel } from "./canvasLabels";

export type CardSwatch = { kind: "square" | "line" | "dotted" | "none"; colour: string };

export interface CardRow {
  swatch: CardSwatch;
  label: string;
  value: string;
}

export interface Card {
  /** The instant, on the left of the first line. */
  title: string;
  /** The level, on the right of the first line. */
  aside?: string;
  rows: readonly CardRow[];
}

/** Draws the card near (x, y) inside the plot; returns the boxes of its text for the overflow checker. */
export function drawCard(ctx: CanvasRenderingContext2D, theme: Theme, card: Card, x: number, y: number, plotW: number, plotH: number): CanvasLabel[] {
  const padX = theme.space4 + theme.space1;
  const padY = theme.space4;
  const line = theme.rowHeight + theme.space2;
  const swatchW = theme.space4;
  const gapX = theme.space6;
  ctx.textBaseline = "middle";
  ctx.font = canvasFont(theme, theme.textSm, theme.weightBold);
  const titleW = ctx.measureText(card.title).width;
  ctx.font = canvasFont(theme, theme.textSm);
  const asideW = card.aside ? ctx.measureText(card.aside).width : 0;
  let rowsW = 0;
  for (const row of card.rows) {
    rowsW = Math.max(rowsW, swatchW + theme.space3 + ctx.measureText(row.label).width + gapX + ctx.measureText(row.value).width);
  }
  const innerW = Math.max(titleW + (card.aside ? gapX + asideW : 0), rowsW);
  const w = Math.min(plotW, innerW + 2 * padX);
  const h = 2 * padY + line + theme.space2 + card.rows.length * line;
  const offset = theme.space5;
  const bx = x + offset + w > plotW ? Math.max(0, x - offset - w) : x + offset;
  const by = Math.max(0, Math.min(plotH - h, y - h / 2));

  ctx.fillStyle = theme.surface2;
  ctx.fillRect(bx, by, w, h);
  ctx.strokeStyle = theme.borderStrong;
  ctx.lineWidth = theme.hairline;
  ctx.strokeRect(bx + 0.5, by + 0.5, w - 1, h - 1);

  const painted: CanvasLabel[] = [];
  const left = bx + padX;
  const right = bx + w - padX;
  let cy = by + padY + line / 2;
  ctx.textAlign = "left";
  ctx.fillStyle = theme.ink1;
  ctx.font = canvasFont(theme, theme.textSm, theme.weightBold);
  ctx.fillText(card.title, left, cy);
  painted.push({ text: card.title, x: left, y: cy - line / 2, width: titleW, height: line });
  ctx.font = canvasFont(theme, theme.textSm);
  if (card.aside) {
    ctx.textAlign = "right";
    ctx.fillText(card.aside, right, cy);
    painted.push({ text: card.aside, x: right - asideW, y: cy - line / 2, width: asideW, height: line });
  }
  cy += line / 2 + theme.space1;
  ctx.fillStyle = theme.axis;
  ctx.fillRect(left, cy, right - left, theme.hairline);
  cy += theme.space1 + line / 2;
  for (const row of card.rows) {
    const s = row.swatch;
    ctx.fillStyle = s.colour;
    ctx.strokeStyle = s.colour;
    if (s.kind === "square") ctx.fillRect(left, cy - swatchW / 2, swatchW, swatchW);
    else if (s.kind === "line") ctx.fillRect(left, Math.round(cy) - 1, swatchW, 2);
    else if (s.kind === "dotted") for (let k = 0; k < swatchW; k += 3) ctx.fillRect(left + k, Math.round(cy) - 1, 2, 2);
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink2;
    const lx = left + swatchW + theme.space3;
    ctx.fillText(row.label, lx, cy);
    painted.push({ text: row.label, x: lx, y: cy - line / 2, width: ctx.measureText(row.label).width, height: line });
    ctx.textAlign = "right";
    ctx.fillStyle = theme.ink1;
    ctx.fillText(row.value, right, cy);
    const vw = ctx.measureText(row.value).width;
    painted.push({ text: row.value, x: right - vw, y: cy - line / 2, width: vw, height: line });
    cy += line;
  }
  return painted;
}

/** A label in inverted colours on an axis, at the crosshair (design: the price and the instant under the cursor). */
export function drawAxisFlag(ctx: CanvasRenderingContext2D, theme: Theme, text: string, x: number, y: number, align: "left" | "center", maxX: number): CanvasLabel {
  ctx.font = canvasFont(theme, theme.textXs);
  ctx.textBaseline = "middle";
  const pad = theme.space2 + theme.hairline;
  const w = ctx.measureText(text).width + 2 * pad;
  const h = theme.rowHeight;
  let bx = align === "left" ? x : x - w / 2;
  bx = Math.max(0, Math.min(maxX - w, bx));
  ctx.fillStyle = theme.ink1;
  ctx.fillRect(bx, y - h / 2, w, h);
  ctx.fillStyle = theme.plane;
  ctx.textAlign = "left";
  ctx.fillText(text, bx + pad, y);
  return { text, x: bx + pad, y: y - h / 2, width: w - 2 * pad, height: h, cover: true };
}
