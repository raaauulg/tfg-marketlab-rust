// A small deterministic market for the tests of the studies and of the alerts.
//
// It is independent of the feed store and of the synthetic source of the application on purpose: the tests of
// a study must not depend on either. It keeps a toy limit order book around a moving fair value, refills and
// pulls levels, sends market orders that walk the book (so a large order dents the touch and the near depth,
// which then recover) and prints a reference price. Every quantum is recorded as its own
// `StudyInput` with its own copy of the book, so a test can run a batch computation over the whole session.

import type { BookSideView, StudyInput, StudySource, TradeView } from "../types";

/** Mulberry32: a tiny seeded generator, good enough to drive a test market. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SessionOptions {
  seed?: number;
  quanta?: number;
  quantumNs?: number;
  /** First quantum index. */
  q0?: number;
  /** Whether the source counts order messages (false imitates a real tape). */
  orderCounts?: boolean;
  reference?: boolean;
  /** Basis the feed declares; null leaves it to be estimated. */
  refBasisTicks?: number | null;
  /** Mean aggressive volume per quantum, in lots. */
  volumePerQuantum?: number;
  /** Probability per quantum of a market order large enough to count as a resilience event. */
  largeOrderRate?: number;
  /** Quantum ranges `[from, to)` (relative to the first quantum) in which the book is flagged unusable. */
  gaps?: ReadonlyArray<readonly [number, number]>;
}

export interface Session {
  source: StudySource;
  inputs: StudyInput[];
  /** All trades of the session, in order; `inputs[i].tradeFrom` and `tradeTo` index into them. */
  trades: { ts: number[]; p: number[]; q: number[]; a: number[] };
  /** Reference prints, in order. */
  refs: { ts: number[]; p: number[] };
  /** Basis used to print the reference (reference minus fair value), in ticks. */
  basisTicks: number;
}

/** Mask that leaves any realistic sequence number unchanged, so plain arrays can back a `TradeView`. */
export const PLAIN_MASK = 0x3fffffff;

const PRICE_BASE = 8_500_000;
const DISTANCES = [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 90, 150, 250, 420, 700, 1100, 1800, 3000, 5000, 9000];

/** One side of the toy book: a quantity per slot, slot `i` sitting `DISTANCES[i]` ticks behind the touch slot. */
class ToySide {
  readonly qty = new Float64Array(DISTANCES.length);
  constructor(readonly sign: 1 | -1) {}

  /** Price of a slot when the fair value floors at `floor`: bids at `floor − d`, asks at `floor + 1 + d`. */
  price(slot: number, floor: number): number {
    return this.sign > 0 ? floor - DISTANCES[slot] : floor + 1 + DISTANCES[slot];
  }

  /** Slot of the best occupied level, or -1. */
  best(): number {
    for (let i = 0; i < this.qty.length; i++) if (this.qty[i] > 0) return i;
    return -1;
  }

  view(floor: number): BookSideView {
    const prices: number[] = [];
    const qtys: number[] = [];
    for (let i = 0; i < this.qty.length; i++) {
      if (this.qty[i] <= 0) continue;
      prices.push(this.price(i, floor));
      qtys.push(this.qty[i]);
    }
    if (this.sign > 0) {
      prices.reverse();
      qtys.reverse();
    }
    return { length: prices.length, prices: Int32Array.from(prices), qtys: Float64Array.from(qtys) };
  }
}

export function recordSession(options: SessionOptions = {}): Session {
  const {
    seed = 1,
    quanta = 3000,
    quantumNs = 100_000_000,
    q0 = 0,
    orderCounts = true,
    reference = true,
    refBasisTicks = null,
    volumePerQuantum = 12_000,
    largeOrderRate = 0.01,
    gaps = [],
  } = options;
  const random = rng(seed);
  const normal = (): number => {
    const u = Math.max(random(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
  };
  const source: StudySource = {
    feed: 0,
    kind: orderCounts ? "sim" : "real",
    quantumNs,
    tickSize: 0.01,
    lotSize: 0.00001,
    priceBase: PRICE_BASE,
    orderCounts,
    reference,
    refBasisTicks,
  };

  // The whole book rides on the fair value: makers requote every level as it moves. Crude, but it keeps the
  // book small and still lets a large order empty the touch and the levels behind it.
  const bids = new ToySide(1);
  const asks = new ToySide(-1);
  const basisTicks = -400;
  let fair = 0.5;
  let sign = 1;
  let lastMid = Number.NaN;
  let lastRef = Number.NaN;
  const levelSize = (slot: number): number =>
    Math.max(1, Math.round((DISTANCES[slot] < 5 ? 150_000 : 40_000) * Math.exp(0.8 * normal())));

  const trades = { ts: [] as number[], p: [] as number[], q: [] as number[], a: [] as number[] };
  const refs = { ts: [] as number[], p: [] as number[] };
  const tradeView: TradeView = { ts: trades.ts, p: trades.p, q: trades.q, a: trades.a, mask: PLAIN_MASK };
  const inputs: StudyInput[] = [];

  for (let slot = 0; slot < DISTANCES.length; slot++) {
    bids.qty[slot] = levelSize(slot);
    asks.qty[slot] = levelSize(slot);
  }
  let previous = new Map<number, number>();

  for (let i = 0; i < quanta; i++) {
    const q = q0 + i;
    const t0 = q * quantumNs;

    // 1. The fair value moves, now and then with a jump.
    fair += 2.5 * normal();
    if (random() < 0.004) fair += (random() < 0.5 ? -1 : 1) * (20 + 60 * random());
    const floor = Math.floor(fair);

    // 2. Makers refill and, now and then, pull a level; rarely one side empties altogether for a moment.
    for (let slot = 0; slot < DISTANCES.length; slot++) {
      const chance = DISTANCES[slot] < 3 ? 0.5 : 0.12;
      if (random() < chance) bids.qty[slot] = levelSize(slot);
      if (random() < chance) asks.qty[slot] = levelSize(slot);
      if (random() < 0.02) bids.qty[slot] = 0;
      if (random() < 0.02) asks.qty[slot] = 0;
    }
    if (random() < 0.0015) (random() < 0.5 ? bids : asks).qty.fill(0);

    // 3. Market orders walk the opposite side; one row per level they touch, all with the same stamp.
    const tradeFrom = trades.ts.length;
    const orders = random() < 0.55 ? 0 : 1 + Math.floor(random() * 3);
    const stamps: number[] = [];
    for (let k = 0; k < orders; k++) stamps.push(t0 + Math.floor(random() * (quantumNs / 1e6)) * 1e6);
    stamps.sort((a, b) => a - b);
    for (const ts of stamps) {
      if (random() < 0.3) sign = -sign;
      let size = Math.max(1, Math.round((volumePerQuantum / 0.9) * Math.exp(1.2 * normal() - 0.72)));
      if (random() < largeOrderRate) size = Math.round((1.5 + 3 * random()) / source.lotSize);
      const book = sign > 0 ? asks : bids;
      for (let slot = book.best(); size > 0 && slot >= 0; slot = book.best()) {
        const fill = Math.min(size, book.qty[slot]);
        trades.ts.push(ts);
        trades.p.push(book.price(slot, floor));
        trades.q.push(fill);
        trades.a.push(sign);
        size -= fill;
        book.qty[slot] -= fill;
      }
    }
    const tradeTo = trades.ts.length;

    // 4. Reference prints: the fair value plus the basis, with a little noise.
    if (reference && random() < 0.6) {
      const ts = t0 + Math.floor(random() * quantumNs);
      lastRef = Math.round(fair + basisTicks + 3 * normal());
      refs.ts.push(ts);
      refs.p.push(lastRef);
    }

    // 5. The state at the end of the quantum.
    const bidSlot = bids.best();
    const askSlot = asks.best();
    const bid = bidSlot < 0 ? Number.NaN : bids.price(bidSlot, floor);
    const ask = askSlot < 0 ? Number.NaN : asks.price(askSlot, floor);
    if (bid === bid && ask === ask) lastMid = (bid + ask) / 2;
    const book = { bids: bids.view(floor), asks: asks.view(floor) };
    // Net level changes: prices whose quantity differs from the end of the previous quantum (asks keyed apart).
    const current = new Map<number, number>();
    for (let k = 0; k < book.bids.length; k++) current.set(book.bids.prices[k] * 2, book.bids.qtys[k]);
    for (let k = 0; k < book.asks.length; k++) current.set(book.asks.prices[k] * 2 + 1, book.asks.qtys[k]);
    let changed = 0;
    for (const [key, qty] of current) if (previous.get(key) !== qty) changed++;
    for (const key of previous.keys()) if (!current.has(key)) changed++;
    previous = current;

    const messageNoise = Math.floor(random() * 6);
    inputs.push({
      q,
      endNs: (q + 1) * quantumNs,
      bid,
      ask,
      bidQty: bidSlot < 0 ? 0 : bids.qty[bidSlot],
      askQty: askSlot < 0 ? 0 : asks.qty[askSlot],
      mid: lastMid,
      ref: lastRef,
      trades: tradeView,
      tradeFrom,
      tradeTo,
      book,
      bookValid: !gaps.some(([from, to]) => i >= from && i < to),
      levelRows: changed,
      orderMessages: orderCounts ? 2 * changed + messageNoise : Number.NaN,
    });
  }

  return { source, inputs, trades, refs, basisTicks };
}

/** Runs `inputs` through a callback as an engine would, one quantum at a time. */
export function replay(inputs: readonly StudyInput[], each: (input: StudyInput, i: number) => void): void {
  for (let i = 0; i < inputs.length; i++) each(inputs[i], i);
}
