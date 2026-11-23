import { describe, expect, it } from "vitest";
import { testFeed, testFrame, testStore } from "../flow-by-agent/testing";
import { BasisEstimator, basisBp, finiteMean, firstReferenceNs, perpSeries } from "./perpData";

/** One second without prints of the perpetual, then one with a print at 14 ticks; the mid stays at 1. */
function session(refBase: number | undefined) {
  const store = testStore(testFeed([["zi", 1]], refBase === undefined ? {} : { ref_base_ticks: refBase }));
  store.applyFrame(testFrame(0, 10), 0);
  store.applyFrame(testFrame(10, 10, { refs: [[0, 14]] }), 0);
  return store;
}

describe("perpetual vs spot", () => {
  it("measures V − mid in basis points of the mid", () => {
    // Price base 1000: mid 1100 ticks; V = 112 − 12 = 100 = mid.
    expect(basisBp(112, 100, 1000, 12)).toBe(0);
    expect(basisBp(113, 100, 1000, 12)).toBeCloseTo((1 / 1100) * 1e4, 12);
    expect(basisBp(110, 100, 1000, 12)).toBeCloseTo((-2 / 1100) * 1e4, 12);
    expect(basisBp(Number.NaN, 100, 1000, 12)).toBeNaN();
  });

  it("has no basis before the first print of the perpetual", () => {
    const store = session(12);
    expect(firstReferenceNs(store)).toBe(1.05e9);
    const series = perpSeries(store, 20, 12);
    expect(series.t).toHaveLength(20);
    for (let i = 0; i < 10; i++) expect(series.bp[i]).toBeNaN();
    // V = 14 − 12 = 2 ticks against a mid of 1: one tick over 1001.
    for (let i = 10; i < 20; i++) expect(series.bp[i]).toBeCloseTo((1 / 1001) * 1e4, 9);
    expect(series.mid[19]).toBeCloseTo(10.01, 9);
    expect(series.v[19]).toBeCloseTo(10.02, 9);
    expect(finiteMean(series.bp)).toBeCloseTo((1 / 1001) * 1e4, 9);
  });

  it("estimates the basis from the session when the feed does not give it", () => {
    const store = session(undefined);
    expect(store.feed.ref_base_ticks).toBeUndefined();
    const estimator = new BasisEstimator();
    // Ten quanta after the print, each with reference − mid = 14 − 1.
    expect(estimator.update(store)).toBe(13);
    expect(estimator.samples).toBe(10);
    store.applyFrame(testFrame(20, 10, { bid: 2, ask: 4, refs: [[0, 18]] }), 0);
    // Ten more at 18 − 3 = 15: the mean is 14.
    expect(estimator.update(store)).toBe(14);
    const series = perpSeries(store, 30, estimator.value);
    expect(finiteMean(series.bp)).toBeCloseTo(((-1 / 1001) * 1e4 + (1 / 1003) * 1e4) / 2, 9);
  });
});
