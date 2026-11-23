// Reduction per pixel before handing a long series to uPlot, which repaints everything on every `setData`
// and slows down with the number of points (the front-end measurements of H0, §5.3: keep to about 3 000 points
// per series). Within each column of the plot the minimum and the maximum of every series are kept, in the
// order they occur, so the envelope of the line and its spikes look exactly as with all the points.

/** Most points handed to the chart for one series. */
export const MAX_POINTS_PER_SERIES = 3000;

export interface Decimated {
  x: ArrayLike<number>;
  ys: ArrayLike<number>[];
  /** False when the input was short enough and is returned as it is. */
  reduced: boolean;
}

/**
 * Keeps, per column of `[xMin, xMax]`, the samples where each series reaches its minimum and its maximum.
 * `columns` is the width of the plot in pixels; it is lowered so that the result has at most `maxPoints`
 * points. Samples whose value is NaN are passed over when looking for the extremes. `x` must be sorted.
 */
export function decimateMinMax(
  x: ArrayLike<number>,
  ys: readonly ArrayLike<number>[],
  xMin: number,
  xMax: number,
  columns: number,
  maxPoints: number = MAX_POINTS_PER_SERIES,
): Decimated {
  const n = x.length;
  const series = Math.max(1, ys.length);
  if (n <= maxPoints || !(xMax > xMin)) return { x, ys: [...ys], reduced: false };
  const buckets = Math.max(1, Math.min(Math.floor(columns), Math.floor(maxPoints / (2 * series))));
  const scale = buckets / (xMax - xMin);
  const keep = new Uint32Array(Math.min(n, buckets * 2 * series + 2));
  let kept = 0;
  const minAt = new Int32Array(series);
  const maxAt = new Int32Array(series);
  const picked: number[] = [];
  let bucket = -1;

  const flush = (): void => {
    picked.length = 0;
    for (let s = 0; s < series; s++) {
      if (minAt[s] >= 0) picked.push(minAt[s]);
      if (maxAt[s] >= 0 && maxAt[s] !== minAt[s]) picked.push(maxAt[s]);
    }
    picked.sort((a, b) => a - b);
    for (let j = 0; j < picked.length; j++) {
      const index = picked[j];
      if (kept > 0 && keep[kept - 1] === index) continue;
      keep[kept++] = index;
    }
  };

  for (let i = 0; i < n; i++) {
    const b = Math.max(0, Math.min(buckets - 1, Math.floor((x[i] - xMin) * scale)));
    if (b !== bucket) {
      if (bucket >= 0) flush();
      bucket = b;
      minAt.fill(-1);
      maxAt.fill(-1);
    }
    for (let s = 0; s < ys.length; s++) {
      const value = ys[s][i];
      if (value !== value) continue;
      if (minAt[s] < 0 || value < ys[s][minAt[s]]) minAt[s] = i;
      if (maxAt[s] < 0 || value > ys[s][maxAt[s]]) maxAt[s] = i;
    }
    // A column where every series is empty still keeps one sample, so the gap shows.
    if (ys.length === 0 || (i === n - 1 && minAt.every((at) => at < 0))) minAt[0] = i;
  }
  if (bucket >= 0) flush();

  const outX = new Float64Array(kept);
  const outYs = ys.map(() => new Float64Array(kept));
  for (let j = 0; j < kept; j++) {
    const index = keep[j];
    outX[j] = x[index];
    for (let s = 0; s < ys.length; s++) outYs[s][j] = ys[s][index];
  }
  return { x: outX, ys: outYs, reduced: true };
}
