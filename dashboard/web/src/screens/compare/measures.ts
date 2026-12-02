// The measures of the comparison of a span: the same twelve figures for the real tape and for its simulation,
// computed in the page over what has been played so far (they are measures of the span on screen, not the
// figures of the validation, which are taken over whole windows).
//
// One accumulator per feed takes every quantum (the `StudyInput` the study adapter builds from the store at the
// end of the quantum). A quantum that overlaps a stretch without a valid book in the real tape (`invalid`) is
// left out of every measure of both feeds, so both cover the same instants. Definitions (units in brackets):
//
//   spread1     share of the two-sided quanta whose spread is one tick [fraction; shown in %]
//   touchQueue  median of the quantity at the best bid and at the best ask, both sides pooled, one sample per
//               side and two-sided quantum [base units]
//   depth1/5/10 mean over the two-sided quanta of the quantity resting within 1, 5 and 10 bp of the mid, the
//               mean of the two sides; a level counts when its distance from the mid, in bp of the mid, is at
//               most the band (the bands of the depth study) [base units]
//   imb1        mean of |bid − ask| / (bid + ask) of the quantities at the touch over the two-sided quanta [ratio]
//   tradeSize   median quantity of a trade (one row of the tape: one fill) [base units]
//   signAcf     mean, over the lags 10 to 100 trades, of the sample autocorrelation of the aggressor sign of the
//               trades (the moment sign_acf_10_100 of the validation, on the trades of the span) [ratio]
//   vol60       population standard deviation of the 60 s log returns of the mid, sampled at every whole minute
//               of session time; a return counts when the minute between its two samples is entirely valid (the
//               moment vol_60s_bps of the validation, on the span) [bp]
//   beta1       slope of the least-squares regression of the one-second log return of the mid on the one-second log
//               return of the perpetual over the same second (both sampled at every whole second; a pair counts
//               when the second is valid) [ratio]
//   vpin        mean of the live VPIN (study `vpin`, preset `live`) over the valid quanta in which it is defined
//               [ratio]
//   otr         the proxy of the order-to-trade ratio (study `order-trade-ratio`, output `proxy`, its window as long
//               as the span): level updates within 5 bp of the mid per trade, the same on both feeds [per trade]

import { twoSided } from "../../studies/book";
import type { BookSideView, StudyInput } from "../../studies/types";

export const MEASURE_IDS = ["spread1", "touchQueue", "depth1", "depth5", "depth10", "imb1", "tradeSize", "signAcf", "vol60", "beta1", "vpin", "otr"] as const;
export type MeasureId = (typeof MEASURE_IDS)[number];

/** The two columns of the comparison, as the design lays them out. */
export const MEASURE_COLUMNS: readonly (readonly MeasureId[])[] = [
  ["spread1", "touchQueue", "depth1", "depth5", "depth10", "imb1"],
  ["tradeSize", "signAcf", "vol60", "beta1", "vpin", "otr"],
];

/** Unit of a measure: how it is shown. */
export type MeasureUnit = "percent" | "base" | "ratio" | "bp" | "perTrade";

export const MEASURE_UNITS: Record<MeasureId, MeasureUnit> = {
  spread1: "percent",
  touchQueue: "base",
  depth1: "base",
  depth5: "base",
  depth10: "base",
  imb1: "ratio",
  tradeSize: "base",
  signAcf: "ratio",
  vol60: "bp",
  beta1: "ratio",
  vpin: "ratio",
  otr: "perTrade",
};

/** Bands of the depth measures, in bp. */
export const DEPTH_BANDS_BP = [1, 5, 10] as const;
/** Lags of the sign autocorrelation, in trades. */
export const ACF_LAGS: readonly [number, number] = [10, 100];

export interface MeasureValue {
  /** In the unit of the measure (a fraction for `spread1`); NaN while it cannot be computed. */
  value: number;
  /** What it rests on: quanta, samples, trades or returns. */
  samples: number;
}

export type MeasureResult = Record<MeasureId, MeasureValue>;

export interface MeasureSource {
  /** Absolute price, in ticks, of tick offset 0. */
  priceBase: number;
  /** Base units per lot. */
  lotSize: number;
  quantumNs: number;
}

/** A growable array of numbers. */
class Grow {
  data: Float64Array;
  length = 0;
  constructor(capacity = 1024) {
    this.data = new Float64Array(capacity);
  }
  push(value: number): void {
    if (this.length === this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = value;
  }
  view(): Float64Array {
    return this.data.subarray(0, this.length);
  }
  clear(): void {
    this.length = 0;
  }
}

/** Median of the values (the mean of the two middle ones for an even count); NaN for none. */
export function median(values: ArrayLike<number>): number {
  const n = values.length;
  if (n === 0) return Number.NaN;
  const sorted = Float64Array.from(values).sort();
  const half = n >> 1;
  return n % 2 === 1 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
}

/**
 * Mean over the lags `from`…`to` of the sample autocorrelation of a sequence: c(k) / c(0), with
 * c(k) = Σᵢ (xᵢ − x̄)(xᵢ₊ₖ − x̄) / n. NaN when the sequence is shorter than `to + 1` or constant.
 */
export function meanAutocorrelation(values: ArrayLike<number>, from: number, to: number): number {
  const n = values.length;
  if (n <= to) return Number.NaN;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;
  const centred = new Float64Array(n);
  let c0 = 0;
  for (let i = 0; i < n; i++) {
    centred[i] = values[i] - mean;
    c0 += centred[i] * centred[i];
  }
  if (!(c0 > 0)) return Number.NaN;
  let sum = 0;
  for (let k = from; k <= to; k++) {
    let ck = 0;
    for (let i = 0; i + k < n; i++) ck += centred[i] * centred[i + k];
    sum += ck / c0;
  }
  return sum / (to - from + 1);
}

/** Least-squares slope of `y` on `x` (with an intercept); NaN with fewer than two pairs or a constant `x`. */
export function slope(x: ArrayLike<number>, y: ArrayLike<number>): number {
  const n = Math.min(x.length, y.length);
  if (n < 2) return Number.NaN;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) * (x[i] - mx);
  }
  return sxx > 0 ? sxy / sxx : Number.NaN;
}

/** Population standard deviation; NaN with fewer than two values. */
export function populationStd(values: ArrayLike<number>): number {
  const n = values.length;
  if (n < 2) return Number.NaN;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += values[i];
  mean /= n;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += (values[i] - mean) * (values[i] - mean);
  return Math.sqrt(sum / n);
}

/** Quantity resting on one side within each band (bp of the mid, ascending) of the mid, in lots, into `out`. */
export function quantityWithin(side: BookSideView, isBid: boolean, mid: number, priceBase: number, bands: ArrayLike<number>, out: Float64Array): void {
  const { length, prices, qtys } = side;
  const midAbs = priceBase + mid;
  const widest = bands[bands.length - 1];
  out.fill(0);
  const step = isBid ? -1 : 1;
  for (let i = isBid ? length - 1 : 0; i >= 0 && i < length; i += step) {
    const distance = ((isBid ? mid - prices[i] : prices[i] - mid) / midAbs) * 1e4;
    if (distance > widest) break;
    for (let b = bands.length - 1; b >= 0 && distance <= bands[b]; b--) out[b] += qtys[i];
  }
}

/** A series sampled at whole multiples of a period, with its returns over clean periods. */
class PeriodSampler {
  private lastQ = -1;
  private lastMid = Number.NaN;
  private lastRef = Number.NaN;
  private clean = false;
  readonly mid = new Grow();
  readonly ref = new Grow();

  constructor(private readonly period: number) {}

  /** A quantum that cannot be used: the period that holds it gives no return. */
  spoil(): void {
    this.clean = false;
  }

  /** Quantum `q` (valid) with its mid and reference in absolute ticks. */
  take(q: number, mid: number, ref: number, withRef: boolean): void {
    if ((q + 1) % this.period !== 0) return;
    const usable = mid > 0 && (!withRef || ref > 0);
    if (usable && this.clean && this.lastQ + this.period === q) {
      this.mid.push(Math.log(mid / this.lastMid) * 1e4);
      if (withRef) this.ref.push(Math.log(ref / this.lastRef) * 1e4);
    }
    this.lastQ = usable ? q : -1;
    this.lastMid = mid;
    this.lastRef = ref;
    this.clean = usable;
  }

  clear(): void {
    this.lastQ = -1;
    this.clean = false;
    this.mid.clear();
    this.ref.clear();
  }
}

/** The measures of one feed over the span played so far. */
export class SpanMeasures {
  readonly source: MeasureSource;
  /** Quanta taken and quanta left out (inside a stretch without a valid book). */
  validQuanta = 0;
  invalidQuanta = 0;
  /** End of the first and of the latest quantum taken, ns; NaN before the first. */
  firstEndNs = Number.NaN;
  lastEndNs = Number.NaN;
  /** Bumped whenever a quantum is taken or the measures restart. */
  version = 0;

  private twoSidedQuanta = 0;
  private oneTick = 0;
  private readonly touchQty = new Grow();
  private readonly depthSum = new Float64Array(DEPTH_BANDS_BP.length);
  private readonly bid = new Float64Array(DEPTH_BANDS_BP.length);
  private readonly ask = new Float64Array(DEPTH_BANDS_BP.length);
  private imbSum = 0;
  private imbCount = 0;
  private readonly tradeQty = new Grow();
  private readonly signs = new Grow();
  private readonly second: PeriodSampler;
  private readonly minute: PeriodSampler;
  private vpinSum = 0;
  private vpinCount = 0;
  private otr = Number.NaN;
  private cache: { version: number; result: MeasureResult } | null = null;

  constructor(source: MeasureSource) {
    this.source = source;
    this.second = new PeriodSampler(Math.max(1, Math.round(1e9 / source.quantumNs)));
    this.minute = new PeriodSampler(Math.max(1, Math.round(60e9 / source.quantumNs)));
  }

  /**
   * One quantum. `valid` false leaves it out (and spoils the second and the minute that hold it); `vpin` and
   * `otr` are the values of the studies at the end of the quantum (NaN while they are not defined).
   */
  push(input: StudyInput, valid: boolean, vpin: number, otr: number): void {
    this.version++;
    if (!valid) {
      this.invalidQuanta++;
      this.second.spoil();
      this.minute.spoil();
      return;
    }
    this.validQuanta++;
    if (!(this.firstEndNs === this.firstEndNs)) this.firstEndNs = input.endNs;
    this.lastEndNs = input.endNs;
    const { priceBase, lotSize } = this.source;
    const lots = lotSize;
    if (twoSided(input.bid, input.ask)) {
      this.twoSidedQuanta++;
      if (input.ask - input.bid === 1) this.oneTick++;
      this.touchQty.push(input.bidQty * lots);
      this.touchQty.push(input.askQty * lots);
      const mid = (input.bid + input.ask) / 2;
      quantityWithin(input.book.bids, true, mid, priceBase, DEPTH_BANDS_BP, this.bid);
      quantityWithin(input.book.asks, false, mid, priceBase, DEPTH_BANDS_BP, this.ask);
      for (let b = 0; b < DEPTH_BANDS_BP.length; b++) this.depthSum[b] += 0.5 * (this.bid[b] + this.ask[b]) * lots;
      const total = input.bidQty + input.askQty;
      if (total > 0) {
        this.imbSum += Math.abs(input.bidQty - input.askQty) / total;
        this.imbCount++;
      }
    }
    const { q, a, mask } = input.trades;
    for (let i = input.tradeFrom; i < input.tradeTo; i++) {
      const k = i & mask;
      this.tradeQty.push(q[k] * lots);
      this.signs.push(a[k] > 0 ? 1 : -1);
    }
    const midAbs = input.mid === input.mid ? priceBase + input.mid : Number.NaN;
    const refAbs = input.ref === input.ref ? priceBase + input.ref : Number.NaN;
    this.second.take(input.q, midAbs, refAbs, true);
    this.minute.take(input.q, midAbs, Number.NaN, false);
    if (vpin === vpin) {
      this.vpinSum += vpin;
      this.vpinCount++;
    }
    if (otr === otr) this.otr = otr;
  }

  /** Starts again (the store jumped). */
  reset(): void {
    this.version++;
    this.validQuanta = this.invalidQuanta = 0;
    this.firstEndNs = this.lastEndNs = Number.NaN;
    this.twoSidedQuanta = this.oneTick = 0;
    this.touchQty.clear();
    this.depthSum.fill(0);
    this.imbSum = this.imbCount = 0;
    this.tradeQty.clear();
    this.signs.clear();
    this.second.clear();
    this.minute.clear();
    this.vpinSum = this.vpinCount = 0;
    this.otr = Number.NaN;
    this.cache = null;
  }

  /** The twelve measures now (computed again only when a quantum came in since the last call). */
  result(): MeasureResult {
    if (this.cache && this.cache.version === this.version) return this.cache.result;
    const twoSidedN = this.twoSidedQuanta;
    const per = (sum: number, n: number) => (n > 0 ? sum / n : Number.NaN);
    const trades = this.tradeQty.length;
    const returns1 = this.second.mid.length;
    const result: MeasureResult = {
      spread1: { value: per(this.oneTick, twoSidedN), samples: twoSidedN },
      touchQueue: { value: median(this.touchQty.view()), samples: this.touchQty.length },
      depth1: { value: per(this.depthSum[0], twoSidedN), samples: twoSidedN },
      depth5: { value: per(this.depthSum[1], twoSidedN), samples: twoSidedN },
      depth10: { value: per(this.depthSum[2], twoSidedN), samples: twoSidedN },
      imb1: { value: per(this.imbSum, this.imbCount), samples: this.imbCount },
      tradeSize: { value: median(this.tradeQty.view()), samples: trades },
      signAcf: { value: meanAutocorrelation(this.signs.view(), ACF_LAGS[0], ACF_LAGS[1]), samples: trades },
      vol60: { value: populationStd(this.minute.mid.view()), samples: this.minute.mid.length },
      beta1: { value: slope(this.second.ref.view(), this.second.mid.view()), samples: returns1 },
      vpin: { value: per(this.vpinSum, this.vpinCount), samples: this.vpinCount },
      otr: { value: this.otr, samples: trades },
    };
    this.cache = { version: this.version, result };
    return result;
  }
}

/**
 * Where the simulated value sits against the real one on the log scale of the comparison, centred on the real
 * value: −1 at ÷`span`, 0 equal, +1 at ×`span` (clamped). Null when the ratio has no meaning (a value missing,
 * zero, or of the opposite sign to the other).
 */
export function ratioPosition(real: number, sim: number, span = 16): { position: number; clamped: boolean } | null {
  if (!(real === real) || !(sim === sim) || real === 0 || sim === 0 || Math.sign(real) !== Math.sign(sim)) return null;
  const k = Math.log(sim / real) / Math.log(span);
  return { position: Math.max(-1, Math.min(1, k)), clamped: Math.abs(k) > 1 };
}
