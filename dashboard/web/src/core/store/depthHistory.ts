// History of the full book over time, in the layout the heat map uploads to the GPU as it is.
//
// One ring row per quantum. A row holds, for several price resolutions ("levels of detail"), a window of
// `rows` price buckets centred on the mid of that quantum; every bucket stores the resting bid and ask
// quantity as one byte each, on a logarithmic scale. Because each quantum carries its own centre, a drifting
// price never forces old rows to be rewritten, and the coarser resolutions cover what the finest one leaves
// out when the view is far from where the mid was.

import type { Book, BookSide } from "./book";

export interface DepthHistoryOptions {
  /** Number of quanta retained. */
  capacity: number;
  /** Price buckets per level of detail. */
  rows: number;
  /** Ticks per bucket of each level of detail, finest first; each must divide the next. */
  lods: readonly number[];
}

export const DEFAULT_DEPTH_OPTIONS: DepthHistoryOptions = {
  capacity: 6000,
  rows: 512,
  lods: [1, 4, 16, 64],
};

/** Quantities are quantised as `1 + 254 * ln(q) / DEPTH_LN_MAX`, clamped to 1…255; 0 means empty. */
export const DEPTH_LN_MAX = Math.log(2 ** 30);

/** Floats per quantum in `meta`: centre price, best bid, best ask, 1 (written). */
export const DEPTH_META_STRIDE = 4;

export function quantizeDepth(qty: number): number {
  if (!(qty > 0)) return 0;
  const b = 1 + Math.round((254 * Math.log(qty)) / DEPTH_LN_MAX);
  return b < 1 ? 1 : b > 255 ? 255 : b;
}

/** Inverse of `quantizeDepth` (the centre of the quantisation step). */
export function dequantizeDepth(b: number): number {
  return b <= 0 ? 0 : Math.exp(((b - 1) * DEPTH_LN_MAX) / 254);
}

export class DepthHistory {
  readonly capacity: number;
  readonly rows: number;
  readonly lods: readonly number[];
  /** Bytes per quantum: `rows * lods.length` buckets of two bytes (bid, ask). */
  readonly rowBytes: number;
  /** Ring of quantised rows, `capacity * rowBytes` bytes. */
  readonly data: Uint8Array;
  /** Ring of per-quantum metadata, `DEPTH_META_STRIDE` floats each. */
  readonly meta: Float32Array;
  /** Number of quanta written so far; quantum `j` lives in ring slot `j % capacity`. */
  total = 0;
  private readonly acc: Float64Array;
  private lastCenter = 0;

  constructor(options: DepthHistoryOptions = DEFAULT_DEPTH_OPTIONS) {
    const { capacity, rows, lods } = options;
    if (rows % 2 !== 0) throw new RangeError("rows must be even");
    for (let i = 1; i < lods.length; i++) {
      if (lods[i] % lods[i - 1] !== 0) throw new RangeError("each level of detail must divide the next");
    }
    this.capacity = capacity;
    this.rows = rows;
    this.lods = lods;
    this.rowBytes = rows * lods.length * 2;
    this.data = new Uint8Array(capacity * this.rowBytes);
    this.meta = new Float32Array(capacity * DEPTH_META_STRIDE);
    this.acc = new Float64Array(rows * lods.length * 2);
  }

  get byteLength(): number {
    return this.data.byteLength + this.meta.byteLength;
  }

  /** Index of the oldest quantum still retained. */
  get first(): number {
    return Math.max(0, this.total - this.capacity);
  }

  /** Centre price of the window of a retained quantum. */
  centerOf(index: number): number {
    return this.meta[(index % this.capacity) * DEPTH_META_STRIDE];
  }

  /** Appends the current state of the book as the row of the next quantum. */
  write(book: Book, bestBid: number, bestAsk: number): void {
    const coarsest = this.lods[this.lods.length - 1];
    let center = this.lastCenter;
    if (Number.isFinite(bestBid) && Number.isFinite(bestAsk)) center = (bestBid + bestAsk) / 2;
    else if (Number.isFinite(bestBid)) center = bestBid;
    else if (Number.isFinite(bestAsk)) center = bestAsk;
    // Aligning the centre on the coarsest bucket makes the buckets of all resolutions nest.
    center = Math.round(center / coarsest) * coarsest;
    this.lastCenter = center;

    const acc = this.acc;
    acc.fill(0);
    this.accumulate(book.bids, center, 0);
    this.accumulate(book.asks, center, 1);

    const slot = this.total % this.capacity;
    const out = this.data;
    const base = slot * this.rowBytes;
    const scale = 254 / DEPTH_LN_MAX;
    for (let i = 0; i < acc.length; i++) {
      const v = acc[i];
      if (v > 0) {
        const b = 1 + Math.round(Math.log(v) * scale);
        out[base + i] = b < 1 ? 1 : b > 255 ? 255 : b;
      } else {
        out[base + i] = 0;
      }
    }
    const m = slot * DEPTH_META_STRIDE;
    this.meta[m] = center;
    this.meta[m + 1] = bestBid;
    this.meta[m + 2] = bestAsk;
    this.meta[m + 3] = 1;
    this.total++;
  }

  clear(): void {
    this.total = 0;
  }

  private accumulate(side: BookSide, center: number, channel: number): void {
    const { rows, lods, acc } = this;
    const half = rows / 2;
    const prices = side.prices;
    const qtys = side.qtys;
    const n = side.length;
    const lodCount = lods.length;
    const reach = half * lods[lodCount - 1];
    // Levels are sorted by price: skip straight to the ones the coarsest resolution can hold.
    let i = side.lowerBound(center - reach);
    for (; i < n; i++) {
      const d = prices[i] - center;
      if (d >= reach) break;
      const q = qtys[i];
      for (let lod = 0; lod < lodCount; lod++) {
        const r = Math.floor(d / lods[lod]) + half;
        if (r >= 0 && r < rows) acc[(lod * rows + r) * 2 + channel] += q;
      }
    }
  }
}
