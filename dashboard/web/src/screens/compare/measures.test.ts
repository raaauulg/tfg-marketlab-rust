// The measures of the comparison against references written here from the definitions alone (they share no
// code with `measures.ts`), on hand cases and on a recorded toy market with stretches left out.

import { describe, expect, it } from "vitest";
import { recordSession } from "../../studies/testing/session";
import type { StudyInput } from "../../studies/types";
import { MEASURE_IDS, meanAutocorrelation, median, populationStd, ratioPosition, slope, SpanMeasures, type MeasureId } from "./measures";
import { quantumInvalid, type Interval } from "./spans";

function close(a: number, b: number, relative = 1e-9): boolean {
  if (a !== a || b !== b) return a !== a && b !== b;
  return Math.abs(a - b) <= Math.max(1e-12, relative * Math.max(Math.abs(a), Math.abs(b)));
}

describe("the statistics of the measures, on hand cases", () => {
  it("median, standard deviation and slope", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
    expect(populationStd([2, 4, 4, 4, 5, 5, 7, 9])).toBe(2);
    expect(populationStd([1])).toBeNaN();
    expect(slope([1, 2, 3, 4], [3, 5, 7, 9])).toBeCloseTo(2, 12);
    expect(slope([1, 1, 1], [1, 2, 3])).toBeNaN();
  });

  it("the mean autocorrelation over a range of lags", () => {
    // An alternating sequence: +1 at even lags, about −1 at odd ones (the sample autocorrelation shrinks by (n − k) / n).
    const n = 1000;
    const alternating = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 1 : -1));
    let expected = 0;
    for (let k = 10; k <= 100; k++) expected += ((k % 2 === 0 ? 1 : -1) * (n - k)) / n;
    expected /= 91;
    expect(meanAutocorrelation(alternating, 10, 100)).toBeCloseTo(expected, 12);
    // Runs of 200 equal signs: strongly positive.
    const runs = Array.from({ length: n }, (_, i) => (Math.floor(i / 200) % 2 === 0 ? 1 : -1));
    expect(meanAutocorrelation(runs, 10, 100)).toBeGreaterThan(0.5);
    expect(meanAutocorrelation(runs.slice(0, 100), 10, 100)).toBeNaN();
    expect(meanAutocorrelation(new Array(500).fill(1), 10, 100)).toBeNaN();
  });

  it("the position of the simulated value on the log scale centred on the real one", () => {
    expect(ratioPosition(2, 2)).toEqual({ position: 0, clamped: false });
    expect(ratioPosition(1, 4)?.position).toBeCloseTo(0.5, 12);
    expect(ratioPosition(4, 1)?.position).toBeCloseTo(-0.5, 12);
    expect(ratioPosition(1, 100)).toEqual({ position: 1, clamped: true });
    expect(ratioPosition(-0.2, -0.4)?.position).toBeCloseTo(0.25, 12);
    expect(ratioPosition(0.2, -0.4)).toBeNull();
    expect(ratioPosition(0, 1)).toBeNull();
    expect(ratioPosition(Number.NaN, 1)).toBeNull();
  });
});

/** The twelve measures written from their definitions, over a list of inputs and a validity per quantum. */
function reference(inputs: readonly StudyInput[], valid: (input: StudyInput) => boolean, priceBase: number, lot: number, vpin: number[], otr: number[]): Record<MeasureId, number> {
  let twoSided = 0;
  let oneTick = 0;
  const queue: number[] = [];
  const depth = [0, 0, 0];
  const imb: number[] = [];
  const sizes: number[] = [];
  const signs: number[] = [];
  const vpinValues: number[] = [];
  let lastOtr = Number.NaN;
  inputs.forEach((input, i) => {
    if (!valid(input)) return;
    if (Number.isFinite(input.bid) && Number.isFinite(input.ask)) {
      twoSided++;
      if (input.ask - input.bid === 1) oneTick++;
      queue.push(input.bidQty * lot, input.askQty * lot);
      const mid = (input.bid + input.ask) / 2;
      const midAbs = priceBase + mid;
      [1, 5, 10].forEach((band, b) => {
        let bidSum = 0;
        let askSum = 0;
        for (let j = 0; j < input.book.bids.length; j++) if (((mid - input.book.bids.prices[j]) / midAbs) * 1e4 <= band) bidSum += input.book.bids.qtys[j];
        for (let j = 0; j < input.book.asks.length; j++) if (((input.book.asks.prices[j] - mid) / midAbs) * 1e4 <= band) askSum += input.book.asks.qtys[j];
        depth[b] += ((bidSum + askSum) / 2) * lot;
      });
      if (input.bidQty + input.askQty > 0) imb.push(Math.abs(input.bidQty - input.askQty) / (input.bidQty + input.askQty));
    }
    for (let k = input.tradeFrom; k < input.tradeTo; k++) {
      sizes.push(input.trades.q[k] * lot);
      signs.push(input.trades.a[k] > 0 ? 1 : -1);
    }
    if (Number.isFinite(vpin[i])) vpinValues.push(vpin[i]);
    if (Number.isFinite(otr[i])) lastOtr = otr[i];
  });
  const sortedMedian = (values: number[]) => {
    const s = [...values].sort((a, b) => a - b);
    return s.length === 0 ? Number.NaN : s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  };
  // Sign autocorrelation, lag by lag.
  const n = signs.length;
  const m = signs.reduce((a, b) => a + b, 0) / n;
  const c = (k: number) => signs.slice(0, n - k).reduce((sum, s, i) => sum + (s - m) * (signs[i + k] - m), 0) / n;
  let acf = 0;
  for (let k = 10; k <= 100; k++) acf += c(k) / c(0);
  acf /= 91;
  // Returns over whole periods whose every quantum is valid.
  const returns = (period: number, withRef: boolean) => {
    const out: Array<[number, number]> = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      if ((input.q + 1) % period !== 0 || i < period) continue;
      const before = inputs[i - period];
      let clean = true;
      for (let j = i - period; j <= i; j++) if (!valid(inputs[j])) clean = false;
      if (!clean) continue;
      const r = Math.log((priceBase + input.mid) / (priceBase + before.mid)) * 1e4;
      const p = withRef ? Math.log((priceBase + input.ref) / (priceBase + before.ref)) * 1e4 : 0;
      out.push([r, p]);
    }
    return out;
  };
  const minute = returns(600, false).map(([r]) => r);
  const mean = minute.reduce((a, b) => a + b, 0) / minute.length;
  const vol = Math.sqrt(minute.reduce((sum, r) => sum + (r - mean) ** 2, 0) / minute.length);
  const second = returns(10, true);
  const mx = second.reduce((sum, [, p]) => sum + p, 0) / second.length;
  const my = second.reduce((sum, [r]) => sum + r, 0) / second.length;
  const beta = second.reduce((sum, [r, p]) => sum + (p - mx) * (r - my), 0) / second.reduce((sum, [, p]) => sum + (p - mx) ** 2, 0);
  return {
    spread1: oneTick / twoSided,
    touchQueue: sortedMedian(queue),
    depth1: depth[0] / twoSided,
    depth5: depth[1] / twoSided,
    depth10: depth[2] / twoSided,
    imb1: imb.reduce((a, b) => a + b, 0) / imb.length,
    tradeSize: sortedMedian(sizes),
    signAcf: acf,
    vol60: vol,
    beta1: beta,
    vpin: vpinValues.reduce((a, b) => a + b, 0) / vpinValues.length,
    otr: lastOtr,
  };
}

describe("the measures of a span against their definitions", () => {
  const quanta = 6000;
  const session = recordSession({ seed: 11, quanta, volumePerQuantum: 20_000 });
  const { inputs, source } = session;
  const quantumNs = source.quantumNs;
  // Two stretches without a valid book, in ns, as a real tape gives them; one starts and ends inside quanta.
  const invalid: Interval[] = [
    [1234.05e9 / 10, 1302e8],
    [3600e8, 3655e8],
  ];
  const valid = (input: StudyInput) => !quantumInvalid(invalid, input.endNs, quantumNs);
  const vpin = inputs.map((_, i) => (i < 500 ? Number.NaN : 0.2 + 0.1 * Math.sin(i / 50)));
  const otr = inputs.map((_, i) => (i < 300 ? Number.NaN : 5 + (i % 7)));

  it("leaves out the quanta that overlap a stretch without a valid book", () => {
    const measures = new SpanMeasures({ priceBase: source.priceBase, lotSize: source.lotSize, quantumNs });
    inputs.forEach((input, i) => measures.push(input, valid(input), vpin[i], otr[i]));
    const left = inputs.filter((input) => !valid(input)).length;
    // 123.405 s to 130.2 s touches quanta 1234 to 1301; 360 s to 365.5 s quanta 3600 to 3654.
    expect(left).toBe(68 + 55);
    expect(measures.invalidQuanta).toBe(left);
    expect(measures.validQuanta).toBe(quanta - left);
  });

  it("gives every measure as its definition does", () => {
    const measures = new SpanMeasures({ priceBase: source.priceBase, lotSize: source.lotSize, quantumNs });
    inputs.forEach((input, i) => measures.push(input, valid(input), vpin[i], otr[i]));
    const mine = measures.result();
    const expected = reference(inputs, valid, source.priceBase, source.lotSize, vpin, otr);
    const differ = MEASURE_IDS.filter((id) => !close(mine[id].value, expected[id], 1e-9)).map((id) => `${id}: ${mine[id].value} ≠ ${expected[id]}`);
    expect(differ).toEqual([]);
    for (const id of MEASURE_IDS) expect(Number.isFinite(mine[id].value), id).toBe(true);
    // The toy market is a real one in miniature: one-tick spreads, trades of both signs, a perpetual that leads.
    expect(mine.spread1.value).toBeGreaterThan(0.5);
    expect(mine.vol60.samples).toBeGreaterThanOrEqual(7);
  });

  it("starts again after a reset, and is the same over the quanta that follow", () => {
    const measures = new SpanMeasures({ priceBase: source.priceBase, lotSize: source.lotSize, quantumNs });
    inputs.slice(0, 2000).forEach((input, i) => measures.push(input, valid(input), vpin[i], otr[i]));
    measures.reset();
    expect(measures.result().spread1.value).toBeNaN();
    const tail = inputs.slice(2000);
    tail.forEach((input, i) => measures.push(input, valid(input), vpin[2000 + i], otr[2000 + i]));
    const expected = reference(tail, valid, source.priceBase, source.lotSize, vpin.slice(2000), otr.slice(2000));
    const mine = measures.result();
    expect(MEASURE_IDS.filter((id) => !close(mine[id].value, expected[id], 1e-9))).toEqual([]);
  });
});
