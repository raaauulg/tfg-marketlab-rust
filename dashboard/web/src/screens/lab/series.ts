// Per-quantum series of a feed that the comparison of A and B needs and the store does not keep: the mid, the
// spread, the reference and the depth within 1 and 5 bp of the mid, indexed by the absolute quantum, so two
// feeds that run in step (A and its twin B) can be paired quantum by quantum.
//
// A recorder follows its store from the moment it is created; what the store already held is taken from its
// touch series (mid, spread, reference), without depth. It records what the stream of its feed showed: when the
// server swaps the world of the feed, the store starts again at the key frame of the new world, and the recorder
// carries on where it was if that frame follows the last quantum it has (the quanta continue across a swap).
//
// Which world those quanta are of is said by `since_q` (protocol §3.1): `alignWorlds` hides A before its
// `since_q` and gives B, before its own, what feed 0 showed then (B was feed 0 until the `respec` or the fork).

import type { FeedStore } from "../../core/store";

/** Quanta kept: one hour at 100 ms. */
export const SERIES_CAPACITY = 36_000;

/** Bands of the depth, in basis points of the mid. */
export const DEPTH_BANDS_BP = [1, 5] as const;

export class FeedSeries {
  readonly store: FeedStore;
  readonly capacity: number;
  /** Mid and reference in absolute ticks, spread in ticks, depth in lots (both sides). NaN where unknown. */
  readonly mid: Float64Array;
  readonly spread: Float64Array;
  readonly ref: Float64Array;
  readonly depth1: Float64Array;
  readonly depth5: Float64Array;
  /** Absolute quantum of the oldest value kept, and one past the newest; equal when empty. */
  firstQ = 0;
  endQ = 0;
  version = 0;
  /** The store started again (a swap): the next quantum continues the series only if it follows `endQ`. */
  private restarted = false;
  /** `since_q` of the feed this series was aligned to, and up to which quantum it took the history of feed 0. */
  aligned = { since: -1, inherited: -1 };
  private readonly stops: Array<() => void>;

  constructor(store: FeedStore, capacity = SERIES_CAPACITY) {
    this.store = store;
    this.capacity = capacity;
    this.mid = new Float64Array(capacity).fill(Number.NaN);
    this.spread = new Float64Array(capacity).fill(Number.NaN);
    this.ref = new Float64Array(capacity).fill(Number.NaN);
    this.depth1 = new Float64Array(capacity).fill(Number.NaN);
    this.depth5 = new Float64Array(capacity).fill(Number.NaN);
    this.backfill();
    this.stops = [store.onQuantum((q) => this.record(q)), store.onReset(() => (this.restarted = true))];
  }

  dispose(): void {
    for (const stop of this.stops) stop();
  }

  /** Slot of an absolute quantum, or -1 when it is not kept. */
  slot(q: number): number {
    return q >= this.firstQ && q < this.endQ ? q % this.capacity : -1;
  }

  private clear(): void {
    this.firstQ = this.endQ = 0;
    this.version++;
  }

  /** Hides the quanta before `q` (they are of another world); the series goes on from where it is. */
  hideBefore(q: number): void {
    if (q <= this.firstQ) return;
    this.firstQ = Math.min(q, this.endQ);
    this.version++;
  }

  /**
   * Takes from `other` the quanta before `toQ` (they replace what this series had there), as far back as `other`
   * and the capacity reach; what this series has from `toQ` on is kept.
   */
  inherit(other: FeedSeries, toQ: number): void {
    // Nothing to take (a feed 0 that starts afresh, its history handed to B with its store).
    if (other.endQ <= other.firstQ || other.firstQ >= toQ) return;
    const own = this.endQ > this.firstQ && this.endQ > toQ;
    const ownFrom = own ? Math.max(this.firstQ, toQ) : toQ;
    const end = own ? this.endQ : toQ;
    const from = Math.max(other.firstQ, end - this.capacity);
    if (from >= toQ) return;
    for (let q = from; q < ownFrom; q++) {
      const s = q % this.capacity;
      const o = q < toQ ? other.slot(q) : -1;
      this.mid[s] = o >= 0 ? other.mid[o] : Number.NaN;
      this.spread[s] = o >= 0 ? other.spread[o] : Number.NaN;
      this.ref[s] = o >= 0 ? other.ref[o] : Number.NaN;
      this.depth1[s] = o >= 0 ? other.depth1[o] : Number.NaN;
      this.depth5[s] = o >= 0 ? other.depth5[o] : Number.NaN;
    }
    this.firstQ = from;
    this.endQ = end;
    this.version++;
  }

  private place(q: number): number {
    if (this.restarted) {
      this.restarted = false;
      if (q !== this.endQ) this.clear();
    }
    if (this.endQ === this.firstQ || q < this.firstQ || q > this.endQ) {
      // Empty, or a jump: start again at this quantum.
      this.firstQ = q;
      this.endQ = q + 1;
    } else if (q === this.endQ) {
      this.endQ = q + 1;
      if (this.endQ - this.firstQ > this.capacity) this.firstQ = this.endQ - this.capacity;
    }
    return q % this.capacity;
  }

  /** Takes the touch series the store already holds (no depth: the book of the past is not kept). */
  private backfill(): void {
    const store = this.store;
    const touch = store.touch;
    const total = touch.t.total;
    if (total === 0 || store.nextQ < 0) return;
    const from = Math.max(touch.t.first, total - this.capacity);
    const lastQ = store.nextQ - 1;
    for (let i = from; i < total; i++) {
      const q = lastQ - (total - 1 - i);
      if (q < 0) continue;
      const s = this.place(q);
      const base = store.feed.price_base;
      this.mid[s] = base + touch.mid.at(i);
      this.spread[s] = touch.spread.at(i);
      const ref = touch.ref.at(i);
      this.ref[s] = Number.isFinite(ref) ? base + ref : Number.NaN;
      this.depth1[s] = Number.NaN;
      this.depth5[s] = Number.NaN;
    }
    this.version++;
  }

  private record(q: number): void {
    const store = this.store;
    const touch = store.touch;
    if (touch.t.total === 0) return;
    const s = this.place(q);
    const base = store.feed.price_base;
    const mid = touch.mid.last();
    this.mid[s] = Number.isFinite(mid) ? base + mid : Number.NaN;
    this.spread[s] = touch.spread.last();
    const ref = touch.ref.last();
    this.ref[s] = Number.isFinite(ref) ? base + ref : Number.NaN;
    if (Number.isFinite(mid)) {
      const midAbs = base + mid;
      const bids = store.book.bids;
      const asks = store.book.asks;
      this.depth1[s] = quantityWithin(bids.prices, bids.qtys, bids.length, true, mid, midAbs, 1) + quantityWithin(asks.prices, asks.qtys, asks.length, false, mid, midAbs, 1);
      this.depth5[s] = quantityWithin(bids.prices, bids.qtys, bids.length, true, mid, midAbs, 5) + quantityWithin(asks.prices, asks.qtys, asks.length, false, mid, midAbs, 5);
    } else {
      this.depth1[s] = this.depth5[s] = Number.NaN;
    }
    this.version++;
  }
}

/**
 * Quantity resting on one side within `bp` basis points of the mid, in lots. Prices are ascending tick offsets;
 * `mid` is an offset and `midAbs` the same mid in absolute ticks.
 */
export function quantityWithin(prices: ArrayLike<number>, qtys: ArrayLike<number>, length: number, isBid: boolean, mid: number, midAbs: number, bp: number): number {
  let sum = 0;
  const reach = (bp * midAbs) / 1e4;
  if (isBid) {
    for (let i = length - 1; i >= 0; i--) {
      if (mid - prices[i] > reach + 1e-9) break;
      sum += qtys[i];
    }
  } else {
    for (let i = 0; i < length; i++) {
      if (prices[i] - mid > reach + 1e-9) break;
      sum += qtys[i];
    }
  }
  return sum;
}

/**
 * Puts the recorders of A and B in line with the `since_q` of their feeds: B takes what feed 0 showed before its
 * own `since_q` (B was feed 0 until then), and then A hides what came before its `since_q` (another world).
 * Idempotent: each recorder remembers the `since_q` it was aligned to.
 */
export function alignWorlds(a: FeedSeries, b: FeedSeries | null, sinceA: number | undefined, sinceB: number | undefined): void {
  if (b && typeof sinceB === "number" && b.aligned.inherited !== sinceB) {
    b.inherit(a, sinceB);
    b.aligned.inherited = sinceB;
  }
  if (typeof sinceA === "number" && a.aligned.since !== sinceA) {
    a.hideBefore(sinceA);
    a.aligned.since = sinceA;
  }
}

const recorders = new WeakMap<FeedStore, FeedSeries>();

/** The recorder of a store, created on first use. */
export function seriesOf(store: FeedStore): FeedSeries {
  let series = recorders.get(store);
  if (!series) {
    series = new FeedSeries(store);
    recorders.set(store, series);
  }
  return series;
}
