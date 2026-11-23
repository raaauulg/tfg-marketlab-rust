// The chart of a study: the outputs of one view over the last minutes, on one value axis, with the
// thresholds of the alert rules that read them and the marks of the session (warm-up, gaps, alerts).

import { marksInWindow, useMarks } from "../../core/marks";
import type { Formatters, Translate } from "../../i18n";
import { drawTimeMarks } from "../../panels/shared/marks";
import { renderFlags, type PanelRenderer } from "../../panels/shared/renderer";
import { chartPadding, cursor, streamData, timeAxis, uPlot, valueAxis } from "../../panels/shared/uplot";
import { canvasFont, readTheme, type Theme } from "../../ui";
import { useAlertRules } from "../../alerts/store";
import type { AlertEngine } from "../../alerts/engine";
import type { StudyRun } from "../run";
import { paramsKey, presetParams, type StudyOutputDef } from "../types";
import { outputLabel, valueText } from "./format";

/** A horizontal threshold line: the value and its label. */
interface ThresholdLine {
  value: number;
  label: string;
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
        hooks: { draw: [(u) => this.drawOverlay(u)] },
      },
      [[], ...outputs.map(() => [])],
      this.host,
    );
    this.dirty = true;
  }

  /** Marks of the session and threshold lines, drawn over the plot area after the series. */
  private drawOverlay(u: uPlot): void {
    const { theme, run } = this;
    const ctx = u.ctx;
    const ratio = uPlot.pxRatio;
    const { left, top, width, height } = u.bbox;
    const xMin = u.scales.x.min ?? 0;
    const xMax = u.scales.x.max ?? 0;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, width, height);
    ctx.clip();

    ctx.font = canvasFont(theme, theme.textSm * ratio);
    ctx.textBaseline = "bottom";
    ctx.textAlign = "left";
    // Labels go above their line; one that would collide with the label above it goes below its line.
    const placed: Array<{ top: number; bottom: number }> = [];
    const lines = this.thresholds
      .map((line) => ({ line, y: Math.round(u.valToPos(line.value, "y", true)) + 0.5 }))
      .filter(({ y }) => y >= top && y <= top + height)
      .sort((a, b) => a.y - b.y);
    const th = theme.textSm * ratio * 1.3;
    const gap = theme.space1 * ratio;
    for (const { line, y } of lines) {
      ctx.strokeStyle = theme.ink3;
      ctx.lineWidth = theme.hairline * ratio;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(left + width, y);
      ctx.stroke();
      // The label sits on a scrim so that a dense series does not hide it.
      const tx = left + theme.space3 * ratio;
      let ty = y - gap;
      if (placed.some((box) => ty > box.top && ty - th < box.bottom)) ty = y + gap + th;
      const tw = ctx.measureText(line.label).width;
      ctx.fillStyle = theme.scrim;
      ctx.fillRect(tx - gap, ty - th, tw + 2 * gap, th);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(line.label, tx, ty);
      placed.push({ top: ty - th, bottom: ty });
    }

    ctx.restore();

    // The marks of the session (warm-up, gaps, alerts) are drawn as in every other time chart.
    const marks = marksInWindow(useMarks.getState().marks, xMin * 1e9, xMax * 1e9, run.source.feed);
    drawTimeMarks(ctx, theme, marks, (ns) => u.valToPos(ns / 1e9, "x", true), { left, top, width, height }, this.t, ratio);
  }
}
