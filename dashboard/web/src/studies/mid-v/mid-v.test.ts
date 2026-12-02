import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput, StudySource } from "../types";
import midV from "./index";

/** Batch reference: the deviation at every usable quantum, with the declared basis or the running mean of ref − mid. */
function batch(inputs: readonly StudyInput[], source: StudySource) {
  const abs: number[] = [];
  const mean: number[] = [];
  const signed: number[] = [];
  const basisSamples: number[] = [];
  const absSamples: number[] = [];
  for (const input of inputs) {
    const usable = input.bookValid && !Number.isNaN(input.bid) && !Number.isNaN(input.ask) && !Number.isNaN(input.ref);
    if (usable) {
      basisSamples.push(input.ref - input.mid);
      const basis = source.refBasisTicks ?? basisSamples.reduce((a, b) => a + b, 0) / basisSamples.length;
      const v = input.ref - basis;
      const deviation = ((input.mid - v) / (source.priceBase + input.mid)) * 1e4;
      absSamples.push(Math.abs(deviation));
      abs.push(Math.abs(deviation));
      signed.push(deviation);
    } else {
      abs.push(Number.NaN);
      signed.push(Number.NaN);
    }
    mean.push(absSamples.length > 0 ? absSamples.reduce((a, b) => a + b, 0) / absSamples.length : Number.NaN);
  }
  return { abs, mean, signed };
}

describe("mid-v", () => {
  it("matches a hand computation with a declared basis", () => {
    // Price base 10 000 ticks: one tick is about one basis point. Basis −400: V = ref + 400.
    const source = handSource({ priceBase: 10_000, refBasisTicks: -400 });
    const inputs = handInputs([
      { bid: -1, ask: 1 }, // no reference print yet
      { bid: -1, ask: 1, ref: -399 }, // V = 1, mid − V = −1 tick
      { bid: 1, ask: 3, ref: -399 }, // mid 2, V = 1: +1 tick
      { bid: 1, ref: -399 }, // one side empty: no value
      { bid: 1, ask: 3, ref: -398, bookValid: false }, // unusable book: no value
    ]);
    const { out, progress, run } = trace(midV, {}, source, inputs);
    expect(out.abs[0]).toBeNaN();
    expect(out.signed[1]).toBeCloseTo((-1 / 10_000) * 1e4, 12);
    expect(out.signed[2]).toBeCloseTo((1 / 10_002) * 1e4, 12);
    expect(out.abs[2]).toBeCloseTo((1 / 10_002) * 1e4, 12);
    expect(out.abs[3]).toBeNaN();
    expect(out.abs[4]).toBeNaN();
    expect(out.mean[4]).toBeCloseTo((1 + 1e4 / 10_002) / 2, 12);
    expect([...progress.abs]).toEqual([0, 1, 1, 1, 1]);
    expect(run.notes()).toEqual([]);
  });

  it("estimates the basis when the source does not declare it, and says so", () => {
    const source = handSource({ priceBase: 10_000, refBasisTicks: null, quantumNs: 10_000_000_000 });
    const inputs = handInputs([
      { bid: -1, ask: 1, ref: -400 }, // basis estimate −400: deviation 0
      { bid: 1, ask: 3, ref: -400 }, // estimate (−400 − 402) / 2 = −401: V = 1, mid − V = 1 tick
    ], source.quantumNs);
    const { out, progress, run } = trace(midV, { estimateS: 20 }, source, inputs);
    expect(out.signed[0]).toBe(0);
    expect(out.signed[1]).toBeCloseTo((1 / 10_002) * 1e4, 12);
    // Warming for estimateS = 20 s = 2 quanta.
    expect([...progress.abs]).toEqual([0.5, 1]);
    expect(run.notes()).toEqual(["study.midV.note.estimatedBasis"]);
  });

  it.each([null, -400])("incremental equals batch over a long session (declared basis %s)", (refBasisTicks) => {
    const session = recordSession({ seed: 13, quanta: 6000, refBasisTicks, gaps: [[1000, 1100]] });
    const { out } = trace(midV, {}, session.source, session.inputs);
    const reference = batch(session.inputs, session.source);
    expect(firstDifference(out.abs, reference.abs, 1e-9, 1e-12)).toBe(-1);
    expect(firstDifference(out.signed, reference.signed, 1e-9, 1e-12)).toBe(-1);
    expect(firstDifference(out.mean, reference.mean, 1e-9, 1e-12)).toBe(-1);
    // The test market prints the reference within a few ticks of the fair value: well under 1 bp.
    expect(out.mean[5999]).toBeGreaterThan(0);
    expect(out.mean[5999]).toBeLessThan(0.1);
  });

  it("has no value on a source without a reference instrument", () => {
    const session = recordSession({ seed: 2, quanta: 200, reference: false });
    const { run, out } = trace(midV, {}, session.source, session.inputs);
    expect(run.state(0)).toEqual({ state: "unavailable", reason: "study.unavailable.reference" });
    expect(out.abs.every((x) => Number.isNaN(x))).toBe(true);
  });
});
