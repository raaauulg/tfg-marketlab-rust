// Percentiles of the session's own values of an output, for thresholds that have no published figure.
//
// The value is sampled once per second of session time (the first quantum that ends in a new second), only
// while it is defined, as the feature diagnostics of the reference pipeline do (`pipeline.py`, 194-209). The
// percentile p of n sorted samples f is f[min(n − 1, ⌊p/100 · n⌋)], the same quantile as those diagnostics.
// It is undefined until `minSamples` samples exist. At most `maxSamples` are kept (a day of session time by
// default): past that, each new sample lets go of the oldest, and the percentile is that of the latest day.

export const PERCENTILE_MIN_SAMPLES = 60;
export const PERCENTILE_MAX_SAMPLES = 86_400;

export class SessionPercentile {
  private sorted: Float64Array;
  private n = 0;
  private second = -1;
  /** The samples in order of arrival, a ring of `maxSamples`, to know which one is the oldest. */
  private arrivals: Float64Array;
  private head = 0;

  constructor(
    readonly minSamples = PERCENTILE_MIN_SAMPLES,
    initialCapacity = 1024,
    readonly maxSamples = PERCENTILE_MAX_SAMPLES,
  ) {
    this.sorted = new Float64Array(Math.min(initialCapacity, maxSamples));
    this.arrivals = new Float64Array(Math.min(initialCapacity, maxSamples));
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
    if (this.n === this.maxSamples) this.dropOldest();
    if (this.n === this.sorted.length) {
      const size = Math.min(this.sorted.length * 2, this.maxSamples);
      const grown = new Float64Array(size);
      grown.set(this.sorted);
      this.sorted = grown;
      // While it grows the ring has not wrapped yet: the arrivals are in order from 0.
      const arrived = new Float64Array(size);
      arrived.set(this.arrivals);
      this.arrivals = arrived;
    }
    this.arrivals[(this.head + this.n) % this.arrivals.length] = value;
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
    this.head = 0;
  }

  /** Lets go of the oldest sample (the ring is full: its length is `maxSamples`). */
  private dropOldest(): void {
    const oldest = this.arrivals[this.head];
    this.head = (this.head + 1) % this.arrivals.length;
    // Any one of the equal values will do: they are the same number.
    let lo = 0;
    let hi = this.n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.sorted[mid] < oldest) lo = mid + 1;
      else hi = mid;
    }
    this.sorted.copyWithin(lo, lo + 1, this.n);
    this.n--;
  }
}
