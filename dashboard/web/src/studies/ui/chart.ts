// The chart of a study: the outputs of one view over the last minutes, on one value axis, with the
// thresholds of the alert rules that read them and the marks of the session (warm-up, gaps, alerts).

import { marksInWindow, useMarks, type MarkSeverity, type TimeMark } from "../../core/marks";
import type { Formatters, Translate } from "../../i18n";
import { canvasLabelsEnabled, setCanvasLabels, type CanvasLabel } from "../../panels/shared/canvasLabels";
import { drawStatusIcon, markLabel } from "../../panels/shared/marks";
import { renderFlags, type PanelRenderer } from "../../panels/shared/renderer";
import { chartPadding, cursor, idleLegend, streamData, timeAxis, uPlot, valueAxis } from "../../panels/shared/uplot";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { useAlertRules } from "../../alerts/store";
import type { AlertEngine } from "../../alerts/engine";
import type { StudyRun } from "../run";
import { paramsKey, presetParams, type StudyOutputDef } from "../types";
import { outputLabel, valueText } from "./format";
import { layoutLabels, seriesEnvelope, type Box } from "./labels";

/** A horizontal threshold line: the value and its label. */
interface ThresholdLine {
  value: number;
  label: string;
}

/** Colour of the status of an alert mark (its icon and label say it too). */
function statusColour(theme: Theme, severity: MarkSeverity | undefined): string {
  return severity === "good"
    ? theme.statusGood
    : severity === "serious"
      ? theme.statusSerious
      : severity === "critical"
        ? theme.statusCritical
        : theme.statusWarning;
}

/** A label drawn on the canvas whose full text the pointer can ask for, in CSS pixels of the plot. */
interface Hint {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}

/** How the n-th series of a chart is drawn when it does not belong to a side of the market. */
export type SeriesStyle = "ink" | "ink-2" | "dotted" | "bid" | "ask";

export function seriesStyle(output: StudyOutputDef, index: number): SeriesStyle {
  if (output.side) return output.side;
  return index === 0 ? "ink" : index === 1 ? "ink-2" : "dotted";
}

export class StudyChartRenderer implements PanelRenderer {
  readonly id = "study-chart";

  private readonly run: StudyRun;
  private readonly alerts: AlertEngine;
  private readonly outputs: StudyOutputDef[];
  private readonly indices: number[];
  private theme: Theme;
  private readonly host: HTMLDivElement;
  private chart: uPlot | null = null;
  private t: Translate;
  private fmt: Formatters;
  private spanQuanta: number;
  private width = 0;
  private height = 0;
  private seenVersion = -1;
  private seenMarks: unknown = null;
  private seenRules: unknown = null;
  private dirty = true;
  private thresholds: ThresholdLine[] = [];
  private lastThresholdCheck = 0;
  private hints: Hint[] = [];

  constructor(container: HTMLElement, run: StudyRun, alerts: AlertEngine, outputIds: readonly string[], t: Translate, fmt: Formatters, windowS = 300) {
    this.run = run;
    this.alerts = alerts;
    this.indices = outputIds.map((id) => run.index(id)).filter((i) => i >= 0);
    this.outputs = this.indices.map((i) => run.def.outputs[i]);
    this.t = t;
    this.fmt = fmt;
    this.spanQuanta = Math.max(10, Math.round((windowS * 1e9) / run.source.quantumNs));
    this.theme = readTheme();
    this.host = document.createElement("div");
    this.host.className = "ml-chart";
    container.appendChild(this.host);
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.rebuild();
  }

  setWindowSeconds(seconds: number): void {
    this.spanQuanta = Math.max(10, Math.round((seconds * 1e9) / this.run.source.quantumNs));
    this.dirty = true;
  }

  resize(width: number, height: number): void {
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    if (!this.chart) this.rebuild();
    else this.chart.setSize({ width: this.width, height: this.height });
    this.dirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.rebuild();
  }

  dispose(): void {
    this.chart?.destroy();
    this.chart = null;
    this.host.remove();
  }

  frame(): boolean {
    const chart = this.chart;
    if (!chart) return false;
    const run = this.run;
    const marks = useMarks.getState().marks;
    const rules = useAlertRules.getState().rules;
    const now = performance.now();
    // Percentile thresholds move with the session: look at them again twice a second.
    const thresholdsDue = now - this.lastThresholdCheck > 500;
    if (run.version === this.seenVersion && marks === this.seenMarks && rules === this.seenRules && !this.dirty && !thresholdsDue) {
      return false;
    }
    if (thresholdsDue || rules !== this.seenRules) {
      this.thresholds = this.collectThresholds();
      this.lastThresholdCheck = now;
    }
    this.seenVersion = run.version;
    this.seenMarks = marks;
    this.seenRules = rules;
    this.dirty = false;
    const span = this.spanQuanta;
    const t = run.t.tail(span);
    const spanSeconds = (span * run.source.quantumNs) / 1e9;
    const last = t.length > 0 ? t[t.length - 1] : spanSeconds;
    const data: uPlot.AlignedData = [t, ...this.indices.map((i) => run.series[i].tail(span))];
    streamData(chart, data, last - spanSeconds, last);
    if (renderFlags.forceFinish) chart.ctx.getImageData(0, 0, 1, 1);
    return true;
  }

  /** The thresholds of the enabled rules that compare an output of this chart, with these parameters. */
  private collectThresholds(): ThresholdLine[] {
    const { run, t, fmt } = this;
    const key = paramsKey(run.params);
    const lines: ThresholdLine[] = [];
    for (const rule of useAlertRules.getState().rules) {
      if (!rule.enabled) continue;
      rule.conditions.forEach((condition, c) => {
        if (condition.study !== run.def.id) return;
        const output = this.outputs.find((candidate) => candidate.id === condition.output);
        if (!output) return;
        if (paramsKey(condition.params ?? presetParams(run.def, condition.preset)) !== key) return;
        const value =
          condition.threshold.kind === "absolute" ? condition.threshold.value : (this.alerts.status(rule.id)?.thresholds[c] ?? Number.NaN);
        if (!Number.isFinite(value)) return;
        const name = rule.name ?? (rule.nameKey ? t(rule.nameKey) : rule.id);
        const label = t("study.chart.threshold", { name, value: valueText(fmt, output, value) });
        lines.push({ value, label });
        // |x| > v is drawn on both sides of zero when the output takes both signs.
        if (condition.abs && value > 0 && (output.range?.[0] ?? -1) < 0 && output.unit !== "seconds") lines.push({ value: -value, label });
      });
    }
    return lines;
  }

  private rebuild(): void {
    if (this.width < 2 || this.height < 2) return;
    this.chart?.destroy();
    const { theme, fmt, t, outputs } = this;
    const range = outputs.length > 0 && outputs.every((output) => output.range) ? outputs[0].range : undefined;
    const colour = (style: SeriesStyle): string =>
      style === "bid" ? theme.sideBid : style === "ask" ? theme.sideAsk : style === "ink" ? theme.ink1 : theme.ink2;
    const series: uPlot.Series[] = [
      { label: t("study.chart.time"), value: (_u, value) => (value === null ? "–" : fmt.axisTime(value)) },
      ...outputs.map((output, i): uPlot.Series => {
        const style = seriesStyle(output, i);
        return {
          label: outputLabel(t, output),
          stroke: colour(style),
          width: theme.lineWidth,
          dash: style === "dotted" ? [theme.dotDash, theme.dotGap] : undefined,
          paths: output.event ? uPlot.paths.stepped?.({ align: 1 }) : undefined,
          points: { show: false },
          spanGaps: false,
          value: (_u, value) => (value === null ? "–" : valueText(fmt, output, value)),
        };
      }),
    ];
    this.chart = new uPlot(
      {
        width: this.width,
        height: this.height,
        padding: chartPadding(theme),
        scales: {
          x: { time: false },
          y: {
            range: (_u, min, max) => {
              if (range) return [range[0], range[1]];
              let lo = Number.isFinite(min) ? min : 0;
              let hi = Number.isFinite(max) ? max : 1;
              for (const line of this.thresholds) {
                lo = Math.min(lo, line.value);
                hi = Math.max(hi, line.value);
              }
              if (outputs.every((output) => output.unit === "quote" || output.unit === "seconds" || output.unit === "perTrade")) lo = Math.min(0, lo);
              const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.1 || 1;
              return [lo - pad, hi + pad];
            },
          },
        },
        series,
        axes: [timeAxis(theme, fmt.axisTime), valueAxis(theme, (value) => fmt.compact(value), theme.axisWidthNarrow)],
        cursor: cursor(theme),
        legend: { show: true, live: true },
        plugins: [idleLegend()],
        hooks: { draw: [(u) => this.drawOverlay(u)] },
      },
      [[], ...outputs.map(() => [])],
      this.host,
    );
    // The full text of a mark label under the pointer, as the tooltip of the plot.
    const over = this.chart.over;
    over.addEventListener("mousemove", (event) => {
      const hint = this.hints.find((h) => event.offsetX >= h.x && event.offsetX <= h.x + h.w && event.offsetY >= h.y && event.offsetY <= h.y + h.h);
      const text = hint?.text ?? "";
      if (over.title !== text) over.title = text;
    });
    this.dirty = true;
  }

  /** Marks of the session and threshold lines, drawn over the plot area after the series. */
  private drawOverlay(u: uPlot): void {
    const { theme, run, t } = this;
    const ctx = u.ctx;
    const ratio = uPlot.pxRatio;
    const { left, top, width, height } = u.bbox;
    const area: Box = { x: left, y: top, w: width, h: height };
    const xMin = u.scales.x.min ?? 0;
    const xMax = u.scales.x.max ?? 0;
    const marks = marksInWindow(useMarks.getState().marks, xMin * 1e9, xMax * 1e9, run.source.feed);
    const xOf = (ns: number) => u.valToPos(ns / 1e9, "x", true);
    const line = Math.max(1, Math.round(theme.hairline * ratio));
    const pad = theme.space2 * ratio;
    const icon = theme.iconSize * ratio;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, width, height);
    ctx.clip();
    ctx.font = canvasFont(theme, theme.textSm * ratio);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    // Spans (warm-up, gaps) under everything else; then the lines of the point marks and of the thresholds.
    const points: Array<{ mark: TimeMark; x: number; text: string }> = [];
    for (const mark of marks) {
      if (mark.kind === "warmup" || mark.kind === "gap" || mark.kind === "closed") {
        const x0 = Math.max(left, xOf(mark.tsNs));
        const x1 = Math.min(left + width, xOf(mark.endNs ?? mark.tsNs));
        if (!(x1 > x0)) continue;
        ctx.fillStyle = mark.kind === "warmup" ? theme.markWarmup : mark.kind === "closed" ? theme.markClosed : theme.markGap;
        ctx.fillRect(x0, top, x1 - x0, height);
        continue;
      }
      const x = Math.round(xOf(mark.tsNs));
      if (x < left - 1 || x > left + width + 1) continue;
      const injection = mark.kind === "injection";
      ctx.fillStyle = injection ? theme.markFlag : statusColour(theme, mark.severity);
      ctx.globalAlpha = injection ? 1 : 0.6;
      ctx.fillRect(x, top, line, height);
      if (!injection && mark.endNs !== undefined) {
        const x1 = Math.min(left + width, xOf(mark.endNs));
        if (x1 > x) {
          ctx.globalAlpha = 0.12;
          ctx.fillRect(x, top, x1 - x, height);
        }
      }
      ctx.globalAlpha = 1;
      points.push({ mark, x, text: markLabel(mark, t) });
    }
    const lines = this.thresholds
      .map((threshold) => ({ ...threshold, y: Math.round(u.valToPos(threshold.value, "y", true)) + 0.5 }))
      .filter(({ y }) => y >= top && y <= top + height);
    ctx.strokeStyle = theme.ink3;
    ctx.lineWidth = theme.hairline * ratio;
    for (const { y } of lines) {
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(left + width, y);
      ctx.stroke();
    }

    // Labels: placed without overlaps, off the legend and, where possible, off the series.
    const layout = layoutLabels({
      area,
      obstacles: this.legendBox(u),
      avoid: seriesEnvelope(this.seriesPoints(u), area, 8 * ratio),
      rowHeight: theme.rowHeight * ratio,
      gap: theme.space1 * ratio,
      marks: points.map(({ text }) => ({
        compactWidth: icon + 2 * pad,
        fullWidth: icon + 2 * pad + (text ? pad + ctx.measureText(text).width : 0),
      })).map((sizes, i) => ({ x: points[i].x, ...sizes })),
      thresholds: lines.map(({ label }) => ({ y: 0, width: ctx.measureText(label).width + 2 * pad })).map((sizes, i) => ({ ...sizes, y: lines[i].y })),
    });
    const veil = (box: Box): void => {
      ctx.fillStyle = theme.surface2;
      ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.strokeStyle = theme.border;
      ctx.lineWidth = line;
      ctx.strokeRect(box.x + line / 2, box.y + line / 2, box.w - line, box.h - line);
    };
    this.hints = [];
    const painted: CanvasLabel[] = [];
    const register = (box: Box, text: string): void => {
      if (canvasLabelsEnabled) painted.push({ text, x: box.x / ratio, y: box.y / ratio, width: box.w / ratio, height: box.h / ratio });
    };
    layout.thresholds.forEach((box, i) => {
      if (!box) return;
      // A label that had to move away from its line is tied to it by a dotted leader.
      const y = lines[i].y;
      const edge = box.y > y ? box.y : box.y + box.h;
      if (Math.abs(edge - y) > 2 * theme.space1 * ratio) {
        // At the older end of the label, away from the latest values.
        const x = Math.round(box.x + pad) + 0.5;
        ctx.save();
        ctx.strokeStyle = theme.ink3;
        ctx.lineWidth = line;
        ctx.setLineDash([theme.dotDash * ratio, theme.dotGap * ratio]);
        ctx.beginPath();
        ctx.moveTo(x, edge);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.restore();
      }
      veil(box);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(lines[i].label, box.x + pad, box.y + box.h / 2);
      register(box, lines[i].label);
    });
    layout.marks.forEach(({ box, compact }, i) => {
      if (!box) return;
      const { mark, text } = points[i];
      veil(box);
      const cy = box.y + box.h / 2;
      if (mark.kind === "injection") {
        const fw = theme.flagWidth * ratio;
        const fh = theme.flagHeight * ratio;
        ctx.fillStyle = theme.markFlag;
        ctx.beginPath();
        ctx.moveTo(box.x + pad, cy - fh / 2);
        ctx.lineTo(box.x + pad + fw, cy);
        ctx.lineTo(box.x + pad, cy + fh / 2);
        ctx.closePath();
        ctx.fill();
      } else {
        drawStatusIcon(ctx, theme, mark.severity, box.x + pad + icon / 2, cy, icon);
      }
      if (!compact && text) {
        ctx.fillStyle = theme.ink1;
        ctx.fillText(text, box.x + 2 * pad + icon, cy);
        register(box, text);
      }
      // The whole text of every mark label is shown on hover; that is the only place for an icon without text.
      if (text) this.hints.push({ x: (box.x - left) / ratio, y: (box.y - top) / ratio, w: box.w / ratio, h: box.h / ratio, text });
    });
    ctx.restore();
    // For the overflow checker: the labels painted on this canvas (CSS pixels of the canvas).
    setCanvasLabels(ctx.canvas, "study-chart", painted);
  }

  /** The legend laid over the plot, in canvas pixels; nothing when it is hidden. */
  private legendBox(u: uPlot): Box[] {
    const legend = u.root.querySelector(".u-legend");
    if (!legend) return [];
    const box = legend.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return [];
    const canvas = u.ctx.canvas.getBoundingClientRect();
    const sx = canvas.width > 0 ? u.ctx.canvas.width / canvas.width : 1;
    const sy = canvas.height > 0 ? u.ctx.canvas.height / canvas.height : 1;
    return [{ x: (box.left - canvas.left) * sx, y: (box.top - canvas.top) * sy, w: box.width * sx, h: box.height * sy }];
  }

  /** The points of the series as drawn, in canvas pixels. */
  private seriesPoints(u: uPlot): Array<{ xs: Float64Array; ys: Float64Array }> {
    const xs = u.data[0];
    const n = xs.length;
    const px = new Float64Array(n);
    for (let k = 0; k < n; k++) px[k] = u.valToPos(xs[k], "x", true);
    const out: Array<{ xs: Float64Array; ys: Float64Array }> = [];
    for (let s = 1; s < u.data.length; s++) {
      const values = u.data[s];
      const ys = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        const value = values[k];
        ys[k] = value === null || value === undefined || !Number.isFinite(value) ? Number.NaN : u.valToPos(value, "y", true);
      }
      out.push({ xs: px, ys });
    }
    return out;
  }
}
