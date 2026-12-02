import { describe, expect, it } from "vitest";
import { notionalWithin } from "../book";
import { firstDifference, handInputs, handSource, trace, type HandQuantum } from "../testing/harness";
import { recordSession } from "../testing/session";
import type { StudyInput, StudyParams, StudySource } from "../types";
import resilience from "./index";

interface Params {
  minNotional: number;
  horizonS: number;
  recoverFraction: number;
  baselineS: number;
  events: number;
  minEvents: number;
}

/**
 * Batch reference, written with look-ahead over the recorded session instead of as a running state: first
 * every quantum's usable flag and side measures, then the candidate trade of every quantum, then a scan that
 * follows each accepted event to its horizon.
 */
function batch(inputs: readonly StudyInput[], source: StudySource, p: Params) {
  const dt = source.quantumNs / 1e9;
  const horizon = Math.round(p.horizonS / dt);
  const baseline = Math.round(p.baselineS / dt);
  const toQuote = source.tickSize * source.lotSize;
  const usable = inputs.map((input) => input.bookValid && !Number.isNaN(input.bid) && !Number.isNaN(input.ask));
  // measures[i] = [bid queue, bid 1 bp, bid 5 bp, ask queue, ask 1 bp, ask 5 bp].
  const measures = inputs.map((input, i) => {
    if (!usable[i]) return null;
    const mid = (input.bid + input.ask) / 2;
    const bands = Float64Array.of(1, 5);
    const bid = new Float64Array(2);
    const ask = new Float64Array(2);
    notionalWithin(input.book.bids, true, mid, source.priceBase, bands, bid);
    notionalWithin(input.book.asks, false, mid, source.priceBase, bands, ask);
    return [input.bidQty, bid[0] * toQuote, bid[1] * toQuote, input.askQty, ask[0] * toQuote, ask[1] * toQuote];
  });
  const candidate = inputs.map((input) => {
    const groups = new Map<string, { stamp: number; side: number; notional: number }>();
    for (let k = input.tradeFrom; k < input.tradeTo; k++) {
      const t = input.trades;
      const stamp = Math.floor(t.ts[k] / 1e6);
      const key = `${stamp}:${t.a[k]}`;
      const group = groups.get(key) ?? { stamp, side: t.a[k], notional: 0 };
      group.notional += (source.priceBase + t.p[k]) * t.q[k] * toQuote;
      groups.set(key, group);
    }
    // Stamp ascending, the buy group first: the first group with the largest notional wins.
    const ordered = [...groups.values()].sort((x, y) => x.stamp - y.stamp || y.side - x.side);
    return ordered.reduce<{ side: number; notional: number } | null>((best, g) => (best === null || g.notional > best.notional ? g : best), null);
  });

  const n = inputs.length;
  // Usable quanta in order, and how many of them come before each quantum.
  const usableIndices = [...usable.keys()].filter((j) => usable[j]);
  const usableBefore: number[] = [];
  usable.reduce((count, u, j) => ((usableBefore[j] = count), count + (u ? 1 : 0)), 0);
  const out = { score: new Float64Array(n).fill(NaN), last: new Float64Array(n).fill(NaN), midRev: new Float64Array(n).fill(NaN) };
  const times = { tQueue: new Float64Array(n).fill(NaN), tDepth1: new Float64Array(n).fill(NaN), tDepth5: new Float64Array(n).fill(NaN) };
  const scores: number[] = [];
  const finishes: Array<{ at: number; score: number; reversion: number; time: number[] }> = [];
  let i = 0;
  while (i < n) {
    const c = candidate[i];
    if (usableBefore[i] === 0 || c === null || c.notional < p.minNotional) {
      i++;
      continue;
    }
    const before = usableIndices.slice(0, usableBefore[i]);
    const m0 = (inputs[before.at(-1)!].bid + inputs[before.at(-1)!].ask) / 2;
    const window = before.slice(-baseline);
    const offset = c.side > 0 ? 3 : 0;
    const level0 = [0, 1, 2].map((x) => window.reduce((sum, j) => sum + measures[j]![offset + x], 0) / window.length);
    const impact = usable[i] ? c.side * ((inputs[i].bid + inputs[i].ask) / 2 - m0) : 0;
    const time = [-1, -1, -1];
    const end = i + horizon;
    if (end >= n) break;
    for (let e = 0; e <= horizon; e++) {
      const m = measures[i + e];
      for (let x = 0; x < 3; x++) if (time[x] < 0 && m !== null && m[offset + x] >= p.recoverFraction * level0[x]) time[x] = e * dt;
    }
    for (let x = 0; x < 3; x++) if (time[x] < 0) time[x] = horizon * dt;
    const moved = c.side * (inputs[end].mid - m0);
    const reversion = impact > 0 ? Math.min(1, Math.max(0, 1 - moved / impact)) : 1;
    const score = (3 - (time[0] + time[1] + time[2]) / (horizon * dt) + reversion) / 4;
    finishes.push({ at: end, score, reversion, time });
    i = end + 1;
  }
  let f = 0;
  for (let k = 0; k < n; k++) {
    if (f < finishes.length && finishes[f].at === k) {
      scores.push(finishes[f].score);
      f++;
    }
    const recent = scores.slice(-p.events);
    if (recent.length > 0) {
      const done = finishes[f - 1];
      out.score[k] = recent.reduce((a, b) => a + b, 0) / recent.length;
      out.last[k] = done.score;
      out.midRev[k] = done.reversion;
      times.tQueue[k] = done.time[0];
      times.tDepth1[k] = done.time[1];
      times.tDepth5[k] = done.time[2];
    }
  }
  return { ...out, ...times, events: finishes.length };
}

describe("resilience", () => {
  // Price base 10 000 ticks and one lot per unit: 1 bp is one tick and a lot at price p is worth (10 000 + p) × 0.01.
  const source = handSource({ priceBase: 10_000, lotSize: 1, quantumNs: 1_000_000_000 });
  const params: StudyParams = { minNotional: 1000, horizonS: 4, baselineS: 1, recoverFraction: 0.8, events: 10, minEvents: 3 };
  const calm: HandQuantum = { bid: 0, ask: 1, bidQty: 10, askQty: 10, bids: [[0, 10], [-2, 10]], asks: [[1, 10], [3, 10]] };
  const sweep: HandQuantum = {
    bid: 0,
    ask: 3,
    bidQty: 10,
    askQty: 5,
    bids: [[0, 10], [-2, 10]],
    asks: [[3, 5]],
    // One buy of 15 lots that takes the ask at 1 and half the level at 3, two rows with the same stamp.
    trades: [[1, 10, 1, 0], [1, 5, 3, 0]],
  };

  it("follows a sweep that the book refills: times, reversion and score by hand", () => {
    const inputs = handInputs(
      [
        calm,
        sweep, // mid 0.5 → 1.5: impact 1. Queue 5 < 8, nothing within 1 bp, 5 bp at 500.15 < 0.8 × 2000.4.
        { bid: 0, ask: 2, bidQty: 10, askQty: 10, bids: [[0, 10], [-2, 10]], asks: [[2, 10], [3, 5]] }, // queue and 1 bp back: 1 s
        calm, // 5 bp back: 2 s
        calm,
        calm, // horizon (4 s): mid back at 0.5, reversion 1
        calm,
      ],
      source.quantumNs,
    );
    const { out, progress, run } = trace(resilience, params, source, inputs);
    expect([...out.tQueue]).toEqual([NaN, NaN, NaN, NaN, NaN, 1, 1]);
    expect(out.tDepth1[5]).toBe(1);
    expect(out.tDepth5[5]).toBe(2);
    expect(out.midRev[5]).toBe(1);
    // (3 − (1 + 1 + 2) / 4 + 1) / 4
    expect(out.last[5]).toBe(0.75);
    expect(out.score[5]).toBe(0.75);
    expect(progress.score[5]).toBeCloseTo(1 / 3, 12);
    expect(progress.tQueue[4]).toBe(0);
    expect(progress.tQueue[5]).toBe(1);
    expect(run.events()).toBe(1);
  });

  it("censors what does not come back and scores a move that sticks as no reversion", () => {
    const stuck: HandQuantum = { bid: 1, ask: 3, bidQty: 10, askQty: 5, bids: [[1, 10], [-2, 10]], asks: [[3, 5]] };
    const inputs = handInputs([calm, sweep, stuck, stuck, stuck, stuck], source.quantumNs);
    const { out } = trace(resilience, params, source, inputs);
    // Mid 0.5 → 1.5 → 2 at the horizon: the move went further, reversion 0; everything censored at 4 s.
    expect(out.tQueue[5]).toBe(4);
    expect(out.tDepth1[5]).toBe(4);
    expect(out.tDepth5[5]).toBe(4);
    expect(out.midRev[5]).toBe(0);
    expect(out.last[5]).toBe(0);
  });

  it("ignores trades below the threshold, groups by stamp and side, and needs a previous book", () => {
    const small: HandQuantum = { ...calm, trades: [[1, 5, 1, 0], [1, 5, 1, 7]] }; // two buys of 500 at different stamps
    const first: HandQuantum = { ...sweep }; // a large trade in the very first quantum has no level before it
    const inputs = handInputs([first, calm, small, calm, calm, calm, calm, calm], source.quantumNs);
    const { run } = trace(resilience, params, source, inputs);
    expect(run.events()).toBe(0);
  });

  it.each([
    [100_000, 10],
    [25_000, 10],
    [100_000, 3],
  ])("incremental equals batch over a long session (large from %i USDT, horizon %i s)", (minNotional, horizonS) => {
    const session = recordSession({ seed: 41, quanta: 15_000, largeOrderRate: 0.02, gaps: [[5000, 5050]] });
    const p: Params = { minNotional, horizonS, recoverFraction: 0.8, baselineS: 1, events: 10, minEvents: 3 };
    const { out, run } = trace(resilience, p as unknown as StudyParams, session.source, session.inputs);
    const reference = batch(session.inputs, session.source, p);
    expect(run.events()).toBe(reference.events);
    expect(reference.events).toBeGreaterThan(20);
    for (const id of ["score", "last", "midRev", "tQueue", "tDepth1", "tDepth5"] as const) {
      expect(firstDifference(out[id], reference[id], 1e-12), id).toBe(-1);
    }
    // Scores stay inside [0, 1] and vary from event to event.
    const scores = [...out.last].filter((x) => x === x);
    expect(Math.min(...scores)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...scores)).toBeLessThanOrEqual(1);
    expect(new Set(scores).size).toBeGreaterThan(3);
  });
});
