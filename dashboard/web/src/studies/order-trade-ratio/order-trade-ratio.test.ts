import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput } from "../types";
import orderTradeRatio from "./index";

/** Batch reference: cumulative counts of the usable quanta, differenced over the window. */
function batch(inputs: readonly StudyInput[], window: number) {
  const cum = { trades: [0], messages: [0], rows: [0] };
  for (const input of inputs) {
    const valid = input.bookValid;
    cum.trades.push(cum.trades.at(-1)! + (valid ? input.tradeTo - input.tradeFrom : 0));
    cum.messages.push(cum.messages.at(-1)! + (valid && !Number.isNaN(input.orderMessages) ? input.orderMessages : 0));
    cum.rows.push(cum.rows.at(-1)! + (valid ? input.levelRows : 0));
  }
  const ratio = (series: number[]) =>
    inputs.map((_, i) => {
      const from = Math.max(0, i + 1 - window);
      const trades = cum.trades[i + 1] - cum.trades[from];
      return trades > 0 ? (series[i + 1] - series[from]) / trades : Number.NaN;
    });
  return { exact: ratio(cum.messages), proxy: ratio(cum.rows) };
}

describe("order-trade-ratio", () => {
  it("matches a hand computation, leaving unusable quanta out", () => {
    // 5 s window over 2.5 s quanta: two quanta.
    const source = handSource({ quantumNs: 2_500_000_000 });
    const inputs = handInputs(
      [
        { bid: 0, ask: 1, orderMessages: 12, levelRows: 4 }, // no trade yet: no value
        { bid: 0, ask: 1, orderMessages: 8, levelRows: 2, trades: [[1, 5], [1, 3]] }, // 20 / 2 and 6 / 2
        { bid: 0, ask: 1, orderMessages: 30, levelRows: 9, trades: [[-1, 1]] }, // (8 + 30) / 3 and (2 + 9) / 3
        { bid: 0, ask: 1, orderMessages: 50, levelRows: 50, trades: [[1, 1]], bookValid: false }, // left out: 30 / 1 and 9 / 1
        { bid: 0, ask: 1, orderMessages: 3, levelRows: 1 }, // window holds the unusable quantum and this one: no trade
      ],
      source.quantumNs,
    );
    const { out, progress } = trace(orderTradeRatio, { windowS: 5 }, source, inputs);
    expect([...out.exact]).toEqual([Number.NaN, 10, 38 / 3, 30, Number.NaN]);
    expect([...out.proxy]).toEqual([Number.NaN, 3, 11 / 3, 9, Number.NaN]);
    expect([...progress.exact]).toEqual([0.5, 1, 1, 1, 1]);
  });

  it.each([60, 300])("incremental equals batch over a long session, window %i s", (windowS) => {
    const session = recordSession({ seed: 27, quanta: 9000, gaps: [[2000, 2600]] });
    const { out } = trace(orderTradeRatio, { windowS }, session.source, session.inputs);
    const reference = batch(session.inputs, Math.round((windowS * 1e9) / session.source.quantumNs));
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
