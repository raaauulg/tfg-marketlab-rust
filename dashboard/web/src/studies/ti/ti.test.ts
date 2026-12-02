import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import ti from "./index";

/** Batch reference: cumulative buy and sell volume per quantum, differenced over the window. */
function batch(session: ReturnType<typeof recordSession>, windowS: number): Float64Array {
  const { inputs, trades, source } = session;
  const window = Math.round((windowS * 1e9) / source.quantumNs);
  const cumBuy = [0];
  const cumSell = [0];
  for (const input of inputs) {
    let b = 0;
    let s = 0;
    for (let i = input.tradeFrom; i < input.tradeTo; i++) {
      if (trades.a[i] > 0) b += trades.q[i];
      else s += trades.q[i];
    }
    cumBuy.push(cumBuy[cumBuy.length - 1] + b);
    cumSell.push(cumSell[cumSell.length - 1] + s);
  }
  return Float64Array.from(inputs, (_, i) => {
    const from = Math.max(0, i + 1 - window);
    const b = cumBuy[i + 1] - cumBuy[from];
    const s = cumSell[i + 1] - cumSell[from];
    return b + s > 0 ? (b - s) / (b + s) : 0;
  });
}

describe("ti", () => {
  it("matches a hand computation, the window sliding out old trades", () => {
    // Window of 0.3 s = 3 quanta (the parameter is clamped to 1 s by its range, so use a 400 ms quantum: 1 s = 3 quanta).
    const source = handSource({ quantumNs: 400_000_000 });
    const inputs = handInputs(
      [
        { bid: 0, ask: 1, trades: [[1, 30]] }, // B 30, S 0 → 1
        { bid: 0, ask: 1, trades: [[-1, 10]] }, // B 30, S 10 → 0.5
        { bid: 0, ask: 1 }, // unchanged → 0.5
        { bid: 0, ask: 1, trades: [[-1, 20], [1, 5]] }, // first quantum left: B 5, S 30 → −5/7
        { bid: 0, ask: 1 }, // B 5, S 20 → −0.6
        { bid: 0, ask: 1 }, // B 5, S 20 → −0.6
        { bid: 0, ask: 1 }, // nothing in the window → 0
      ],
      source.quantumNs,
    );
    const { out, progress } = trace(ti, { windowS: 1 }, source, inputs);
    // round(1 s / 0.4 s) = 3 quanta.
    expect([...out.ti]).toEqual([1, 0.5, 0.5, -25 / 35, -0.6, -0.6, 0]);
    expect([...progress.ti]).toEqual([1 / 3, 2 / 3, 1, 1, 1, 1, 1]);
  });

  it.each([1, 5, 30, 300])("incremental equals batch over a long session, window %i s", (windowS) => {
    const session = recordSession({ seed: 21, quanta: 12_000 });
    const mine = trace(ti, { windowS }, session.source, session.inputs).out.ti;
    expect(firstDifference(mine, batch(session, windowS))).toBe(-1);
    expect(Math.max(...mine)).toBeLessThanOrEqual(1);
    expect(Math.min(...mine)).toBeGreaterThanOrEqual(-1);
  });

  it("is warming until one full window has elapsed, and gives the partial-window value meanwhile", () => {
    const session = recordSession({ seed: 5, quanta: 80 });
    const { run, progress, out } = trace(ti, { windowS: 5 }, session.source, session.inputs.slice(0, 49));
    expect(run.state(0)).toEqual({ state: "warming", progress: 49 / 50 });
    expect(progress.ti[9]).toBeCloseTo(0.2, 12);
    expect(Number.isFinite(out.ti[9])).toBe(true);
    run.push(session.inputs[49]);
    expect(run.state(0)).toEqual({ state: "defined" });
  });

  it("follows the quantum of the source: the window is in seconds, not in quanta", () => {
    const session = recordSession({ seed: 8, quanta: 2000, quantumNs: 50_000_000 });
    const mine = trace(ti, { windowS: 5 }, session.source, session.inputs).out.ti;
    expect(firstDifference(mine, batch(session, 5))).toBe(-1);
  });
});
