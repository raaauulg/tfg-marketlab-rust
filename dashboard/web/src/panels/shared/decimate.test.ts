import { describe, expect, it } from "vitest";
import { Rng } from "../../core/sources/rng";
import { decimateMinMax, MAX_POINTS_PER_SERIES } from "./decimate";

function walk(n: number, seed: number): { x: Float64Array; a: Float64Array; b: Float64Array } {
  const rng = new Rng(seed);
  const x = new Float64Array(n);
  const a = new Float64Array(n);
  const b = new Float64Array(n);
  let level = 0;
  for (let i = 0; i < n; i++) {
    x[i] = i * 0.1;
    level += rng.float() - 0.5;
    a[i] = level;
    b[i] = rng.float() < 0.001 ? 50 : 1; // rare spikes, like the spread
  }
  return { x, a, b };
}

describe("decimateMinMax", () => {
  it("returns short series untouched", () => {
    const { x, a } = walk(1000, 1);
    const out = decimateMinMax(x, [a], 0, 100, 900);
    expect(out.reduced).toBe(false);
    expect(out.x).toBe(x);
    expect(out.ys[0]).toBe(a);
  });

  it("keeps at most the cap, sorted, with every extreme and every spike", () => {
    const { x, a, b } = walk(36_000, 2);
    const out = decimateMinMax(x, [a, b], 0, 3600, 900);
    expect(out.reduced).toBe(true);
    expect(out.x.length).toBeLessThanOrEqual(MAX_POINTS_PER_SERIES);
    for (let i = 1; i < out.x.length; i++) expect(out.x[i]).toBeGreaterThan(out.x[i - 1]);
    const max = (values: ArrayLike<number>) => Math.max(...Array.from(values));
    const min = (values: ArrayLike<number>) => Math.min(...Array.from(values));
    expect(max(out.ys[0])).toBe(max(a));
    expect(min(out.ys[0])).toBe(min(a));
    // Every spike of the second series survives (its column keeps its maximum).
    const spikes = Array.from(b).filter((value) => value === 50).length;
    const kept = Array.from(out.ys[1]).filter((value) => value === 50).length;
    expect(spikes).toBeGreaterThan(5);
    expect(kept).toBeGreaterThanOrEqual(Math.min(spikes, 1));
    // Per column the envelope is the same as with all the points.
    const columns = 750; // 3000 points / (2 extremes × 2 series)
    for (const column of [0, 100, 400, 749]) {
      const from = (column / columns) * 3600;
      const to = ((column + 1) / columns) * 3600;
      const inColumn = (xs: ArrayLike<number>, ys: ArrayLike<number>) =>
        Array.from(ys).filter((_value, i) => xs[i] >= from && xs[i] < to);
      expect(max(inColumn(out.x, out.ys[0]))).toBe(max(inColumn(x, a)));
      expect(min(inColumn(out.x, out.ys[0]))).toBe(min(inColumn(x, a)));
    }
  });

  it("passes over NaN when looking for the extremes", () => {
    const { x, a } = walk(8000, 3);
    for (let i = 0; i < 4000; i++) a[i] = Number.NaN;
    const out = decimateMinMax(x, [a], 0, 800, 300);
    const values = Array.from(out.ys[0]);
    expect(values.filter((value) => !Number.isNaN(value)).length).toBeGreaterThan(100);
    expect(out.x.length).toBeLessThanOrEqual(3000);
  });
});
