// Drawing of the time marks shared by every time chart (`core/marks`): the warm-up and the spans without a
// valid book are shaded, an injection is a flag on a thin line, an alert is the icon of its status. Icons and
// flags are drawn shapes, never characters, so they look the same with any typeface. Every label is in ink.

import type { uPlot } from "./uplot";
import { useMarks, type MarkSeverity, type TimeMark } from "../../core/marks";
import { useApp } from "../../app/appState";
import { DICTIONARIES, useI18n, type MessageKey, type Translate } from "../../i18n";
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
export function drawFlag(ctx: CanvasRenderingContext2D, theme: Theme, x: number, y: number, width: number, height: number): void {
  ctx.fillStyle = theme.markFlag;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + width, y + height / 2);
  ctx.lineTo(x, y + height);
  ctx.closePath();
  ctx.fill();
}

/** Rows of labels the point marks may use, from the top of the plot. */
const POINT_ROWS = 3;

/**
 * Draws the marks that fall in the window. `xOf` maps session time in ns to x in the context; `scale` is the
 * size of a CSS pixel in the context (the device pixel ratio for a context in device pixels). Every label goes
 * along the top, in the band the charts keep free of data (`labelHeadroom`): the label of a span (the warm-up)
 * at the top left of its band, `spanLabelInset` (CSS pixels) lower when the chart keeps something of its own
 * there; the labels of the point marks in the first of up to three rows where they clear the others. Labels
 * start `pointLabelInset` (CSS pixels) below the top, to clear a legend laid over the plot.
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
  const within = { x: area.left / scale, y: area.top / scale, width: area.width / scale, height: area.height / scale };
  /** Registers a box of text, given in the units of the context, for the overflow checker: it must stay in the plot. */
  const note = (text: string, x: number, y: number, w: number, h: number): void => {
    if (canvasLabelsEnabled) painted.push({ text, x: x / scale, y: y / scale, width: w / scale, height: h / scale, within });
  };
  if (marks.length === 0) {
    setCanvasLabels(ctx.canvas as HTMLCanvasElement, "marks", painted);
    return;
  }
  const right = area.left + area.width;
  // Labels keep a margin from the right edge of the plot, where the value axis begins.
  const pad0 = theme.space2 * scale;
  const labelRight = right - pad0;
  ctx.save();
  ctx.beginPath();
  ctx.rect(area.left, area.top, area.width, area.height);
  ctx.clip();
  ctx.font = canvasFont(theme, theme.textSm * scale);
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const pad = theme.space2 * scale;
  const row = theme.rowHeight * scale;
  const top0 = area.top + pad + pointLabelInset * scale;
  const rowCount = Math.max(1, Math.min(POINT_ROWS, Math.floor((area.height / 2 - pad - pointLabelInset * scale) / (row + pad))));
  const rowEnds: number[] = new Array<number>(rowCount).fill(Number.NEGATIVE_INFINITY);

  // Spans first, under everything else; their label takes the first row at the left of the band.
  for (const mark of marks) {
    if (mark.kind !== "warmup" && mark.kind !== "gap" && mark.kind !== "closed") continue;
    const x0 = Math.max(area.left, xOf(mark.tsNs));
    const x1 = Math.min(right, xOf(mark.endNs ?? mark.tsNs));
    if (!(x1 > x0)) continue;
    ctx.fillStyle = mark.kind === "warmup" ? theme.markWarmup : mark.kind === "closed" ? theme.markClosed : theme.markGap;
    ctx.fillRect(x0, area.top, x1 - x0, area.height);
    const label = markLabel(mark, t);
    const w = ctx.measureText(label).width;
    if (label && x1 - x0 > w + 4 * pad && rowEnds[0] <= x0 + pad) {
      const y = top0 + spanLabelInset * scale;
      ctx.fillStyle = theme.scrim;
      ctx.fillRect(x0 + pad, y, w + 2 * pad, row);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(label, x0 + 2 * pad, y + row / 2);
      note(label, x0 + pad, y, w + 2 * pad, row);
      if (spanLabelInset === 0) rowEnds[0] = x0 + w + 4 * pad;
    }
  }

  // Point marks: a line across the plot, then a flag or an icon with its label at the top. Each label takes the
  // first row where it clears every label already placed; with no such row it keeps only its icon, and with no
  // room even for that it is left out (the line is still drawn and the card of the cursor names it).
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
    const fullLabel = markLabel(mark, t);
    const marker = (injection ? theme.flagWidth : theme.iconSize) * scale;
    const fit = (text: string): { start: number; boxW: number; r: number } | null => {
      const boxW = marker + (text ? pad + ctx.measureText(text).width : 0) + 2 * pad;
      const start = Math.max(area.left, Math.min(x, labelRight - boxW));
      // A label wider than the plot (a long rule name over a narrow chart) does not fit in any row.
      if (start + boxW > labelRight + 0.5) return null;
      const r = rowEnds.findIndex((end) => end <= start);
      return r < 0 ? null : { start, boxW, r };
    };
    let label = fullLabel;
    let placed = fit(label);
    if (!placed && label) {
      label = "";
      placed = fit(label);
    }
    if (!placed) continue;
    const { start, boxW, r } = placed;
    rowEnds[r] = start + boxW + pad;
    const y = top0 + r * (row + pad);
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
  // The session paused: a line in the accent at the instant it stopped, with «detenido en …» beside it at the
  // top, on its own plate (design: «Estado · Transporte en pausa»).
  const app = useApp.getState();
  if (app.status === "paused" && app.store) {
    const stopNs = app.store.timeNs;
    const x = Math.round(xOf(stopNs));
    if (x >= area.left - 1 && x <= right + 1) {
      const width = Math.max(1, Math.round(1.5 * theme.hairline * scale));
      ctx.fillStyle = theme.accent;
      ctx.fillRect(Math.min(x, right - width), area.top, width, area.height);
      const text = t("marks.pausedAt", { clock: useI18n.getState().fmt.clock(stopNs, 1) });
      const boxW = ctx.measureText(text).width + 2 * pad;
      const start = Math.max(area.left, x - pad - boxW);
      // The first row free at that place, so that it does not cover the warm-up or a mark's label.
      // In a short plot with every row taken it goes one row lower, while the plot has room for it.
      const free = rowEnds.findIndex((end) => end <= start);
      const below = top0 + rowCount * (row + pad);
      const y = free >= 0 ? top0 + free * (row + pad) : below + row <= area.top + area.height ? below : top0;
      if (start + boxW <= labelRight) {
        ctx.fillStyle = theme.surface2;
        ctx.fillRect(start, y, boxW, row);
        ctx.strokeStyle = theme.accent;
        ctx.lineWidth = line;
        ctx.strokeRect(start + line / 2, y + line / 2, boxW - line, row - line);
        ctx.fillStyle = theme.ink1;
        ctx.fillText(text, start + pad, y + row / 2);
        // On its own plate, but it must not hide a label either: it is checked like any other.
        note(text, start, y, boxW, row);
      }
    }
  }
  ctx.restore();
  setCanvasLabels(ctx.canvas as HTMLCanvasElement, "marks", painted);
}

/**
 * A y range for uPlot that keeps a band free of data at the top of the plot for the labels of the marks: the
 * range of the data, padded, and stretched upwards by one row of labels plus `inset()` (a legend laid over the
 * top, in CSS pixels).
 */
export function labelHeadroom(theme: Theme, inset: () => number = () => 0): uPlot.Range.Function {
  return (u, min, max) => {
    if (min == null || max == null || !Number.isFinite(min) || !Number.isFinite(max)) return [min, max];
    const span = max > min ? max - min : Math.max(Math.abs(max) * 1e-6, 1e-9);
    const lo = min - span * 0.05;
    const hi = max + span * 0.05;
    const plotH = u.bbox.height > 0 ? u.bbox.height / (devicePixelRatio || 1) : 0;
    const room = theme.rowHeight + 2 * theme.space2 + inset();
    if (plotH <= room * 2) return [lo, hi];
    return [lo, hi + ((hi - lo) * room) / (plotH - room)];
  };
}

/**
 * How far below the top of `plot` (CSS pixels) the legends laid over the top of its panel reach, so point
 * labels can start below them. 0 without such a legend.
 */
export function topLegendInset(plot: Element, selector = ".ml-legend--top, .u-legend"): number {
  const body = plot.closest(".ml-panel__body");
  if (!body) return 0;
  const top = plot.getBoundingClientRect().top;
  let inset = 0;
  for (const legend of body.querySelectorAll(selector)) {
    const box = legend.getBoundingClientRect();
    if (box.height === 0 || box.top - top > box.height) continue;
    inset = Math.max(inset, box.bottom - top);
  }
  return inset;
}

/** Calls `onChange` whenever the marks change; returns the function that stops it. */
export function watchMarks(onChange: () => void): () => void {
  const stopMarks = useMarks.subscribe(onChange);
  // Pausing and resuming draw or take away the line of the paused instant.
  const stopApp = useApp.subscribe((state, before) => {
    if (state.status !== before.status) onChange();
  });
  return () => {
    stopMarks();
    stopApp();
  };
}
