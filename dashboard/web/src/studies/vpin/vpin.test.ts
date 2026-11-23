import { describe, expect, it } from "vitest";
import { firstDifference, handInputs, handSource, trace } from "../testing/harness";
import { recordSession } from "../testing/session";
import vpin from "./index";

/**
 * Batch reference: first every bucket of the whole session (with the quantum in which it closed), then, for
 * each quantum, the plain mean of the last N buckets closed by then.
 */
function batch(session: ReturnType<typeof recordSession>, bucketLots: number, n: number): Float64Array {
  const { inputs, trades } = session;
  const imbalance: number[] = [];
  const closedAt: number[] = [];
  let buy = 0;
  let sell = 0;
  inputs.forEach((input, quantum) => {
    for (let i = input.tradeFrom; i < input.tradeTo; i++) {
      if (trades.a[i] > 0) buy += trades.q[i];
      else sell += trades.q[i];
      for (;;) {
        const total = buy + sell;
        if (total < bucketLots) break;
        const excess = total - bucketLots;
        const share = buy / total;
        const buyKept = buy - excess * share;
        const sellKept = sell - excess * (1 - share);
        imbalance.push(Math.abs(buyKept - sellKept) / bucketLots);
        closedAt.push(quantum);
        buy = excess * share;
        sell = excess * (1 - share);
      }
    }
  });
  let closed = 0;
  return Float64Array.from(inputs, (_, quantum) => {
    while (closed < closedAt.length && closedAt[closed] <= quantum) closed++;
    if (closed < n) return Number.NaN;
    return imbalance.slice(closed - n, closed).reduce((sum, x) => sum + x, 0) / n;
  });
}

describe("vpin", () => {
  it("matches a hand computation: proportional split of the excess, one trade closing several buckets", () => {
    const source = handSource();
    // Bucket of 0.01 base units = 1 000 lots, two buckets.
    const inputs = handInputs([
      { bid: 0, ask: 1, trades: [[1, 600], [-1, 400]] }, // bucket 1: |600 − 400| / 1000 = 0.2
      { bid: 0, ask: 1, trades: [[1, 2500]] }, // buckets 2 and 3: all buy → 1 and 1; 500 buy carried
      { bid: 0, ask: 1 },
      { bid: 0, ask: 1, trades: [[-1, 1500]] }, // 500 buy + 1500 sell: two buckets of 250 buy / 750 sell → 0.5 each
    ]);
    const { out, progress } = trace(vpin, { bucketBase: 0.01, buckets: 2 }, source, inputs);
    expect(Number.isNaN(out.vpin[0])).toBe(true);
    expect(progress.vpin[0]).toBe(0.5);
    expect([...out.vpin.slice(1)]).toEqual([1, 1, 0.5]);
    expect([...progress.vpin.slice(1)]).toEqual([1, 1, 1]);
  });

  it("shows the fill of the open bucket in its warm-up progress", () => {
    const source = handSource();
    const inputs = handInputs([
      { bid: 0, ask: 1, trades: [[1, 250]] },
      { bid: 0, ask: 1, trades: [[-1, 250]] },
      { bid: 0, ask: 1, trades: [[1, 1000]] },
    ]);
    const { progress, run } = trace(vpin, { bucketBase: 0.01, buckets: 4 }, source, inputs);
    expect([...progress.vpin]).toEqual([0.0625, 0.125, 0.375]);
    expect(run.state(0)).toEqual({ state: "warming", progress: 0.375 });
  });

  it.each([
    ["live", 1, 50],
    ["study", 20, 50],
    ["small", 0.25, 10],
  ] as const)("incremental equals batch over a long session (%s: %f × %i)", (_name, bucketBase, buckets) => {
    // About 4 base units per second: the study preset (1 000 base units) is defined well inside the session.
    const session = recordSession({ seed: 31, quanta: 20_000, volumePerQuantum: 60_000 });
    const mine = trace(vpin, { bucketBase, buckets }, session.source, session.inputs).out.vpin;
    const reference = batch(session, Math.round(bucketBase / session.source.lotSize), buckets);
    expect(firstDifference(mine, reference, 1e-12)).toBe(-1);
    const defined = [...mine].filter((value) => value === value);
    expect(defined.length).toBeGreaterThan(5000);
    expect(Math.min(...defined)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...defined)).toBeLessThanOrEqual(1);
  });

  it("offers the study preset of 20 base units × 50 buckets and a live preset that is defined sooner", () => {
    const study = vpin.presets.find((preset) => preset.id === "study")!;
    expect(study.params).toEqual({ bucketBase: 20, buckets: 50 });
    expect(vpin.presets[0].id).toBe("live");
    const session = recordSession({ seed: 31, quanta: 20_000, volumePerQuantum: 60_000 });
    const firstDefined = (params: Record<string, number>): number =>
      [...trace(vpin, params, session.source, session.inputs).out.vpin].findIndex((value) => value === value);
    const live = firstDefined(vpin.presets[0].params);
    const whole = firstDefined(study.params);
    expect(live).toBeGreaterThan(0);
    expect(whole).toBeGreaterThan(15 * live);
  });
});
