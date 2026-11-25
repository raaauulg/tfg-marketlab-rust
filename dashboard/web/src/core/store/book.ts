// Full-depth limit order book rebuilt from key frames and level updates.
//
// Prices are tick offsets from the `price_base` of the feed and quantities are lots, exactly as on the wire.

import type { Side } from "../protocol";

/** One side of the book: occupied levels kept sorted by ascending price in parallel typed arrays. */
export class BookSide {
  readonly side: Side;
  prices: Int32Array;
  qtys: Float64Array;
  /** Key-frame stamp of each level, used to sweep levels a key frame did not mention. */
  private stamps: Uint32Array;
  private n = 0;

  constructor(side: Side, capacity = 1024) {
    this.side = side;
    this.prices = new Int32Array(capacity);
    this.qtys = new Float64Array(capacity);
    this.stamps = new Uint32Array(capacity);
  }

  /** Number of occupied levels. */
  get length(): number {
    return this.n;
  }

  /** Index of the best level (highest bid, lowest ask), or -1 when the side is empty. */
  get bestIndex(): number {
    if (this.n === 0) return -1;
    return this.side === 1 ? this.n - 1 : 0;
  }

  /** Index of the first level whose price is not below `price`. */
  lowerBound(price: number): number {
    let lo = 0;
    let hi = this.n;
    const prices = this.prices;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (prices[mid] < price) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Quantity resting at a price (0 when the level is empty). */
  quantityAt(price: number): number {
    const i = this.lowerBound(price);
    return i < this.n && this.prices[i] === price ? this.qtys[i] : 0;
  }

  /**
   * Sets the quantity of a level; 0 removes it. Returns the previous quantity, so the caller can tell
   * whether anything changed.
   */
  set(price: number, qty: number, stamp = 0): number {
    const i = this.lowerBound(price);
    const found = i < this.n && this.prices[i] === price;
    if (found) {
      const before = this.qtys[i];
      if (qty > 0) {
        this.qtys[i] = qty;
        this.stamps[i] = stamp;
      } else {
        this.removeAt(i);
      }
      return before;
    }
    if (qty > 0) {
      if (this.n === this.prices.length) this.grow();
      this.prices.copyWithin(i + 1, i, this.n);
      this.qtys.copyWithin(i + 1, i, this.n);
      this.stamps.copyWithin(i + 1, i, this.n);
      this.prices[i] = price;
      this.qtys[i] = qty;
      this.stamps[i] = stamp;
      this.n++;
    }
    return 0;
  }

  /** Removes every level whose stamp differs from `stamp`; returns how many were removed. */
  sweep(stamp: number, onRemove?: (price: number) => void): number {
    let w = 0;
    for (let r = 0; r < this.n; r++) {
      if (this.stamps[r] === stamp) {
        if (w !== r) {
          this.prices[w] = this.prices[r];
          this.qtys[w] = this.qtys[r];
          this.stamps[w] = stamp;
        }
        w++;
      } else {
        onRemove?.(this.prices[r]);
      }
    }
    const removed = this.n - w;
    this.n = w;
    return removed;
  }

  clear(): void {
    this.n = 0;
  }

  /** Replaces the side with the levels given, already sorted by ascending price (a rebuilt book). */
  load(prices: Int32Array, qtys: Float64Array): void {
    const n = prices.length;
    while (this.prices.length < n) this.grow();
    this.prices.set(prices);
    this.qtys.set(qtys);
    this.stamps.fill(0, 0, n);
    this.n = n;
  }

  private removeAt(i: number): void {
    this.prices.copyWithin(i, i + 1, this.n);
    this.qtys.copyWithin(i, i + 1, this.n);
    this.stamps.copyWithin(i, i + 1, this.n);
    this.n--;
  }

  private grow(): void {
    const capacity = this.prices.length * 2;
    const prices = new Int32Array(capacity);
    const qtys = new Float64Array(capacity);
    const stamps = new Uint32Array(capacity);
    prices.set(this.prices);
    qtys.set(this.qtys);
    stamps.set(this.stamps);
    this.prices = prices;
    this.qtys = qtys;
    this.stamps = stamps;
  }
}

/** A recent level change, kept for the panels that flash what moved. */
export interface ChangeLog {
  readonly capacity: number;
  /** Total number of changes recorded so far. */
  count: number;
  side: Int8Array;
  price: Int32Array;
  /** +1 the level grew or appeared, -1 it shrank or disappeared. */
  direction: Int8Array;
  /** Wall-clock time (`performance.now()`) at which the change was applied. */
  at: Float64Array;
}

const CHANGE_LOG_CAPACITY = 4096;

/** Takes every change of a level of a book, in order: the quantity after the change (0 removes the level). */
export interface BookChangeSink {
  record(side: number, price: number, qty: number): void;
}

export class Book {
  readonly bids = new BookSide(1);
  readonly asks = new BookSide(-1);
  readonly changes: ChangeLog = {
    capacity: CHANGE_LOG_CAPACITY,
    count: 0,
    side: new Int8Array(CHANGE_LOG_CAPACITY),
    price: new Int32Array(CHANGE_LOG_CAPACITY),
    direction: new Int8Array(CHANGE_LOG_CAPACITY),
    at: new Float64Array(CHANGE_LOG_CAPACITY),
  };
  /**
   * Levels dropped by key frames because they did not mention them: the levels emptied during the key quantum
   * itself and, on a faulty feed, the ones the updates before it failed to remove.
   */
  staleLevels = 0;
  /** Where the changes go besides the change log (the journal of the store); null keeps none. */
  sink: BookChangeSink | null = null;
  private stamp = 0;
  private sweeping = false;

  sideOf(side: number): BookSide {
    return side > 0 ? this.bids : this.asks;
  }

  /** Applies one level update. Returns whether the quantity of the level changed. */
  apply(side: number, price: number, qty: number, nowMs: number): boolean {
    const before = this.sideOf(side).set(price, qty, this.stamp);
    if (before === qty) return false;
    this.sink?.record(side, price, qty);
    this.record(side, price, qty > before ? 1 : -1, nowMs);
    return true;
  }

  /**
   * Starts a key frame: the level updates applied until `endKeyFrame` describe the whole book, and any level
   * they do not mention is dropped. Doing it this way, instead of clearing first, lets the change log record
   * only what really differs from the book the updates had already built.
   */
  beginKeyFrame(): void {
    this.stamp = (this.stamp + 1) >>> 0 || 1;
    this.sweeping = true;
  }

  /** Ends a key frame. Returns how many levels it had to drop because the key frame did not mention them. */
  endKeyFrame(nowMs: number): number {
    if (!this.sweeping) return 0;
    this.sweeping = false;
    const removed =
      this.bids.sweep(this.stamp, (price) => this.drop(1, price, nowMs)) + this.asks.sweep(this.stamp, (price) => this.drop(-1, price, nowMs));
    this.staleLevels += removed;
    return removed;
  }

  get inKeyFrame(): boolean {
    return this.sweeping;
  }

  clear(): void {
    this.bids.clear();
    this.asks.clear();
    this.sweeping = false;
  }

  /** A level a key frame swept away. */
  private drop(side: number, price: number, nowMs: number): void {
    this.sink?.record(side, price, 0);
    this.record(side, price, -1, nowMs);
  }

  private record(side: number, price: number, direction: number, nowMs: number): void {
    const log = this.changes;
    const i = log.count % log.capacity;
    log.side[i] = side;
    log.price[i] = price;
    log.direction[i] = direction;
    log.at[i] = nowMs;
    log.count++;
  }
}
