// Helpers shared by the tests of the studies.

import { StudyRun } from "../run";
import { resolveParams, type StudyDefinition, type StudyInput, type StudyParams, type StudySource } from "../types";

export interface Trace {
  run: StudyRun;
  /** History of each output over the inputs, by output identifier. */
  out: Record<string, Float64Array>;
  /** Warm-up progress of each output after each quantum, by output identifier. */
  progress: Record<string, Float64Array>;
}

/** Runs a study over a sequence of inputs and returns everything it wrote. */
export function trace(def: StudyDefinition, params: StudyParams, source: StudySource, inputs: readonly StudyInput[]): Trace {
  const run = new StudyRun(def, resolveParams(def, params), source, Math.max(1, inputs.length));
  const progress: Record<string, Float64Array> = {};
  for (const output of def.outputs) progress[output.id] = new Float64Array(inputs.length);
  inputs.forEach((input, i) => {
    run.push(input);
    def.outputs.forEach((output, o) => (progress[output.id][i] = run.progress[o]));
  });
  const out: Record<string, Float64Array> = {};
  def.outputs.forEach((output, o) => (out[output.id] = run.series[o].range(0, inputs.length).slice()));
  return { run, out, progress };
}

/** True when two numbers are the same value, NaN included. */
export function same(a: number, b: number): boolean {
  return Object.is(a, b) || (a === b);
}

/** Index of the first position where two series differ beyond `tolerance` (relative, with an absolute floor); -1 if none. */
export function firstDifference(a: ArrayLike<number>, b: ArrayLike<number>, tolerance = 0, floor = 0): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x !== x && y !== y) continue;
    if (x === y) continue;
    if (x !== x || y !== y) return i;
    if (Math.abs(x - y) > Math.max(floor, tolerance * Math.max(Math.abs(x), Math.abs(y)))) return i;
  }
  return -1;
}

/** A hand-made input: a touch, optional trades and a book given as `[price, quantity]` pairs. */
export interface HandQuantum {
  bid?: number;
  ask?: number;
  bidQty?: number;
  askQty?: number;
  /** `[aggressor, lots]` or `[aggressor, lots, price, ms within the quantum]`. */
  trades?: ReadonlyArray<readonly [number, number, number?, number?]>;
  bids?: ReadonlyArray<readonly [number, number]>;
  asks?: ReadonlyArray<readonly [number, number]>;
  ref?: number;
  levelRows?: number;
  orderMessages?: number;
  bookValid?: boolean;
}

/** Builds consecutive inputs from hand-written quanta. The book defaults to the touch alone. */
export function handInputs(quanta: readonly HandQuantum[], quantumNs = 100_000_000, q0 = 0): StudyInput[] {
  const ts: number[] = [];
  const p: number[] = [];
  const q: number[] = [];
  const a: number[] = [];
  const trades = { ts, p, q, a, mask: 0x3fffffff };
  let mid = Number.NaN;
  let ref = Number.NaN;
  return quanta.map((quantum, i) => {
    const bid = quantum.bid ?? Number.NaN;
    const ask = quantum.ask ?? Number.NaN;
    const bidQty = bid === bid ? (quantum.bidQty ?? 1) : 0;
    const askQty = ask === ask ? (quantum.askQty ?? 1) : 0;
    if (bid === bid && ask === ask) mid = (bid + ask) / 2;
    if (quantum.ref !== undefined) ref = quantum.ref;
    const tradeFrom = ts.length;
    for (const [side, lots, price, ms] of quantum.trades ?? []) {
      ts.push((q0 + i) * quantumNs + (ms ?? 0) * 1e6);
      p.push(price ?? (side > 0 ? ask : bid));
      q.push(lots);
      a.push(side);
    }
    const side = (levels: ReadonlyArray<readonly [number, number]>) => {
      const sorted = [...levels].sort((x, y) => x[0] - y[0]);
      return { length: sorted.length, prices: sorted.map((level) => level[0]), qtys: sorted.map((level) => level[1]) };
    };
    return {
      q: q0 + i,
      endNs: (q0 + i + 1) * quantumNs,
      bid,
      ask,
      bidQty,
      askQty,
      mid,
      ref,
      trades,
      tradeFrom,
      tradeTo: ts.length,
      book: {
        bids: side(quantum.bids ?? (bid === bid ? [[bid, bidQty]] : [])),
        asks: side(quantum.asks ?? (ask === ask ? [[ask, askQty]] : [])),
      },
      bookValid: quantum.bookValid ?? true,
      levelRows: quantum.levelRows ?? 0,
      orderMessages: quantum.orderMessages ?? Number.NaN,
    };
  });
}

/** A source description for hand-made inputs. */
export function handSource(overrides: Partial<StudySource> = {}): StudySource {
  return {
    feed: 0,
    kind: "sim",
    quantumNs: 100_000_000,
    tickSize: 0.01,
    lotSize: 0.00001,
    priceBase: 8_500_000,
    orderCounts: true,
    reference: true,
    refBasisTicks: null,
    ...overrides,
  };
}
