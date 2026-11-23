// The impact of what was done to A, measured against its twin B at the same instant (A − B), and the cost of
// an own order. Pure functions over paired series, so they can be checked with series whose answer is known.
//
// Definitions (the help of the «Impacto» panel says the same):
//   Δmid        (mid A − mid B) / mid B, in basis points, at each quantum;
//   spread      spread A − spread B, in ticks, averaged since the event;
//   depth 1 bp  quantity within 1 bp of the mid, A − B, in BTC;
//   recovery    time from the event until |Δmid| falls below the threshold (0.2 bp) and stays below it for
//               5 s; 0 when it never left; not recovered while that has not happened;
//   cost        (average fill price − mid of A at the instant of the order) / that mid, in basis points, with
//               the sign of the order: what a buyer paid above the mid or a seller received below it.

/** Two feeds paired quantum by quantum. Times in ns; prices in absolute ticks; quantities in lots. */
export interface PairedSeries {
  /** End of each quantum, in ns. */
  tNs: ArrayLike<number>;
  midA: ArrayLike<number>;
  midB: ArrayLike<number>;
  spreadA: ArrayLike<number>;
  spreadB: ArrayLike<number>;
  depth1A: ArrayLike<number>;
  depth1B: ArrayLike<number>;
}

export const RECOVERY_THRESHOLD_BP = 0.2;
export const RECOVERY_SUSTAIN_S = 5;

/** Δmid in basis points at every point (NaN where either mid is unknown). */
export function deltaMidBp(series: PairedSeries): Float64Array {
  const n = series.tNs.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = series.midA[i];
    const b = series.midB[i];
    out[i] = Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? ((a - b) / b) * 1e4 : Number.NaN;
  }
  return out;
}

/** A − B of two series, NaN where either is unknown. */
export function difference(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const n = Math.min(a.length, b.length);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = Number.isFinite(a[i]) && Number.isFinite(b[i]) ? a[i] - b[i] : Number.NaN;
  return out;
}

/** Index of the first point at or after an instant (the length when there is none). */
export function indexAt(tNs: ArrayLike<number>, at: number): number {
  let lo = 0;
  let hi = tNs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tNs[mid] < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface Extreme {
  value: number;
  tNs: number;
}

/** The value of largest magnitude (signed) and its instant over `[from, n)`; NaN when nothing is known. */
export function extreme(values: ArrayLike<number>, tNs: ArrayLike<number>, from: number): Extreme {
  let best = Number.NaN;
  let at = Number.NaN;
  for (let i = Math.max(0, from); i < values.length; i++) {
    const v = values[i];
    if (Number.isFinite(v) && !(Math.abs(v) <= Math.abs(best))) {
      best = v;
      at = tNs[i];
    }
  }
  return { value: best, tNs: at };
}

/** The smallest value and its instant over `[from, n)`. */
export function minimum(values: ArrayLike<number>, tNs: ArrayLike<number>, from: number): Extreme {
  let best = Number.NaN;
  let at = Number.NaN;
  for (let i = Math.max(0, from); i < values.length; i++) {
    const v = values[i];
    if (Number.isFinite(v) && !(v >= best)) {
      best = v;
      at = tNs[i];
    }
  }
  return { value: best, tNs: at };
}

/** Mean and largest value over `[from, n)`, ignoring unknown points. */
export function meanAndMax(values: ArrayLike<number>, from: number): { mean: number; max: number } {
  let sum = 0;
  let count = 0;
  let max = Number.NaN;
  for (let i = Math.max(0, from); i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    sum += v;
    count++;
    if (!(v <= max)) max = v;
  }
  return { mean: count > 0 ? sum / count : Number.NaN, max };
}

export type Recovery = { state: "recovered"; seconds: number } | { state: "pending"; sinceSeconds: number } | { state: "unknown" };

/**
 * Recovery time of Δmid after an event at `eventNs` (see the definitions at the top). The series must be in time
 * order; `endNs` is the instant of the latest point.
 */
export function recoveryTime(dMidBp: ArrayLike<number>, tNs: ArrayLike<number>, eventNs: number, thresholdBp = RECOVERY_THRESHOLD_BP, sustainS = RECOVERY_SUSTAIN_S): Recovery {
  const start = indexAt(tNs, eventNs);
  if (start >= tNs.length) return { state: "unknown" };
  const sustainNs = sustainS * 1e9;
  let calmSince = Number.NaN;
  for (let i = start; i < tNs.length; i++) {
    const v = dMidBp[i];
    if (!Number.isFinite(v)) continue;
    if (Math.abs(v) < thresholdBp) {
      if (!(calmSince === calmSince)) calmSince = tNs[i];
      if (tNs[i] - calmSince >= sustainNs) return { state: "recovered", seconds: Math.max(0, (calmSince - eventNs) / 1e9) };
    } else {
      calmSince = Number.NaN;
    }
  }
  return { state: "pending", sinceSeconds: (tNs[tNs.length - 1] - eventNs) / 1e9 };
}

/**
 * The series squeezed into `n` bars: the mean of each stretch, clamped to ±`limit`, as a fraction of `limit`
 * (−1 to 1); NaN for a stretch with nothing known.
 */
export function bars(values: ArrayLike<number>, n: number, limit: number): Float64Array {
  const out = new Float64Array(n).fill(Number.NaN);
  const length = values.length;
  if (length === 0 || !(limit > 0)) return out;
  for (let j = 0; j < n; j++) {
    const from = Math.floor((j * length) / n);
    const to = Math.max(from + 1, Math.floor(((j + 1) * length) / n));
    let sum = 0;
    let count = 0;
    for (let i = from; i < to && i < length; i++) {
      if (Number.isFinite(values[i])) {
        sum += values[i];
        count++;
      }
    }
    if (count > 0) out[j] = Math.max(-1, Math.min(1, sum / count / limit));
  }
  return out;
}

/** A limit for the bars: the largest magnitude, rounded up to 1, 2 or 5 times a power of ten (at least `floor`). */
export function niceLimit(values: ArrayLike<number>, floor: number): number {
  let max = 0;
  for (let i = 0; i < values.length; i++) if (Number.isFinite(values[i])) max = Math.max(max, Math.abs(values[i]));
  max = Math.max(max, floor);
  const base = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 5, 10]) if (step * base >= max - 1e-12) return step * base;
  return 10 * base;
}

/** One fill of the own desk, in wire units. */
export interface Fill {
  tsNs: number;
  side: 1 | -1;
  /** Quantity in lots and price in absolute ticks. */
  lots: number;
  price: number;
}

export interface OrderCost {
  /** Cost in basis points, positive when the order paid (a buyer above the mid, a seller below it). */
  bp: number;
  /** Average price of the fills, in absolute ticks. */
  averagePrice: number;
  /** Quantity filled, in lots. */
  lots: number;
  /** Fills grouped by price level, in the order they were reached: price in absolute ticks, quantity in lots. */
  levels: Array<{ price: number; lots: number }>;
}

/** Cost of an order from its fills, against the mid of A at the instant it was sent (absolute ticks). */
export function orderCost(fills: readonly Fill[], side: 1 | -1, arrivalMid: number): OrderCost | null {
  const own = fills.filter((fill) => fill.side === side && fill.lots > 0);
  if (own.length === 0 || !(arrivalMid > 0)) return null;
  let lots = 0;
  let notional = 0;
  const levels: Array<{ price: number; lots: number }> = [];
  for (const fill of own) {
    lots += fill.lots;
    notional += fill.lots * fill.price;
    const level = levels.find((candidate) => candidate.price === fill.price);
    if (level) level.lots += fill.lots;
    else levels.push({ price: fill.price, lots: fill.lots });
  }
  const averagePrice = notional / lots;
  return { bp: (side * (averagePrice - arrivalMid) * 1e4) / arrivalMid, averagePrice, lots, levels };
}
