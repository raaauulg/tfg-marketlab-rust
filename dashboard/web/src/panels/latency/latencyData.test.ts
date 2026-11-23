import { describe, expect, it } from "vitest";
import { LatencyHistograms } from "../../core/agents";
import { LATENCY_BINS, latencyBin } from "../../core/protocol";
import { binEdges, latencyRow, quantileFromBins, scalePosition } from "./latencyData";

function bins(entries: Array<[number, number]>): Float64Array {
  const out = new Float64Array(LATENCY_BINS);
  for (const [bin, count] of entries) out[bin] = count;
  return out;
}

describe("latency", () => {
  it("has half-octave bins", () => {
    expect(binEdges(0)).toEqual([0, 0]);
    expect(binEdges(1)).toEqual([1, Math.SQRT2]);
    const [lo, hi] = binEdges(21);
    expect(lo).toBe(1024);
    expect(hi).toBeCloseTo(1024 * Math.SQRT2, 9);
    // A value falls in the bin whose edges hold it.
    for (const ns of [1, 7, 150, 1e4, 2.2e6, 1.5e8]) {
      const [a, b] = binEdges(latencyBin(ns));
      expect(ns).toBeGreaterThanOrEqual(a);
      expect(ns).toBeLessThan(b);
    }
  });

  it("takes quantiles from the bins as by hand", () => {
    // Two samples in [1024, 1448) and two in [2048, 2896).
    const h = bins([
      [21, 2],
      [23, 2],
    ]);
    // The median is the second sample: the top of the first bin.
    expect(quantileFromBins(h, 0.5)).toBeCloseTo(1024 * Math.SQRT2, 6);
    // p99: 3.96 samples, 1.96 of the 2 in the second bin.
    expect(quantileFromBins(h, 0.99)).toBeCloseTo(2048 + 2048 * (Math.SQRT2 - 1) * (1.96 / 2), 6);
    expect(quantileFromBins(h, 0)).toBe(1024);
    expect(quantileFromBins(bins([]), 0.5)).toBeNaN();
    expect(quantileFromBins(bins([[0, 5]]), 0.5)).toBe(0);
  });

  it("agrees with the quantiles of the agent store", () => {
    const histograms = new LatencyHistograms(2, 10);
    const samples = [3e4, 2e5, 2.1e5, 2.4e5, 1.9e6, 2e6, 2.2e6, 5e7, 1.5e8, 1.6e8];
    const rows = new Map<number, number>();
    for (const ns of samples) rows.set(latencyBin(ns), (rows.get(latencyBin(ns)) ?? 0) + 1);
    const keys = [...rows.keys()];
    histograms.add({ g: new Uint8Array(keys.length).fill(1), dir: new Uint8Array(keys.length).fill(1), bin: Uint8Array.from(keys), c: Uint32Array.from(keys, (key) => rows.get(key)!) });
    const h = histograms.histogram(1, 1);
    for (const q of [0.1, 0.5, 0.9, 0.99]) expect(quantileFromBins(h, q)).toBeCloseTo(histograms.quantileNs(1, 1, q), 9);
    // The median of the half-octave bins lands within a bin of the true median.
    const median = quantileFromBins(h, 0.5);
    expect(median).toBeGreaterThan(2.4e5 / Math.SQRT2);
    expect(median).toBeLessThan(1.9e6 * Math.SQRT2);
  });

  it("places latencies on a logarithmic scale from 10 µs to 1 s", () => {
    expect(scalePosition(1e4)).toBe(0);
    expect(scalePosition(5e3)).toBe(0);
    expect(scalePosition(1e5)).toBeCloseTo(0.2, 12);
    expect(scalePosition(1e6)).toBeCloseTo(0.4, 12);
    expect(scalePosition(1e8)).toBeCloseTo(0.8, 12);
    expect(scalePosition(1e9)).toBe(1);
    expect(scalePosition(3e9)).toBe(1);
  });

  it("describes a row: count, median, p99 and one bar per bin scaled to the fullest", () => {
    const row = latencyRow(
      bins([
        [21, 2],
        [23, 4],
      ]),
    );
    expect(row.count).toBe(6);
    expect(row.bars).toHaveLength(2);
    expect(row.bars[1].height).toBe(1);
    expect(row.bars[0].height).toBe(0.5);
    // Bins below the scale pile up at its left end.
    expect(row.bars[0].from).toBe(0);
    expect(row.medianNs).toBeGreaterThan(2048);
    expect(latencyRow(bins([])).bars).toHaveLength(0);
  });
});
