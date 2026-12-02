// OHLC aggregation of the trade stream on a fixed time grid.

import { MirrorRing } from "./ring";

/**
 * Candles of one interval. Candle `k` covers `[k * interval, (k + 1) * interval)` of session time.
 *
 * Prices are tick offsets, volumes are lots. An interval without trades yields a flat candle at the previous
 * close, so the series has no holes and every column stays aligned on the same time grid. Each candle also
 * keeps the last mid and the last reference price seen inside it.
 */
export class CandleSeries {
  readonly intervalNs: number;
  /** Start of each candle, in seconds of session time. */
  readonly t: MirrorRing;
  readonly open: MirrorRing;
  readonly high: MirrorRing;
  readonly low: MirrorRing;
  readonly close: MirrorRing;
  /** Traded volume. */
  readonly volume: MirrorRing;
  /** Volume traded by buy aggressors. */
  readonly buyVolume: MirrorRing;
  readonly mid: MirrorRing;
  readonly ref: MirrorRing;
  /** Index of the candle being built, or -1 before the first one. */
  private current = -1;

  constructor(intervalNs: number, capacity: number) {
    if (!(intervalNs > 0)) throw new RangeError("interval must be positive");
    this.intervalNs = intervalNs;
    const ring = () => new MirrorRing(capacity);
    this.t = ring();
    this.open = ring();
    this.high = ring();
    this.low = ring();
    this.close = ring();
    this.volume = ring();
    this.buyVolume = ring();
    this.mid = ring();
    this.ref = ring();
  }

  /** Number of candles produced so far, including the one in progress. */
  get total(): number {
    return this.t.total;
  }

  get byteLength(): number {
    return this.t.byteLength * 9;
  }

  /** Adds one trade. Trades must arrive in time order. */
  addTrade(tsNs: number, price: number, qty: number, aggressor: number): void {
    this.rollTo(Math.floor(tsNs / this.intervalNs), price);
    if (this.volume.last() === 0) {
      // First trade of the candle: it opens here (until then the candle was flat at the previous close).
      this.open.setLast(price);
      this.high.setLast(price);
      this.low.setLast(price);
    } else {
      if (price > this.high.last()) this.high.setLast(price);
      if (price < this.low.last()) this.low.setLast(price);
    }
    this.close.setLast(price);
    this.volume.setLast(this.volume.last() + qty);
    if (aggressor > 0) this.buyVolume.setLast(this.buyVolume.last() + qty);
  }

  /**
   * Marks session time: makes sure the candle that contains `tsNs` exists and stores the mid and the reference
   * price current at that instant. Called once per quantum, with the start time of the quantum.
   */
  mark(tsNs: number, mid: number, ref: number): void {
    const k = Math.floor(tsNs / this.intervalNs);
    this.rollTo(k, mid);
    this.mid.setLast(mid);
    this.ref.setLast(ref);
  }

  clear(): void {
    this.current = -1;
    for (const ring of [this.t, this.open, this.high, this.low, this.close, this.volume, this.buyVolume, this.mid, this.ref]) {
      ring.clear();
    }
  }

  /** Opens candles up to index `k`; a candle without trades is flat at the previous close. */
  private rollTo(k: number, fallbackPrice: number): void {
    if (k <= this.current) return;
    const first = this.current < 0;
    const carry = first ? fallbackPrice : this.close.last();
    const carryMid = first ? Number.NaN : this.mid.last();
    const carryRef = first ? Number.NaN : this.ref.last();
    // After a long silence only the candles that can still be retained are materialised.
    const from = first ? k : Math.max(this.current + 1, k - this.t.capacity + 1);
    for (let i = from; i <= k; i++) {
      this.t.push((i * this.intervalNs) / 1e9);
      this.open.push(carry);
      this.high.push(carry);
      this.low.push(carry);
      this.close.push(carry);
      this.volume.push(0);
      this.buyVolume.push(0);
      this.mid.push(carryMid);
      this.ref.push(carryRef);
    }
    this.current = k;
  }
}
