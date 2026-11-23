// Volatility of the mid. Three outputs, all built on log returns of the mid in basis points.
//
//   rv60     realised volatility of the last `windowS` seconds (60 by default), in bp: with r the one-second
//            log return sampled at every quantum, rv60 = sqrt(windowS × mean(r²)) over the window. It is the
//            size of a 60 s move if the one-second returns of the last minute were uncorrelated.
//   ewma     `vol` of the reference pipeline (`xover/features/pipeline.py`, 95-98): the square root of an EWMA
//            (half-life 300 s) of the same r², in bp per square root of a second. It starts at the first r²
//            and counts as warming for one half-life.
//   session  the validation criterion `vol_60s_bps` computed on the session so far: the population standard
//            deviation of the non-overlapping 60 s log returns of the mid, taken at every whole multiple of
//            `windowS` of session time. It needs a few minutes before it means anything (warming until 5 returns).
//
// `rv60` and `ewma` follow the bar clock of the reference: a bar is closed with the mid seen at the previous
// step, so the value at the end of quantum i uses the mids up to the end of quantum i − 1. The mid is carried
// forward while a side of the book is empty, as the reference does.

import type { StudyDefinition } from "../types";

const definition: StudyDefinition = {
  id: "volatility",
  order: 70,
  title: "study.volatility.title",
  short: "study.volatility.short",
  params: [
    { id: "windowS", label: "study.param.windowS", default: 60, min: 10, max: 600, step: 10 },
    { id: "halfLifeS", label: "study.param.halfLifeS", default: 300, min: 30, max: 3600, step: 30 },
  ],
  presets: [{ id: "default", label: "study.preset.default", params: { windowS: 60, halfLifeS: 300 } }],
  outputs: [
    { id: "rv60", label: "study.volatility.out.rv60", unit: "bp", decimals: 2 },
    { id: "session", label: "study.volatility.out.session", unit: "bp", decimals: 2 },
    { id: "ewma", label: "study.volatility.out.ewma", unit: "bpSqrtS", decimals: 3 },
  ],
  views: [
    { id: "window", label: "study.volatility.view.window", outputs: ["rv60", "session"] },
    { id: "ewma", label: "study.volatility.out.ewma", outputs: ["ewma"] },
  ],
  primary: ["rv60"],
  alerts: [
    {
      id: "vol-high",
      name: "alert.rule.volHigh",
      mode: "all",
      conditions: [{ output: "rv60", abs: false, op: "gt", threshold: { kind: "percentile", p: 95 } }],
      sustainS: 5,
      cooldownS: 120,
      severity: "warning",
      enabled: false,
      published: false,
    },
  ],
  create(params, source) {
    const dt = source.quantumNs / 1e9;
    const { priceBase } = source;
    const lag = Math.max(1, Math.round(1 / dt));
    const window = Math.max(1, Math.round(params.windowS / dt));
    const alpha = 1 - 2 ** (-dt / params.halfLifeS);
    const warmBars = Math.max(1, Math.round(params.halfLifeS / dt));
    const windowNs = Math.round(params.windowS * 1e9);
    /** Mid at the close of the last `lag + 1` bars, in absolute ticks. */
    const mids = new Float64Array(lag + 1).fill(Number.NaN);
    /** Squared one-second returns of the last `window` bars; NaN where there was none. */
    const squares = new Float64Array(window).fill(Number.NaN);
    let bars = 0;
    let variance = Number.NaN;
    let sum = 0;
    let count = 0;
    let pending = Number.NaN;
    let hasPending = false;
    // Session statistic.
    let boundaryMid = Number.NaN;
    let n = 0;
    let total = 0;
    let totalSquares = 0;
    return {
      update(input, values, progress) {
        // Close a bar with the mid of the previous quantum (none before the first one).
        const mid = hasPending ? pending : Number.NaN;
        mids[bars % (lag + 1)] = mid;
        bars++;
        let square = Number.NaN;
        if (bars > lag) {
          const before = mids[(bars - 1 - lag) % (lag + 1)];
          if (before === before && mid === mid) {
            const r = 1e4 * Math.log(mid / before);
            square = r * r;
            variance = variance !== variance ? square : variance + alpha * (square - variance);
          }
        }
        const slot = (bars - 1) % window;
        const leaving = squares[slot];
        if (leaving === leaving) {
          sum -= leaving;
          count--;
        }
        squares[slot] = square;
        if (square === square) {
          sum += square;
          count++;
        }
        if (slot === 0) {
          // Once per turn of the ring the running sum is rebuilt, so rounding error cannot build up.
          sum = 0;
          for (let i = 0; i < window; i++) if (squares[i] === squares[i]) sum += squares[i];
        }
        hasPending = true;
        pending = input.mid === input.mid ? priceBase + input.mid : Number.NaN;

        if (input.endNs % windowNs === 0 && pending === pending) {
          if (boundaryMid === boundaryMid) {
            const r = 1e4 * Math.log(pending / boundaryMid);
            n++;
            total += r;
            totalSquares += r * r;
          }
          boundaryMid = pending;
        }

        values[0] = count > 0 ? Math.sqrt(params.windowS * Math.max(0, sum / count)) : Number.NaN;
        const mean = n > 0 ? total / n : 0;
        values[1] = n >= 2 ? Math.sqrt(Math.max(0, totalSquares / n - mean * mean)) : Number.NaN;
        values[2] = variance === variance ? Math.sqrt(variance) : Number.NaN;
        // Bar 0 has no mid, so the first return is the one of bar `lag + 1`.
        progress[0] = Math.min(1, Math.max(0, bars - lag - 1) / window);
        progress[1] = Math.min(1, n / 5);
        progress[2] = Math.min(1, bars / warmBars);
      },
    };
  },
};

export default definition;
