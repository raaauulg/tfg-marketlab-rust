// The numbers of the latency panel: quantiles from the half-octave bins of the protocol, and where a latency
// falls on the panel's logarithmic scale (10 µs to 1 s). Pure functions, tested without a page.

import { LATENCY_BINS, latencyBinFloorNs } from "../../core/protocol";

/** Ends of the scale, in ns: 10 µs and 1 s (five decades). */
export const SCALE_MIN_NS = 1e4;
export const SCALE_MAX_NS = 1e9;
const DECADES = Math.log10(SCALE_MAX_NS / SCALE_MIN_NS);

/** The direction the panel calls "entry" (requests reaching the exchange) is `dir` 1 of the protocol. */
export const DIRECTION_ENTRY = 1;
/** "Exit" (market data and reports reaching the agent) is `dir` 0 of the protocol. */
export const DIRECTION_EXIT = 0;

/** Position of a latency on the scale, from 0 (10 µs or less) to 1 (1 s or more). */
export function scalePosition(ns: number): number {
  if (!(ns > SCALE_MIN_NS)) return 0;
  if (ns >= SCALE_MAX_NS) return 1;
  return Math.log10(ns / SCALE_MIN_NS) / DECADES;
}

/** Edges of a bin, in ns: `[2^((b−1)/2), 2^(b/2))` for b ≥ 1; bin 0 holds 0 ns exactly. */
export function binEdges(bin: number): [number, number] {
  if (bin <= 0) return [0, 0];
  return [latencyBinFloorNs(bin), latencyBinFloorNs(bin + 1)];
}

/**
 * Quantile `q` of a histogram of half-octave bins, in ns: the bin that holds it is found exactly and the
 * value is interpolated linearly inside that bin. NaN without samples. (The same rule as
 * `LatencyHistograms.quantileNs` of the agent store.)
 */
export function quantileFromBins(bins: ArrayLike<number>, q: number): number {
  let n = 0;
  for (let i = 0; i < bins.length; i++) n += bins[i];
  if (n === 0) return Number.NaN;
  const target = Math.min(1, Math.max(0, q)) * n;
  let seen = 0;
  for (let bin = 0; bin < bins.length; bin++) {
    const c = bins[bin];
    if (c === 0) continue;
    if (seen + c >= target) {
      if (bin === 0) return 0;
      const [lo, hi] = binEdges(bin);
      return lo + (hi - lo) * Math.min(1, Math.max(0, (target - seen) / c));
    }
    seen += c;
  }
  return latencyBinFloorNs(LATENCY_BINS);
}

export interface HistogramBar {
  /** Left and right ends on the scale, in [0, 1]. */
  from: number;
  to: number;
  /** Height as a share of the fullest bin of the row, in (0, 1]. */
  height: number;
}

export interface LatencyRow {
  count: number;
  medianNs: number;
  p99Ns: number;
  bars: HistogramBar[];
}

/**
 * Everything a row of the panel shows: the number of samples, the median and the 99th percentile, and one
 * bar per non-empty bin (bins beyond the ends of the scale pile up on the end).
 */
export function latencyRow(bins: ArrayLike<number>): LatencyRow {
  let count = 0;
  let fullest = 0;
  for (let i = 0; i < bins.length; i++) {
    count += bins[i];
    fullest = Math.max(fullest, bins[i]);
  }
  const bars: HistogramBar[] = [];
  if (count > 0) {
    for (let bin = 0; bin < bins.length; bin++) {
      const c = bins[bin];
      if (c === 0) continue;
      const [lo, hi] = binEdges(bin);
      const from = scalePosition(lo);
      const to = scalePosition(hi);
      bars.push({ from, to: Math.max(to, from), height: c / fullest });
    }
  }
  return { count, medianNs: quantileFromBins(bins, 0.5), p99Ns: quantileFromBins(bins, 0.99), bars };
}
