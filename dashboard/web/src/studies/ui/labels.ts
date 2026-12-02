// Placement of the labels drawn on a study chart: the labels of the alert marks along the top and the labels
// of the threshold lines next to their line. A pure function of measured boxes, so it can be tested without a
// canvas: no label leaves the plot area, none overlaps another or a hard obstacle (the legend laid over the
// plot), and threshold labels keep off the series where they can, above all off its latest stretch.
//
// All lengths are in the same units (canvas pixels in the chart, anything in the tests).

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A region labels should rather not cover, such as a stretch of the series; `weight` scales the penalty. */
export interface SoftBox extends Box {
  weight: number;
}

export interface MarkLabelInput {
  /** x of the mark's line. */
  x: number;
  /** Width of the label with its text, and of the icon alone (the text then goes to the tooltip). */
  fullWidth: number;
  compactWidth: number;
}

export interface ThresholdLabelInput {
  /** y of the threshold line. */
  y: number;
  width: number;
}

export interface LabelLayoutInput {
  /** The plot area; every label stays inside it. */
  area: Box;
  /** Boxes no label may touch (the legend). */
  obstacles: readonly Box[];
  /** Boxes labels should avoid (the series). */
  avoid: readonly SoftBox[];
  /** Height of every label. */
  rowHeight: number;
  /** Minimum clear space between two labels, and between a label and an obstacle or the edge of the area. */
  gap: number;
  marks: readonly MarkLabelInput[];
  thresholds: readonly ThresholdLabelInput[];
  /** Share of the area's height, from the top, the mark labels may use (half by default). */
  markBand?: number;
}

export interface PlacedMark {
  /** Where the label goes, or null when there is no room even for the icon. */
  box: Box | null;
  /** True when only the icon is drawn. */
  compact: boolean;
}

export interface LabelLayout {
  marks: PlacedMark[];
  /** Where each threshold label goes, or null when there is no room (the line is still drawn). */
  thresholds: Array<Box | null>;
}

/** How many icon widths an icon without its text may slide away from its line. */
const SLIDE = 4;
/** Rows, from the top, where a mark label may keep its text. */
const FULL_ROWS = 3;
/** Cost of covering the series, per unit of area, against moving one row away from the line (half a row). */
const SERIES_PENALTY = 20;

/** Whether two boxes come closer than `gap` to each other. */
export function tooClose(a: Box, b: Box, gap: number): boolean {
  return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

function inside(box: Box, area: Box, gap: number): boolean {
  return box.x >= area.x + gap && box.y >= area.y + gap && box.x + box.w <= area.x + area.w - gap && box.y + box.h <= area.y + area.h - gap;
}

function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Positions of the labels; see the header of the module for the guarantees. */
export function layoutLabels(input: LabelLayoutInput): LabelLayout {
  const { area, obstacles, avoid, rowHeight: h, gap } = input;
  const placed: Box[] = [];
  const free = (box: Box): boolean =>
    inside(box, area, gap) && !placed.some((other) => tooClose(box, other, gap)) && !obstacles.some((other) => tooClose(box, other, gap));

  // Marks: left to right, on the first row where the label fits, to the right of its line or else to its left;
  // with the text when possible, the icon alone otherwise.
  const marks: PlacedMark[] = input.marks.map(() => ({ box: null, compact: false }));
  const bandBottom = area.y + area.h * (input.markBand ?? 0.5);
  const markOrder = input.marks.map((_, i) => i).sort((a, b) => input.marks[a].x - input.marks[b].x);
  for (const i of markOrder) {
    const mark = input.marks[i];
    search: for (const [width, compact] of [
      [mark.fullWidth, false],
      [mark.compactWidth, true],
    ] as const) {
      if (width > area.w - 2 * gap) continue;
      const lo = area.x + gap;
      const hi = area.x + area.w - gap - width;
      const clamp = (x: number) => Math.min(Math.max(x, lo), hi);
      const starts = [clamp(mark.x), clamp(mark.x - width)];
      // The icon alone may also slide a few icons sideways, staying near its line.
      if (compact) for (let m = 1; m <= SLIDE; m++) starts.push(clamp(mark.x + m * (width + gap)), clamp(mark.x - width - m * (width + gap)));
      // With its text a label takes one of the first FULL_ROWS rows; the icon alone, any row of the band.
      const lastY = compact ? bandBottom - h : Math.min(bandBottom - h, area.y + gap + (FULL_ROWS - 1) * (h + gap));
      for (let y = area.y + gap; y <= lastY; y += h + gap) {
        for (const x of starts) {
          const box = { x, y, w: width, h };
          if (free(box)) {
            placed.push(box);
            marks[i] = { box, compact };
            break search;
          }
        }
      }
    }
  }

  // Thresholds: top to bottom, next to their line (above or below, then further away), at the position that
  // covers least of the series.
  const thresholds: Array<Box | null> = input.thresholds.map(() => null);
  const order = input.thresholds.map((_, i) => i).sort((a, b) => input.thresholds[a].y - input.thresholds[b].y);
  for (const i of order) {
    const line = input.thresholds[i];
    const w = line.width;
    if (w > area.w - 2 * gap) continue;
    const lo = area.x + gap;
    const hi = area.x + area.w - gap - w;
    const xs = [hi, lo, lo + (hi - lo) / 3, lo + (2 * (hi - lo)) / 3];
    let best: Box | null = null;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let k = 0; k < 8; k++) {
      // k = 0: touching the line from above or below; then one row further each time.
      const ys = [line.y - gap - h - k * (h + gap), line.y + gap + k * (h + gap)];
      for (const y of ys) {
        for (let j = 0; j < xs.length; j++) {
          const box = { x: xs[j], y, w, h };
          if (!free(box)) continue;
          let cost = k * h * w * 0.5 + j * 0.01;
          for (const soft of avoid) cost += SERIES_PENALTY * soft.weight * overlapArea(box, soft);
          if (cost < bestCost) {
            bestCost = cost;
            best = box;
          }
        }
      }
      // A position that covers nothing of the series, next to the line, is as good as it gets.
      if (best && bestCost < (k + 1) * h * w * 0.5) break;
    }
    if (best) {
      placed.push(best);
      thresholds[i] = best;
    }
  }
  return { marks, thresholds };
}

/**
 * The regions the series occupy: one box per column of `step` width, from the lowest to the highest point
 * drawn in it. The last `tailShare` of the width weighs `tailWeight` times more: the latest values matter most.
 */
export function seriesEnvelope(
  points: ReadonlyArray<{ xs: ArrayLike<number>; ys: ArrayLike<number> }>,
  area: Box,
  step: number,
  tailShare = 0.15,
  tailWeight = 8,
): SoftBox[] {
  const columns = Math.max(1, Math.ceil(area.w / step));
  const lo = new Float64Array(columns).fill(Number.POSITIVE_INFINITY);
  const hi = new Float64Array(columns).fill(Number.NEGATIVE_INFINITY);
  for (const { xs, ys } of points) {
    for (let k = 0; k < xs.length; k++) {
      const x = xs[k];
      const y = ys[k];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      const c = Math.floor((x - area.x) / step);
      if (c < 0 || c >= columns) continue;
      if (y < lo[c]) lo[c] = y;
      if (y > hi[c]) hi[c] = y;
    }
  }
  const boxes: SoftBox[] = [];
  const tailStart = area.x + area.w * (1 - tailShare);
  for (let c = 0; c < columns; c++) {
    if (!(hi[c] >= lo[c])) continue;
    const x = area.x + c * step;
    // A flat stretch still occupies the width of a line.
    boxes.push({ x, y: lo[c] - 1, w: step, h: hi[c] - lo[c] + 2, weight: x >= tailStart ? tailWeight : 1 });
  }
  return boxes;
}
