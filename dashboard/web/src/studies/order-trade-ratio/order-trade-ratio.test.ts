import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput } from "../types";
import orderTradeRatio from "./index";

/** Level updates of every quantum, from the whole books of consecutive inputs, within `bandBp` of the mid. */
function bandedUpdates(inputs: readonly StudyInput[], priceBase: number, bandBp: number): number[] {
  const out: number[] = [];
  let before: { mid: number; levels: Map<string, number> } | null = null;
  for (const input of inputs) {
    if (!input.bookValid || input.mid !== input.mid) {
      out.push(0);
      before = null;
      continue;
    }
    const levels = new Map<string, number>();
    for (let k = 0; k < input.book.bids.length; k++) levels.set(`b${input.book.bids.prices[k]}`, input.book.bids.qtys[k]);
    for (let k = 0; k < input.book.asks.length; k++) levels.set(`a${input.book.asks.prices[k]}`, input.book.asks.qtys[k]);
    let changed = 0;
    if (before) {
      const prev = before;
      const bp = (price: number, mid: number) => (Math.abs(price - mid) / (priceBase + mid)) * 1e4;
      for (const key of new Set([...levels.keys(), ...prev.levels.keys()])) {
        const price = Number(key.slice(1));
        if (bp(price, input.mid) > bandBp || bp(price, prev.mid) > 3 * bandBp) continue;
        if (levels.get(key) !== prev.levels.get(key)) changed++;
      }
    }
    out.push(changed);
    before = { mid: input.mid, levels };
  }
  return out;
}

/** Batch reference: cumulative counts of the usable quanta, differenced over the window. */
function batch(inputs: readonly StudyInput[], window: number, updates: readonly number[]) {
  const cum = { trades: [0], messages: [0], rows: [0] };
  inputs.forEach((input, i) => {
    const valid = input.bookValid;
    cum.trades.push(cum.trades.at(-1)! + (valid ? input.tradeTo - input.tradeFrom : 0));
    cum.messages.push(cum.messages.at(-1)! + (valid && !Number.isNaN(input.orderMessages) ? input.orderMessages : 0));
    cum.rows.push(cum.rows.at(-1)! + updates[i]);
  });
  const ratio = (series: number[]) =>
    inputs.map((_, i) => {
      const from = Math.max(0, i + 1 - window);
      const trades = cum.trades[i + 1] - cum.trades[from];
      return trades > 0 ? (series[i + 1] - series[from]) / trades : Number.NaN;
    });
  return { exact: ratio(cum.messages), proxy: ratio(cum.rows) };
}

describe("order-trade-ratio", () => {
  it("matches a hand computation, counting only the levels within the band and leaving unusable quanta out", () => {
    // 5 s window over 2.5 s quanta: two quanta. Mid 1000 ticks above the price base of 8 500 000: 5 bp is
    // 4 250 ticks, so a level at ±5 000 is outside the band.
    const source = handSource({ quantumNs: 2_500_000_000 });
    const near = (bid: number, ask: number, far: number) => ({ bid: 0, ask: 2000, bids: [[0, bid], [-5000, far]] as [number, number][], asks: [[2000, ask]] as [number, number][] });
    const inputs = handInputs(
      [
        { ...near(1, 1, 1), orderMessages: 12 }, // no previous book, no trade: no value
        { ...near(2, 1, 7), orderMessages: 8, trades: [[1, 5], [1, 3]] }, // the bid changed (the far level is out): 20 / 2 and 1 / 2
        { ...near(3, 4, 7), orderMessages: 30, trades: [[-1, 1]] }, // both changed: (8 + 30) / 3 and (1 + 2) / 3
        { ...near(9, 9, 9), orderMessages: 50, trades: [[1, 1]], bookValid: false }, // left out: 30 / 1 and 2 / 1
        { ...near(1, 1, 1), orderMessages: 3 }, // no previous book again, no trade in the window
      ],
      source.quantumNs,
    );
    const { out, progress } = trace(orderTradeRatio, { windowS: 5 }, source, inputs);
    expect([...out.exact]).toEqual([Number.NaN, 10, 38 / 3, 30, Number.NaN]);
    expect([...out.proxy]).toEqual([Number.NaN, 1 / 2, 3 / 3, 2, Number.NaN]);
    expect([...progress.exact]).toEqual([0.5, 1, 1, 1, 1]);
    // With a band wide enough for the far level, its change counts as well.
    const wide = trace(orderTradeRatio, { windowS: 5, bandBp: 10 }, source, inputs).out.proxy;
    expect(wide[1]).toBe(2 / 2);
  });

  it.each([60, 300])("incremental equals batch over a long session, window %i s", (windowS) => {
    const session = recordSession({ seed: 27, quanta: 9000, gaps: [[2000, 2600]] });
    const { out } = trace(orderTradeRatio, { windowS }, session.source, session.inputs);
    const updates = bandedUpdates(session.inputs, session.source.priceBase, 5);
    const reference = batch(session.inputs, Math.round((windowS * 1e9) / session.source.quantumNs), updates);
    // The band keeps a part of the updates of the whole book, not all and not none.
    const all = session.inputs.reduce((sum, input) => sum + (input.bookValid ? input.levelRows : 0), 0);
    const banded = updates.reduce((sum, x) => sum + x, 0);
    expect(banded).toBeGreaterThan(0);
    expect(banded).toBeLessThanOrEqual(all);
    expect(firstDifference(out.exact, reference.exact)).toBe(-1);
    expect(firstDifference(out.proxy, reference.proxy)).toBe(-1);
    expect(out.proxy[8999]).toBeGreaterThan(1);
  });

  it("gives only the proxy on a source that does not count order messages", () => {
    const session = recordSession({ seed: 6, quanta: 1200, orderCounts: false });
    const { run, out } = trace(orderTradeRatio, {}, session.source, session.inputs);
    expect(run.state(0)).toEqual({ state: "unavailable", reason: "study.unavailable.orderCounts" });
    expect(run.state(1)).toEqual({ state: "defined" });
    expect(run.primaryIndex()).toBe(1);
    expect(out.exact.every((x) => Number.isNaN(x))).toBe(true);
    expect(Number.isFinite(out.proxy[1199])).toBe(true);
  });
});
