// Drawing of the time marks shared by every time chart (`core/marks`): the warm-up and the spans without a
// valid book are shaded, an injection is a flag on a thin line, an alert is the icon of its status. Icons and
// flags are drawn shapes, never characters, so they look the same with any typeface. Every label is in ink.

import { useMarks, type MarkSeverity, type TimeMark } from "../../core/marks";
import { DICTIONARIES, type MessageKey, type Translate } from "../../i18n";
import { canvasFont, type Theme } from "../../ui";
import { canvasLabelsEnabled, setCanvasLabels, type CanvasLabel } from "./canvasLabels";

/** The plot area the marks are drawn in, in the units of the context (CSS or device pixels). */
export interface PlotArea {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Text of a mark: its own label, or its dictionary key translated. */
export function markLabel(mark: TimeMark, t: Translate): string {
  if (mark.label) return mark.label;
  if (!mark.labelKey) return "";
  if (!(mark.labelKey in DICTIONARIES.es)) return mark.labelKey;
  return t(mark.labelKey as MessageKey, mark.labelParams as Record<string, string | number> | undefined);
}

function statusColour(theme: Theme, severity: MarkSeverity | undefined): string {
  switch (severity) {
    case "good":
      return theme.statusGood;
    case "serious":
      return theme.statusSerious;
    case "critical":
      return theme.statusCritical;
    default:
      return theme.statusWarning;
  }
}

/**
 * The icon of a status, centred on (x, y), `size` wide: a circle (good), a triangle (warning), a diamond
 * (serious) or an octagon (critical). The shape carries the status as well as the colour does.
 */
export function drawStatusIcon(ctx: CanvasRenderingContext2D, theme: Theme, severity: MarkSeverity | undefined, x: number, y: number, size: number): void {
  const r = size / 2;
  ctx.beginPath();
  switch (severity) {
    case "good":
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      break;
    case "serious":
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      break;
    case "critical":
      for (let i = 0; i < 8; i++) {
        const angle = Math.PI / 8 + (i * Math.PI) / 4;
        const px = x + r * Math.cos(angle);
        const py = y + r * Math.sin(angle);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      break;
    default:
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y + r * 0.8);
      ctx.lineTo(x - r, y + r * 0.8);
  }
  ctx.closePath();
  ctx.fillStyle = statusColour(theme, severity);
  ctx.fill();
  ctx.lineWidth = Math.max(1, size / 6);
  ctx.strokeStyle = theme.surface1;
  ctx.stroke();
}

/** A pennant on a staff whose top is (x, y). */
function drawFlag(ctx: CanvasRenderingContext2D, theme: Theme, x: number, y: number, width: number, height: number): void {
  ctx.fillStyle = theme.markFlag;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + width, y + height / 2);
  ctx.lineTo(x, y + height);
  ctx.closePath();
  ctx.fill();
}

/**
 * Draws the marks that fall in the window. `xOf` maps session time in ns to x in the context; `scale` is the
 * size of a CSS pixel in the context (the device pixel ratio for a context in device pixels). Labels of the
 * point marks go along the top, on two rows when they would overlap; labels of the spans along the bottom,
 * `spanLabelInset` (CSS pixels) above it when the chart keeps something of its own in that corner. Point
 * labels start `pointLabelInset` (CSS pixels) below the top, to clear a legend laid over the plot.
 */
export function drawTimeMarks(
  ctx: CanvasRenderingContext2D,
  theme: Theme,
  marks: readonly TimeMark[],
  xOf: (ns: number) => number,
  area: PlotArea,
  t: Translate,
  scale = 1,
  spanLabelInset = 0,
  pointLabelInset = 0,
): void {
  const painted: CanvasLabel[] = [];
  /** Registers a box of text, given in the units of the context, for the overflow checker. */
  const note = (text: string, x: number, y: number, w: number, h: number): void => {
    if (canvasLabelsEnabled) painted.push({ text, x: x / scale, y: y / scale, width: w / scale, height: h / scale });
  };
  if (marks.length === 0) {
    setCanvasLabels(ctx.canvas as HTMLCanvasElement, "marks", painted);
    return;
  }
  const right = area.left + area.width;
  const bottom = area.top + area.height;
  ctx.save();
  ctx.beginPath();
  ctx.rect(area.left, area.top, area.width, area.height);
  ctx.clip();
  ctx.font = canvasFont(theme, theme.textSm * scale);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const pad = theme.space2 * scale;
  const row = theme.rowHeight * scale;

  // Spans first, under everything else.
  for (const mark of marks) {
    if (mark.kind !== "warmup" && mark.kind !== "gap") continue;
    const x0 = Math.max(area.left, xOf(mark.tsNs));
    const x1 = Math.min(right, xOf(mark.endNs ?? mark.tsNs));
    if (!(x1 > x0)) continue;
    ctx.fillStyle = mark.kind === "warmup" ? theme.markWarmup : theme.markGap;
    ctx.fillRect(x0, area.top, x1 - x0, area.height);
    const label = markLabel(mark, t);
    const w = ctx.measureText(label).width;
    if (label && x1 - x0 > w + 4 * pad) {
      const y = bottom - row - pad - spanLabelInset * scale;
      ctx.fillStyle = theme.scrim;
      ctx.fillRect(x0 + pad, y, w + 2 * pad, row);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(label, x0 + 2 * pad, y + row / 2);
      note(label, x0 + pad, y, w + 2 * pad, row);
    }
  }

  // Point marks: a line across the plot, then a flag or an icon with its label at the top.
  const rowEnds = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const line = Math.max(1, Math.round(theme.hairline * scale));
  for (const mark of marks) {
    if (mark.kind !== "injection" && mark.kind !== "alert") continue;
    const x = Math.round(xOf(mark.tsNs));
    if (x < area.left - 1 || x > right + 1) continue;
    const injection = mark.kind === "injection";
    ctx.fillStyle = injection ? theme.markFlag : statusColour(theme, mark.severity);
    ctx.globalAlpha = injection ? 1 : 0.6;
    ctx.fillRect(x, area.top, line, area.height);
    if (!injection && mark.endNs !== undefined) {
      const x1 = Math.min(right, xOf(mark.endNs));
      if (x1 > x) {
        ctx.globalAlpha = 0.12;
        ctx.fillRect(x, area.top, x1 - x, area.height);
      }
    }
    ctx.globalAlpha = 1;
    const label = markLabel(mark, t);
    const marker = (injection ? theme.flagWidth : theme.iconSize) * scale;
    const textW = label ? ctx.measureText(label).width : 0;
    const boxW = marker + (label ? pad + textW : 0) + 2 * pad;
    const start = Math.min(x, right - boxW);
    const r = rowEnds[0] <= start ? 0 : rowEnds[1] <= start ? 1 : 0;
    rowEnds[r] = start + boxW + pad;
    const y = area.top + pad + pointLabelInset * scale + r * (row + pad);
    ctx.fillStyle = theme.scrim;
    ctx.fillRect(start, y, boxW, row);
    note(label, start, y, boxW, row);
    const cy = y + row / 2;
    if (injection) drawFlag(ctx, theme, start + pad, cy - (theme.flagHeight * scale) / 2, theme.flagWidth * scale, theme.flagHeight * scale);
    else drawStatusIcon(ctx, theme, mark.severity, start + pad + marker / 2, cy, marker);
    if (label) {
      ctx.fillStyle = theme.ink1;
      ctx.fillText(label, start + pad + marker + pad, cy);
    }
  }
  ctx.restore();
  setCanvasLabels(ctx.canvas as HTMLCanvasElement, "marks", painted);
}

/**
 * How far below the top of `plot` (CSS pixels) the legends laid over the top of its panel reach, so point
 * labels can start below them. 0 without such a legend.
 */
export function topLegendInset(plot: Element): number {
  const body = plot.closest(".ml-panel__body");
  if (!body) return 0;
  const top = plot.getBoundingClientRect().top;
  let inset = 0;
  for (const legend of body.querySelectorAll(".ml-legend--top, .u-legend")) {
    const box = legend.getBoundingClientRect();
    if (box.height === 0 || box.top - top > box.height) continue;
    inset = Math.max(inset, box.bottom - top);
  }
  return inset;
}

/** Calls `onChange` whenever the marks change; returns the function that stops it. */
export function watchMarks(onChange: () => void): () => void {
  return useMarks.subscribe(onChange);
}
