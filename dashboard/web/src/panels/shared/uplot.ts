// What the uPlot panels share: axes, cursor and legend in the look of the terminal.

import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { canvasFont, type Theme } from "../../ui";
import "./uplot.css";

export { uPlot };

/** Horizontal axis in session time; values are seconds. */
export function timeAxis(theme: Theme, format: (seconds: number) => string): uPlot.Axis {
  return {
    scale: "x",
    stroke: theme.ink3,
    font: canvasFont(theme),
    size: theme.axisHeight + theme.space1,
    gap: theme.space2,
    space: theme.axisWidth + theme.space5,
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
