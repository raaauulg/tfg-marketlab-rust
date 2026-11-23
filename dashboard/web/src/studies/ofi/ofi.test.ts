import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput } from "../types";
import ofi from "./index";

/** The event of Cont, Kukanov and Stoikov between two touches; null when a side is missing in either. */
function event(before: StudyInput, after: StudyInput): number | null {
  const sides = [before.bid, before.ask, after.bid, after.ask];
  if (sides.some((x) => Number.isNaN(x))) return null;
  return (
    (after.bid >= before.bid ? after.bidQty : 0) -
    (after.bid <= before.bid ? before.bidQty : 0) -
    (after.ask <= before.ask ? after.askQty : 0) +
    (after.ask >= before.ask ? before.askQty : 0)
  );
}

/**
 * Batch reference, written from the bar clock of the reference pipeline rather than from the study: bar j is
 * closed at step j with the touch of step j − 1, so its cumulative OFI C_j is the sum of the events between
 * consecutive touches up to step j − 1. At step i the reported sum is C_i − C_(i+1−m) and the variance is the
 * EWMA, from its first term, of (C_j − C_(j−m))² for j ≥ m.
 */
function batch(inputs: readonly StudyInput[], windowS: number, halfLifeS: number, quantumNs: number) {
  const dt = quantumNs / 1e9;
  const m = Math.round(windowS / dt);
  const alpha = 1 - 2 ** (-dt / halfLifeS);
  const C: number[] = [];
  let running = 0;
  // Last touch that closed a bar (an observation of a step, NaN sides included).
  for (let j = 0; j < inputs.length; j++) {
    if (j >= 2) {
      const e = event(inputs[j - 2], inputs[j - 1]);
      if (e !== null) running += e;
    }
    C.push(running);
  }
  const sums: number[] = [];
  const z: number[] = [];
  let variance = Number.NaN;
  for (let i = 0; i < inputs.length; i++) {
    if (i >= m) {
      const x = C[i] - C[i - m];
      variance = Number.isNaN(variance) ? x * x : variance + alpha * (x * x - variance);
    }
    const sum = i + 1 >= m ? C[i] - C[i + 1 - m] : Number.NaN;
    sums.push(sum);
    z.push(!Number.isNaN(variance) && variance > 0 && !Number.isNaN(sum) ? sum / Math.sqrt(variance) : Number.NaN);
  }
  return { sums, z };
}

describe("ofi", () => {
  it("matches a hand computation of the events, one bar behind", () => {
    // 1 s window over 0.5 s quanta: m = 2 bars, so the reported sum holds a single event.
    const source = handSource({ quantumNs: 500_000_000, lotSize: 1 });
    const inputs = handInputs(
      [
        { bid: 10, ask: 11, bidQty: 5, askQty: 4 }, // step 0
        { bid: 10, ask: 11, bidQty: 7, askQty: 4 }, // bid queue +2
        { bid: 11, ask: 12, bidQty: 3, askQty: 6 }, // both up: +3 (new bid) + 4 (old ask)
        { bid: 11, ask: 12, bidQty: 3, askQty: 6 }, // nothing
        { bid: 10, ask: 11, bidQty: 2, askQty: 1 }, // both down: −3 (old bid) − 1 (new ask)
        {}, // empty book: no event
        { bid: 10, ask: 11, bidQty: 2, askQty: 1 },
      ],
      source.quantumNs,
    );
    const { out, progress } = trace(ofi, { windowS: 1, halfLifeS: 30 }, source, inputs);
    // Value at step i is the event between steps i − 2 and i − 1 (the bar clock lags one step).
    expect([...out.ofi]).toEqual([Number.NaN, 0, 2, 7, 0, -4, 0]);
    expect(progress.ofi[0]).toBe(0.5);
    expect(progress.ofi[1]).toBe(1);
    // Variance: sums of two bars, from step 2 on: (0+2)², then EWMA.
    const alpha = 1 - 2 ** (-0.5 / 30);
    let v = 4; // step 2: C2 − C0 = 2 − 0
    expect(out.z[2]).toBe(1);
    v = v + alpha * (81 - v); // step 3: C3 − C1 = 9 − 0
    expect(out.z[3]).toBe(7 / Math.sqrt(v));
  });

  it.each([
    [1, 1800],
    [5, 1800],
    [1, 300],
  ])("incremental equals batch over a long session, window %s s, half-life %s s", (windowS, halfLifeS) => {
    const session = recordSession({ seed: 33, quanta: 9000 });
    const { out } = trace(ofi, { windowS, halfLifeS }, session.source, session.inputs);
    const reference = batch(session.inputs, windowS, halfLifeS, session.source.quantumNs);
    const lots = Float64Array.from(reference.sums, (x) => x * session.source.lotSize);
    expect(firstDifference(out.ofi, lots)).toBe(-1);
    expect(firstDifference(out.z, reference.z, 1e-12)).toBe(-1);
    // The touch does change: the z-score is not trivially zero.
    expect(Math.max(...out.z.filter((x) => !Number.isNaN(x)).map(Math.abs))).toBeGreaterThan(1);
  });

  it("warms the z-score for one half-life", () => {
    const session = recordSession({ seed: 4, quanta: 3100 });
    const { run } = trace(ofi, { windowS: 1, halfLifeS: 300 }, session.source, session.inputs.slice(0, 2999));
    expect(run.state(0)).toEqual({ state: "warming", progress: 2999 / 3000 });
    expect(run.state(1)).toEqual({ state: "defined" });
    run.push(session.inputs[2999]);
    expect(run.state(0)).toEqual({ state: "defined" });
  });
});
