// What the two columns share: the common clock, the visible window of time, the price axis and the colour scale
// of the heat. With the columns synchronised both read the same price range (in absolute ticks) and the same
// colour range; without it each column follows its own market. The clock is always common: it is the newest
// quantum both feeds have.
//
// The perpetual is drawn at the level of the spot: its prints minus the basis the model fixes for the window
// (`ref_base_ticks` of the simulated feed, the same perpetual on both sides). Without it the basis is estimated as
// the mean of (perpetual − mid) of the simulated feed so far.

import { BasisEstimator } from "../../panels/perp-spot/perpData";
import { DEPTH_LN_MAX, type FeedStore } from "../../core/store";

export type ColumnKind = "real" | "sim";

/** A range of prices in absolute ticks, `[lo, hi]`. */
export type PriceRange = readonly [number, number];

export interface SharedFrame {
  /** One past the newest quantum shown (the common clock), and the quanta in view. */
  endQ: number;
  spanQ: number;
  /** Price range of the heat and of the price chart, per column (equal when synchronised). */
  heat: Record<ColumnKind, PriceRange | null>;
  price: Record<ColumnKind, PriceRange | null>;
  /** Colour scale of the heat, `[lnLo, lnHi]` of the quantity per bucket in lots, per column. */
  colour: Record<ColumnKind, readonly [number, number] | null>;
  /** Basis subtracted from the perpetual to put it at the level of the spot, in ticks; NaN when unknown. */
  basisTicks: number;
}

/** Quanta of the visible window by default: three minutes. */
export const DEFAULT_WINDOW_S = 180;
/** The shortest visible window, while the stores hold less than the default one. */
export const MIN_WINDOW_S = 30;
/** Least half-height of the heat (bp of the price) and of the price chart. */
const MIN_HEAT_HALF_BP = 1.2;
const MIN_PRICE_HALF_BP = 0.6;

/** The index in the depth history of quantum `q` of a store, or -1 when it is not held. */
export function depthIndex(store: FeedStore, q: number): number {
  const depth = store.depth;
  if (!depth || store.nextQ <= 0) return -1;
  const index = depth.total - 1 - (store.nextQ - 1 - q);
  return index >= depth.first && index < depth.total && index >= 0 ? index : -1;
}

/** The index in the touch series of quantum `q` of a store, or -1 when it is not held. */
export function touchIndex(store: FeedStore, q: number): number {
  const index = q - store.baseQ;
  const t = store.touch.t;
  return index >= t.first && index < t.total ? index : -1;
}

/** The finest level of detail of the depth history whose buckets are about a pixel tall and that covers the view. */
export function lodFor(lods: readonly number[], rows: number, ticksPerPx: number, spanTicks: number): number {
  for (let i = 0; i < lods.length; i++) {
    const ticks = lods[i];
    if (ticks * 2 >= ticksPerPx && ticks * rows >= spanTicks * 1.1) return i;
  }
  return lods.length - 1;
}

/** The instant of the first reference print a store holds, in ns (before it the touch carries the mid instead). */
function firstRefNs(store: FeedStore): number {
  const refs = store.refs;
  if (refs.count === 0) return Number.POSITIVE_INFINITY;
  if (refs.count > refs.capacity) return Number.NEGATIVE_INFINITY;
  return refs.ts[0];
}

/** Lowest and highest mid and perpetual (at spot level) of a store over `[fromQ, endQ)`, in absolute ticks. */
export function extentOf(store: FeedStore, fromQ: number, endQ: number, basisTicks: number): PriceRange | null {
  let lo = Infinity;
  let hi = -Infinity;
  const base = store.feed.price_base;
  const touch = store.touch;
  const firstRef = firstRefNs(store);
  const step = Math.max(1, Math.floor((endQ - fromQ) / 600));
  for (let q = fromQ; q < endQ; q += step) {
    const i = touchIndex(store, q);
    if (i < 0) continue;
    const mid = touch.mid.at(i);
    if (mid === mid) {
      lo = Math.min(lo, base + mid);
      hi = Math.max(hi, base + mid);
    }
    if (basisTicks === basisTicks && (q + 1) * store.quantumNs > firstRef) {
      const ref = touch.ref.at(i);
      if (ref === ref) {
        lo = Math.min(lo, base + ref - basisTicks);
        hi = Math.max(hi, base + ref - basisTicks);
      }
    }
  }
  return Number.isFinite(lo) ? [lo, hi] : null;
}

/** A range around `extent` with a fifth of margin and at least `minHalfBp` either side of its middle. */
/** How much wider than the lines the price chart is: room above them for its legend, and below. */
const PRICE_WIDEN = 1.6;

export function paddedRange(extent: PriceRange, minHalfBp: number, widen = 1.25): PriceRange {
  const middle = (extent[0] + extent[1]) / 2;
  const half = Math.max(((extent[1] - extent[0]) / 2) * widen, middle * minHalfBp * 1e-4, 2);
  return [middle - half, middle + half];
}

/** The union of two ranges (either may be missing). */
export function unionRange(a: PriceRange | null, b: PriceRange | null): PriceRange | null {
  if (!a) return b;
  if (!b) return a;
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
}

/**
 * Eases a shown range towards a target: it jumps to it when there is none yet; otherwise it moves only when the
 * target leaves it or is much narrower, a share of the way per paint, so the axis does not jitter.
 */
export function easeRange(current: PriceRange | null, target: PriceRange, share = 0.35): PriceRange {
  if (!current) return target;
  const span = current[1] - current[0];
  const targetSpan = target[1] - target[0];
  const outside = target[0] < current[0] || target[1] > current[1];
  const tooWide = span > 2.2 * targetSpan;
  if (!outside && !tooWide) return current;
  return [current[0] + (target[0] - current[0]) * share, current[1] + (target[1] - current[1]) * share];
}

/** Adds the occupied buckets of a store over the price range and the window to a histogram of quantised bytes. */
export function addToHistogram(store: FeedStore, fromQ: number, endQ: number, range: PriceRange, plotH: number, histogram: Uint32Array): number {
  const depth = store.depth;
  if (!depth) return 0;
  const span = range[1] - range[0];
  const lod = lodFor(depth.lods, depth.rows, span / Math.max(1, plotH), span);
  const ticks = depth.lods[lod];
  const half = depth.rows / 2;
  const base = store.feed.price_base;
  let occupied = 0;
  const step = Math.max(1, Math.floor((endQ - fromQ) / 60));
  for (let q = endQ - 1; q >= fromQ; q -= step) {
    const index = depthIndex(store, q);
    if (index < 0) continue;
    const slot = index % depth.capacity;
    const center = depth.meta[slot * 4];
    const lo = Math.max(0, Math.floor((range[0] - base - center) / ticks) + half);
    const hi = Math.min(depth.rows - 1, Math.floor((range[1] - base - center) / ticks) + half);
    const rowBase = slot * depth.rowBytes + lod * depth.rows * 2;
    for (let b = lo * 2; b <= hi * 2 + 1; b++) {
      const v = depth.data[rowBase + b];
      if (v > 0) {
        histogram[v]++;
        occupied++;
      }
    }
  }
  return occupied;
}

/** The colour range of a histogram: from its 10th to its 99.5th percentile, in ln of the quantity. */
export function colourRangeOf(histogram: Uint32Array, occupied: number): readonly [number, number] | null {
  if (occupied < 4) return null;
  const quantile = (p: number): number => {
    let seen = 0;
    for (let v = 1; v < 256; v++) {
      seen += histogram[v];
      if (seen >= p * occupied) return v;
    }
    return 255;
  };
  const lo = ((quantile(0.1) - 1) / 254) * DEPTH_LN_MAX - 0.7;
  const hi = Math.max(lo + 2, ((quantile(0.995) - 1) / 254) * DEPTH_LN_MAX + 0.3);
  return [lo, hi];
}

/** The view both columns read; one per screen. */
export class SharedView {
  real: FeedStore | null = null;
  sim: FeedStore | null = null;
  synced = true;
  windowS = DEFAULT_WINDOW_S;
  /** Height of the heat plot, in CSS pixels (to pick the resolution of the colour histogram). */
  heatHeight = 400;

  private lastNow = Number.NaN;
  private lastEndQ = -1;
  private frameCache: SharedFrame | null = null;
  private heat: Record<ColumnKind, PriceRange | null> = { real: null, sim: null };
  private price: Record<ColumnKind, PriceRange | null> = { real: null, sim: null };
  private colour: Record<ColumnKind, readonly [number, number] | null> = { real: null, sim: null };
  private colourAt = -1;
  private readonly estimator = new BasisEstimator();
  private estimatorStore: FeedStore | null = null;

  setStores(real: FeedStore | null, sim: FeedStore | null): void {
    if (real === this.real && sim === this.sim) return;
    this.real = real;
    this.sim = sim;
    this.reset();
  }

  /** Forgets the eased ranges (another session, a jump, the synchronisation switched). */
  reset(): void {
    this.heat = { real: null, sim: null };
    this.price = { real: null, sim: null };
    this.colour = { real: null, sim: null };
    this.colourAt = -1;
    this.frameCache = null;
    this.lastNow = Number.NaN;
    this.lastEndQ = -1;
  }

  setSynced(on: boolean): void {
    if (on === this.synced) return;
    this.synced = on;
    this.reset();
  }

  setWindowSeconds(seconds: number): void {
    this.windowS = seconds;
    this.frameCache = null;
  }

  /** The newest quantum both feeds have (one past it); the one feed's when the other has none yet. */
  endQ(): number {
    const a = this.real && this.real.nextQ > 0 ? this.real.nextQ : -1;
    const b = this.sim && this.sim.nextQ > 0 ? this.sim.nextQ : -1;
    if (a < 0) return b;
    if (b < 0) return a;
    return Math.min(a, b);
  }

  basisTicks(): number {
    const given = this.sim?.feed.ref_base_ticks ?? this.real?.feed.ref_base_ticks;
    if (typeof given === "number" && Number.isFinite(given)) return given;
    const store = this.sim ?? this.real;
    if (!store) return Number.NaN;
    if (store !== this.estimatorStore) {
      this.estimator.reset();
      this.estimatorStore = store;
    }
    return this.estimator.update(store);
  }

  /** The shared frame of an animation frame (`now`): computed once, read by both columns. */
  frame(now: number): SharedFrame | null {
    if (now === this.lastNow && this.frameCache) return this.frameCache;
    this.lastNow = now;
    const endQ = this.endQ();
    const anyStore = this.real ?? this.sim;
    if (endQ <= 0 || !anyStore) return (this.frameCache = null);
    // The window grows with what the stores hold, from a minute to `windowS`, so the start of a span (or what
    // follows a jump) is not squeezed into the right edge of an empty plot.
    const held = endQ - Math.max(this.real?.baseQ ?? 0, this.sim?.baseQ ?? 0);
    const most = Math.max(10, Math.round((this.windowS * 1e9) / anyStore.quantumNs));
    const least = Math.min(most, Math.round((MIN_WINDOW_S * 1e9) / anyStore.quantumNs));
    const spanQ = Math.max(least, Math.min(most, held));
    // A jump (backwards, or forwards past the window) starts the eased ranges again.
    if (this.lastEndQ >= 0 && (endQ < this.lastEndQ || endQ - this.lastEndQ > spanQ)) this.reset();
    this.lastEndQ = endQ;
    this.lastNow = now;
    const fromQ = endQ - spanQ;
    const basis = this.basisTicks();
    const extent = {
      real: this.real ? extentOf(this.real, fromQ, endQ, basis) : null,
      sim: this.sim ? extentOf(this.sim, fromQ, endQ, basis) : null,
    };
    const both = unionRange(extent.real, extent.sim);
    for (const kind of ["real", "sim"] as const) {
      const own = this.synced ? both : extent[kind];
      if (!own) continue;
      this.heat[kind] = easeRange(this.heat[kind], paddedRange(own, MIN_HEAT_HALF_BP));
      this.price[kind] = easeRange(this.price[kind], paddedRange(own, MIN_PRICE_HALF_BP, PRICE_WIDEN));
    }
    if (this.synced) {
      // The same axis on both sides: the eased ranges are kept equal.
      const heat = unionRange(this.heat.real, this.heat.sim);
      const price = unionRange(this.price.real, this.price.sim);
      this.heat = { real: heat, sim: heat };
      this.price = { real: price, sim: price };
    }
    this.updateColour(endQ, fromQ);
    this.frameCache = { endQ, spanQ, heat: { ...this.heat }, price: { ...this.price }, colour: { ...this.colour }, basisTicks: basis };
    return this.frameCache;
  }

  private updateColour(endQ: number, fromQ: number): void {
    if (this.colourAt >= 0 && Math.abs(endQ - this.colourAt) < 10) return;
    this.colourAt = endQ;
    const ranges: Record<ColumnKind, readonly [number, number] | null> = { real: null, sim: null };
    if (this.synced) {
      const histogram = new Uint32Array(256);
      let occupied = 0;
      for (const kind of ["real", "sim"] as const) {
        const store = this[kind];
        const range = this.heat[kind];
        if (store && range) occupied += addToHistogram(store, fromQ, endQ, range, this.heatHeight, histogram);
      }
      ranges.real = ranges.sim = colourRangeOf(histogram, occupied);
    } else {
      for (const kind of ["real", "sim"] as const) {
        const store = this[kind];
        const range = this.heat[kind];
        if (!store || !range) continue;
        const histogram = new Uint32Array(256);
        ranges[kind] = colourRangeOf(histogram, addToHistogram(store, fromQ, endQ, range, this.heatHeight, histogram));
      }
    }
    for (const kind of ["real", "sim"] as const) {
      const next = ranges[kind];
      const current = this.colour[kind];
      if (!next) continue;
      this.colour[kind] = current ? [current[0] + (next[0] - current[0]) * 0.3, current[1] + (next[1] - current[1]) * 0.3] : next;
    }
    if (this.synced && this.colour.real && this.colour.sim) this.colour.sim = this.colour.real;
  }
}
