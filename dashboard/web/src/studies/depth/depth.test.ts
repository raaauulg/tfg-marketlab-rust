import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput, StudySource } from "../types";
import depth from "./index";

/** Batch reference, written as the depth moments of the calibration: notional per level, then masked sums. */
function batch(inputs: readonly StudyInput[], source: StudySource) {
  const out: Record<string, number[]> = {};
  for (const output of depth.outputs) out[output.id] = [];
  for (const input of inputs) {
    if (!input.bookValid || Number.isNaN(input.bid) || Number.isNaN(input.ask)) {
      for (const output of depth.outputs) out[output.id].push(Number.NaN);
      continue;
    }
    const mid = source.priceBase + (input.bid + input.ask) / 2;
    const rows = (view: StudyInput["book"]["bids"], sign: number) =>
      Array.from({ length: view.length }, (_, i) => {
        const price = source.priceBase + view.prices[i];
        return { notional: price * source.tickSize * view.qtys[i] * source.lotSize, bp: ((sign * (mid - price)) / mid) * 1e4 };
      });
    const bids = rows(input.book.bids, 1);
    const asks = rows(input.book.asks, -1);
    for (const x of [1, 5, 10]) {
      const within = (side: typeof bids): number => side.filter((row) => row.bp <= x).reduce((sum, row) => sum + row.notional, 0);
      out[`bid${x}`].push(within(bids));
      out[`ask${x}`].push(within(asks));
      out[`d${x}`].push(0.5 * (within(bids) + within(asks)));
    }
  }
  return out;
}

describe("depth", () => {
  it("matches a hand computation: a level counts for a band when its distance is at most the band", () => {
    // Mid at absolute 10 000 ticks (100 quote units): 1 bp = 1 tick, so the bands are easy to see.
    const source = handSource({ priceBase: 10_000, tickSize: 0.01, lotSize: 0.001 });
    const inputs = handInputs([
      {
        bid: -0.5,
        ask: 0.5,
        // Distances from the mid: 0.5, 1 (exactly on the 1 bp band), 4.5, 10.5 bp.
        bids: [[-0.5, 1000], [-1, 2000], [-4.5, 3000], [-10.5, 4000]],
        asks: [[0.5, 500], [6, 700], [9.5, 900]],
      },
    ]);
    const { out } = trace(depth, {}, source, inputs);
    const quote = (ticks: number, lots: number): number => (10_000 + ticks) * 0.01 * lots * 0.001;
    const bid1 = quote(-0.5, 1000) + quote(-1, 2000);
    const bid5 = bid1 + quote(-4.5, 3000);
    const ask1 = quote(0.5, 500);
    const ask10 = ask1 + quote(6, 700) + quote(9.5, 900);
    expect(out.bid1[0]).toBeCloseTo(bid1, 9);
    expect(out.bid5[0]).toBeCloseTo(bid5, 9);
    expect(out.bid10[0]).toBeCloseTo(bid5, 9); // the level at 10.5 bp is outside
    expect(out.ask1[0]).toBeCloseTo(ask1, 9);
    expect(out.ask5[0]).toBeCloseTo(ask1, 9);
    expect(out.ask10[0]).toBeCloseTo(ask10, 9);
    expect(out.d1[0]).toBeCloseTo(0.5 * (bid1 + ask1), 9);
    expect(out.d10[0]).toBeCloseTo(0.5 * (bid5 + ask10), 9);
  });

  it("has no value while a side is empty or the book is unusable", () => {
    const inputs = handInputs([{ bid: 0 }, { bid: 0, ask: 1 }, { bid: 0, ask: 1, bookValid: false }]);
    const { out, progress } = trace(depth, {}, handSource(), inputs);
    expect(Number.isNaN(out.d1[0])).toBe(true);
    expect(out.d1[1]).toBeGreaterThan(0);
    expect(Number.isNaN(out.d1[2])).toBe(true);
    expect([...progress.d1]).toEqual([0, 1, 1]);
  });

  it("incremental equals batch over a long session", () => {
    const session = recordSession({ seed: 51, quanta: 6000, gaps: [[300, 320]] });
    const { out } = trace(depth, {}, session.source, session.inputs);
    const reference = batch(session.inputs, session.source);
    for (const output of depth.outputs) {
      expect(firstDifference(out[output.id], reference[output.id], 1e-12), output.id).toBe(-1);
    }
    // Bands nest: more distance never means less depth.
    for (let i = 0; i < 6000; i++) {
      if (out.d1[i] !== out.d1[i]) continue;
      expect(out.d5[i]).toBeGreaterThanOrEqual(out.d1[i]);
      expect(out.d10[i]).toBeGreaterThanOrEqual(out.d5[i]);
    }
    // The bands of the test market really differ.
    expect(out.d10.some((value, i) => value > out.d1[i] * 1.5)).toBe(true);
  });
});
