// What the uPlot panels share: axes, cursor and legend in the look of the terminal.

import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { canvasFont, type Theme } from "../../ui";
import { canvasLabelsEnabled, setCanvasLabels, type CanvasLabel } from "./canvasLabels";
import "./uplot.css";

export { uPlot };

/** Steps of the time axis, in seconds. */
const TIME_INCREMENTS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14_400, 21_600, 43_200, 86_400];

/**
 * Without a cursor the legend only names the series: no values (they would be dashes), no colon and no row
 * for the time. The class `ml-legend-idle` on the root of the chart says so to the style sheet.
 */
export function idleLegend(): uPlot.Plugin {
  const update = (chart: uPlot): void => {
    chart.root.classList.toggle("ml-legend-idle", chart.cursor.idx == null);
  };
  return { hooks: { ready: [update], setCursor: [update] } };
}

/** What uPlot keeps of an axis after laying it out (not part of its typed interface). */
interface LaidOutAxis {
  side?: number;
  scale?: string;
  font?: [string, number];
  gap?: number;
  ticks?: { show?: boolean; size?: number };
  _pos?: number;
  _splits?: number[];
  _values?: Array<string | number | null>;
}

/**
 * Registers the tick labels uPlot paints (see `canvasLabels.ts`), so the overflow checker sees them under a
 * legend or a mark. Only the bottom and the right axes, the two these charts use.
 */
export function axisLabelRegistry(): uPlot.Plugin {
  const register = (chart: uPlot): void => {
    if (!canvasLabelsEnabled) return;
    const ctx = chart.ctx;
    const dpr = devicePixelRatio || 1;
    const left = chart.bbox.left / dpr;
    const top = chart.bbox.top / dpr;
    const labels: CanvasLabel[] = [];
    ctx.save();
    for (const axis of chart.axes as LaidOutAxis[]) {
      if (!axis._splits || !axis._values || axis._pos === undefined || !axis.font) continue;
      const font = axis.font[0];
      const height = axis.font[1] / dpr;
      ctx.font = font;
      const offset = (axis.ticks?.show === false ? 0 : (axis.ticks?.size ?? 0)) + (axis.gap ?? 0);
      axis._splits.forEach((split, i) => {
        const value = axis._values?.[i];
        if (value === null || value === undefined || value === "") return;
        const text = String(value);
        const width = ctx.measureText(text).width / dpr;
        const scale = axis.scale ?? "x";
        const at = chart.valToPos(split, scale);
        if (axis.side === 2) labels.push({ text, x: left + at - width / 2, y: axis._pos! + offset, width, height });
        else if (axis.side === 1) labels.push({ text, x: axis._pos! + offset, y: top + at - height / 2, width, height });
      });
    }
    ctx.restore();
    setCanvasLabels(ctx.canvas, "uplot.axes", labels);
  };
  return { hooks: { draw: [register] } };
}

/** Horizontal axis in session time; values are seconds. */
export function timeAxis(theme: Theme, format: (seconds: number) => string): uPlot.Axis {
  return {
    scale: "x",
    stroke: theme.ink3,
    font: canvasFont(theme),
    size: theme.axisHeight + theme.space1,
    gap: theme.space2,
    space: theme.axisWidth + theme.space5,
    // Whole seconds only: the labels show seconds, so a finer step would print the same label twice.
    incrs: TIME_INCREMENTS,
    grid: { stroke: theme.grid, width: theme.hairline },
    ticks: { stroke: theme.axis, width: theme.hairline, size: theme.tickSize },
    values: (_u, splits) => splits.map(format),
  };
}

/** Vertical axis on the right, where the latest values are. */
export function valueAxis(theme: Theme, format: (value: number) => string, size: number = theme.axisWidth): uPlot.Axis {
  return {
    scale: "y",
    side: 1,
    stroke: theme.ink3,
    font: canvasFont(theme),
    size,
    gap: theme.space3,
    space: 2 * theme.rowHeight,
    grid: { stroke: theme.grid, width: theme.hairline },
    ticks: { stroke: theme.axis, width: theme.hairline, size: theme.tickSize },
    values: (_u, splits) => splits.map(format),
  };
}

/** Crosshair that snaps to the nearest sample; no drag-to-zoom, the window is driven by the stream. */
export function cursor(theme: Theme): uPlot.Cursor {
  return {
    x: true,
    y: true,
    points: { size: theme.markerSize, width: theme.ringWidth, stroke: theme.surface1 },
    drag: { x: false, y: false, setScale: false },
  };
}

/** Sets the data and the visible range in one synchronous redraw, so its cost is measured where it happens. */
/** Padding around the plot: room above for the top label and on the left for the first time label. */
export function chartPadding(theme: Theme): [number, number, number, number] {
  return [theme.space4, 0, 0, theme.axisWidth / 4];
}

export function streamData(chart: uPlot, data: uPlot.AlignedData, xMin: number, xMax: number): void {
  chart.batch(() => {
    chart.setData(data, false);
    chart.setScale("x", { min: xMin, max: xMax });
  });
}
