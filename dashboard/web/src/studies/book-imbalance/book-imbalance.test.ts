import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput, StudySource } from "../types";
import bookImbalance from "./index";

/** Batch reference: levels as arrays of objects, sorted from the touch outwards, then plain reductions. */
function batch(inputs: readonly StudyInput[], source: StudySource, levels: number, rangeBp: number, decayBp: number) {
  const imb1: number[] = [];
  const imb5: number[] = [];
  const imbw: number[] = [];
  const ratio = (b: number, a: number): number => (b + a > 0 ? (b - a) / (b + a) : 0);
  for (const input of inputs) {
    if (!input.bookValid || Number.isNaN(input.bid) || Number.isNaN(input.ask)) {
      imb1.push(Number.NaN);
      imb5.push(Number.NaN);
      imbw.push(Number.NaN);
      continue;
    }
    const side = (view: StudyInput["book"]["bids"], descending: boolean) =>
      Array.from({ length: view.length }, (_, i) => ({ price: view.prices[i], qty: view.qtys[i] })).sort((x, y) =>
        descending ? y.price - x.price : x.price - y.price,
      );
    const bids = side(input.book.bids, true);
    const asks = side(input.book.asks, false);
    imb1.push(ratio(bids[0].qty, asks[0].qty));
    const sum = (rows: typeof bids): number => rows.reduce((total, row) => total + row.qty, 0);
    imb5.push(ratio(sum(bids.slice(0, levels)), sum(asks.slice(0, levels))));
    const mid = (bids[0].price + asks[0].price) / 2;
    const weigh = (rows: typeof bids): number =>
      rows.reduce((total, row) => {
        const d = (Math.abs(row.price - mid) / (source.priceBase + mid)) * 1e4;
        return d <= rangeBp ? total + Math.exp(-d / decayBp) * row.qty : total;
      }, 0);
    imbw.push(ratio(weigh(bids), weigh(asks)));
  }
  return { imb1, imb5, imbw };
}

describe("book-imbalance", () => {
  const source = handSource();

  it("matches a hand computation at the touch, over the first levels and weighted by closeness", () => {
    const inputs = handInputs([
      {
        bid: 100,
        ask: 101,
        bidQty: 30,
        askQty: 10,
        bids: [[100, 30], [99, 10], [-3000, 500]],
        asks: [[101, 10], [103, 50], [4000, 900]],
      },
    ]);
    const { out, run } = trace(bookImbalance, { levels: 2, rangeBp: 2, decayBp: 1 }, source, inputs);
    expect(out.imb1[0]).toBe(0.5); // (30 − 10) / 40
    expect(out.imb5[0]).toBe(-0.2); // (40 − 60) / 100
    // Distances from the mid 100.5, in bp of 8 500 100.5 ticks: 0.5, 1.5 ticks on the bid; 0.5, 2.5 on the ask.
    // The far levels are beyond 2 bp (1 700 ticks) and do not count.
    const bp = (ticks: number): number => (ticks / 8_500_100.5) * 1e4;
    const wb = Math.exp(-bp(0.5)) * 30 + Math.exp(-bp(1.5)) * 10;
    const wa = Math.exp(-bp(0.5)) * 10 + Math.exp(-bp(2.5)) * 50;
    expect(out.imbw[0]).toBeCloseTo((wb - wa) / (wb + wa), 14);
    expect(run.state(0)).toEqual({ state: "defined" });
  });

  it("is 0 when both sums are 0 and has no value while a side is empty or the book is unusable", () => {
    const inputs = handInputs([
      { ask: 101, askQty: 5 },
      { bid: 100, ask: 101, bidQty: 7, askQty: 7 },
      { bid: 100, ask: 101, bidQty: 9, askQty: 1, bookValid: false },
      { bid: 100 },
    ]);
    const { out, progress } = trace(bookImbalance, {}, source, inputs);
    expect([...out.imb1]).toEqual([Number.NaN, 0, Number.NaN, Number.NaN]);
    expect([...progress.imb1]).toEqual([0, 1, 1, 1]);
  });

  it("incremental equals batch over a long session, gaps included", () => {
    const session = recordSession({ seed: 41, quanta: 6000, gaps: [[1000, 1200]] });
    const { out } = trace(bookImbalance, { levels: 5, rangeBp: 5, decayBp: 1 }, session.source, session.inputs);
    const reference = batch(session.inputs, session.source, 5, 5, 1);
    expect(firstDifference(out.imb1, reference.imb1)).toBe(-1);
    expect(firstDifference(out.imb5, reference.imb5)).toBe(-1);
    expect(firstDifference(out.imbw, reference.imbw, 1e-12)).toBe(-1);
    expect(Number.isNaN(out.imb1[1100])).toBe(true);
    for (const series of Object.values(out)) {
      for (const value of series) if (value === value) expect(Math.abs(value)).toBeLessThanOrEqual(1);
    }
    // The market of the test does leave the book one-sided now and then.
    const oneSided = session.inputs.filter((input) => Number.isNaN(input.bid) || Number.isNaN(input.ask)).length;
    expect(oneSided).toBeGreaterThan(0);
  });
});
