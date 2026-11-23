// Percentiles of the session's own values of an output, for thresholds that have no published figure.
//
// The value is sampled once per second of session time (the first quantum that ends in a new second), only
// while it is defined, as the feature diagnostics of the reference pipeline do (`pipeline.py`, 194-209). The
// percentile p of n sorted samples f is f[min(n − 1, ⌊p/100 · n⌋)], the same quantile as those diagnostics.
// It is undefined until `minSamples` samples exist.

export const PERCENTILE_MIN_SAMPLES = 60;

export class SessionPercentile {
  private sorted: Float64Array;
  private n = 0;
  private second = -1;

  constructor(
    readonly minSamples = PERCENTILE_MIN_SAMPLES,
    initialCapacity = 1024,
  ) {
    this.sorted = new Float64Array(initialCapacity);
  }

  get count(): number {
    return this.n;
  }

  /** Offers the value at the end of a quantum; it is kept if this is the first quantum of a new second. */
  offer(endNs: number, value: number): void {
    const second = Math.floor(endNs / 1e9);
    if (second === this.second) return;
    if (value !== value) return;
    this.second = second;
    this.insert(value);
  }

  insert(value: number): void {
    if (this.n === this.sorted.length) {
      const grown = new Float64Array(this.sorted.length * 2);
      grown.set(this.sorted);
      this.sorted = grown;
    }
    // Upper bound: equal values keep their arrival order, which does not matter for a quantile.
    let lo = 0;
    let hi = this.n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid] <= value) lo = mid + 1;
      else hi = mid;
    }
    this.sorted.copyWithin(lo + 1, lo, this.n);
    this.sorted[lo] = value;
    this.n++;
  }

  /** Percentile p (0 to 100); NaN until enough samples exist. */
  quantile(p: number): number {
    if (this.n < this.minSamples || this.n === 0) return Number.NaN;
    return this.sorted[Math.min(this.n - 1, Math.floor((p / 100) * this.n))];
  }

  clear(): void {
    this.n = 0;
    this.second = -1;
  }
}
