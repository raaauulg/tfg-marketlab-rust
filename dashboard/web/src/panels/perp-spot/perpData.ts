// The numbers of the perpetual vs spot panel.
//
// V, the fundamental value of the model, is the replayed perpetual brought to the level of the spot:
// V = reference − basis, with the basis (`ref_base_ticks` of the feed) in ticks. The panel shows how far V is
// from the spot mid, (V − mid) / mid × 10⁴ basis points: positive when the perpetual (at spot level) is above
// the spot. When the feed does not give the basis, it is estimated as the mean of (reference − mid) over the
// session so far, and the panel says so: with an estimated basis the series is centred on its own mean, so a
// constant offset between spot and V cannot be seen.

import type { FeedStore } from "../../core/store";

/** Basis points of (V − mid) for one quantum; NaN when a side is missing. */
export function basisBp(refOffset: number, midOffset: number, priceBase: number, basisTicks: number): number {
  if (!(refOffset === refOffset) || !(midOffset === midOffset)) return Number.NaN;
  const mid = priceBase + midOffset;
  if (!(mid > 0)) return Number.NaN;
  return ((refOffset - basisTicks - midOffset) / mid) * 1e4;
}

/**
 * The instant of the first reference print the store holds, in ns: before it the store carries the mid in
 * place of the reference, so no basis exists. -Infinity when the earliest prints have already been dropped
 * (then every quantum held comes after one), +Infinity before the first print.
 */
export function firstReferenceNs(store: FeedStore): number {
  const refs = store.refs;
  if (refs.count === 0) return Number.POSITIVE_INFINITY;
  if (refs.first > 0) return Number.NEGATIVE_INFINITY;
  return refs.ts[0];
}

/** Running mean of (reference − mid) in ticks over the quanta that follow the first reference print. */
export class BasisEstimator {
  private sum = 0;
  private n = 0;
  /** Next touch index (since the store started) to take in. */
  private next = 0;

  /** Takes in the quanta received since the last call; returns the estimate (NaN without data). */
  update(store: FeedStore): number {
    const touch = store.touch;
    if (this.next > touch.t.total) this.reset();
    const firstRef = firstReferenceNs(store);
    const from = Math.max(this.next, touch.t.first);
    for (let i = from; i < touch.t.total; i++) {
      // A quantum ends at `t`; a print stamped before that end is already in its reference value.
      if (touch.t.at(i) * 1e9 <= firstRef) continue;
      const ref = touch.ref.at(i);
      const mid = touch.mid.at(i);
      if (ref === ref && mid === mid) {
        this.sum += ref - mid;
        this.n++;
      }
    }
    this.next = touch.t.total;
    return this.value;
  }

  get value(): number {
    return this.n > 0 ? this.sum / this.n : Number.NaN;
  }

  /** Quanta behind the estimate. */
  get samples(): number {
    return this.n;
  }

  reset(): void {
    this.sum = 0;
    this.n = 0;
    this.next = 0;
  }
}

export interface PerpSeries {
  /** End of each quantum, in seconds of session time. */
  t: Float64Array;
  /** (V − mid) in basis points. */
  bp: Float64Array;
  /** Mid and V, in quote units. */
  mid: Float64Array;
  v: Float64Array;
}

/** The last `quanta` quanta of the store as the series the panel draws. */
export function perpSeries(store: FeedStore, quanta: number, basisTicks: number): PerpSeries {
  const touch = store.touch;
  const t = touch.t.tail(quanta);
  const refs = touch.ref.tail(quanta);
  const mids = touch.mid.tail(quanta);
  const n = t.length;
  const out: PerpSeries = { t: Float64Array.from(t), bp: new Float64Array(n), mid: new Float64Array(n), v: new Float64Array(n) };
  const firstRef = firstReferenceNs(store);
  const base = store.feed.price_base;
  const tick = store.feed.tick_size;
  for (let i = 0; i < n; i++) {
    const mid = mids[i];
    out.mid[i] = mid === mid ? (base + mid) * tick : Number.NaN;
    if (t[i] * 1e9 <= firstRef || !(basisTicks === basisTicks)) {
      out.bp[i] = Number.NaN;
      out.v[i] = Number.NaN;
      continue;
    }
    out.bp[i] = basisBp(refs[i], mid, base, basisTicks);
    out.v[i] = refs[i] === refs[i] ? (base + refs[i] - basisTicks) * tick : Number.NaN;
  }
  return out;
}

/** Mean of the finite values of a series (NaN when there is none). */
export function finiteMean(values: ArrayLike<number>): number {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (Number.isFinite(value)) {
      sum += value;
      n++;
    }
  }
  return n > 0 ? sum / n : Number.NaN;
}
