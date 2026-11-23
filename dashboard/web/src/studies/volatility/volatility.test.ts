import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput, StudySource } from "../types";
import volatility from "./index";

/**
 * Batch reference. Bar j holds the mid of step j − 1 (none for bar 0); r_j = 10⁴ ln(M_j / M_(j−lag)) is the
 * one-second return; rv over the window is sqrt(windowS × mean of the r² of the last `window` bars). The
 * session statistic is the population standard deviation of the returns between consecutive whole multiples
 * of `windowS` of session time.
 */
function batch(inputs: readonly StudyInput[], source: StudySource, windowS: number) {
  const dt = source.quantumNs / 1e9;
  const lag = Math.round(1 / dt);
  const window = Math.round(windowS / dt);
  const bars = inputs.map((_, j) => (j === 0 ? Number.NaN : source.priceBase + inputs[j - 1].mid));
  const r2 = bars.map((m, j) => (j >= lag && m === m && bars[j - lag] === bars[j - lag] ? (1e4 * Math.log(m / bars[j - lag])) ** 2 : Number.NaN));
  const rv = r2.map((_, i) => {
    const slice = r2.slice(Math.max(0, i - window + 1), i + 1).filter((x) => x === x);
    return slice.length > 0 ? Math.sqrt((windowS * slice.reduce((a, b) => a + b, 0)) / slice.length) : Number.NaN;
  });
  const session: number[] = [];
  const returns: number[] = [];
  let previous = Number.NaN;
  inputs.forEach((input) => {
    const mid = source.priceBase + input.mid;
    if (input.endNs % Math.round(windowS * 1e9) === 0 && mid === mid) {
      if (previous === previous) returns.push(1e4 * Math.log(mid / previous));
      previous = mid;
    }
    const n = returns.length;
    const mean = returns.reduce((a, b) => a + b, 0) / n;
    session.push(n >= 2 ? Math.sqrt(returns.reduce((a, b) => a + (b - mean) ** 2, 0) / n) : Number.NaN);
  });
  return { rv, session };
}

describe("volatility", () => {
  it("matches a hand computation on a mid that grows at a constant rate", () => {
    // 1 s quanta: lag 1, window of 10 s = 10 bars. The mid grows by a factor g per quantum, so every one-second
    // return is 10⁴ ln g and rv = sqrt(10) × 10⁴ ln g.
    const source = handSource({ quantumNs: 1_000_000_000, priceBase: 0 });
    const g = 1.0001;
    const quanta = Array.from({ length: 40 }, (_, i) => {
      const mid = 1_000_000 * g ** i;
      return { bid: mid - 0.5, ask: mid + 0.5 };
    });
    const { out, progress } = trace(volatility, { windowS: 10, halfLifeS: 30 }, source, handInputs(quanta, source.quantumNs));
    const r = 1e4 * Math.log(g);
    expect(out.rv60[0]).toBeNaN();
    expect(out.rv60[1]).toBeNaN(); // bar 1 holds the first mid, there is no return yet
    expect(out.rv60[2]).toBeCloseTo(Math.sqrt(10) * r, 9);
    expect(out.rv60[39]).toBeCloseTo(Math.sqrt(10) * r, 9);
    expect(out.ewma[39]).toBeCloseTo(r, 9);
    expect(progress.rv60[10]).toBeCloseTo(9 / 10, 12);
    expect(progress.rv60[11]).toBe(1);
    // Constant returns: the session standard deviation is 0 once two 10 s returns exist (t = 10, 20, 30 s).
    expect(out.session[28]).toBeNaN();
    expect(out.session[29]).toBeCloseTo(0, 9);
  });

  it("gives the session statistic of alternating 60 s moves", () => {
    // 60 s quanta, the mid alternating up and down by 10 bp: returns ±ln(1.001), standard deviation |ln 1.001| × 10⁴.
    const source = handSource({ quantumNs: 60_000_000_000, priceBase: 0 });
    const mids = [1e6, 1.001e6, 1e6, 1.001e6, 1e6, 1.001e6];
    const quanta = mids.map((mid) => ({ bid: mid - 0.5, ask: mid + 0.5 }));
    const { out } = trace(volatility, { windowS: 60, halfLifeS: 300 }, source, handInputs(quanta, source.quantumNs));
    const r = 1e4 * Math.log(1.001);
    expect(out.session[1]).toBeNaN();
    expect(out.session[2]).toBeCloseTo(r, 9);
    expect(out.session[4]).toBeCloseTo(r, 9);
    // Five returns, three up and two down: the mean is r / 5 and the deviation r √(24/25).
    expect(out.session[5]).toBeCloseTo(r * Math.sqrt(24 / 25), 9);
  });

  it.each([60, 30, 120])("incremental equals batch over a long session, window %i s", (windowS) => {
    const session = recordSession({ seed: 17, quanta: 12_000 });
    const { out } = trace(volatility, { windowS, halfLifeS: 300 }, session.source, session.inputs);
    const reference = batch(session.inputs, session.source, windowS);
    expect(firstDifference(out.rv60, reference.rv, 1e-9)).toBe(-1);
    expect(firstDifference(out.session, reference.session, 1e-9)).toBe(-1);
    expect(reference.rv.filter((x) => x > 0).length).toBeGreaterThan(11_000);
  });

  it("carries the mid forward across an empty side, as the reference does", () => {
    const session = recordSession({ seed: 9, quanta: 4000 });
    const empty = session.inputs.filter((input) => Number.isNaN(input.bid) || Number.isNaN(input.ask)).length;
    expect(empty).toBeGreaterThan(0);
    const { out } = trace(volatility, {}, session.source, session.inputs);
    expect(out.rv60.slice(20).every((x) => Number.isFinite(x))).toBe(true);
  });
});
