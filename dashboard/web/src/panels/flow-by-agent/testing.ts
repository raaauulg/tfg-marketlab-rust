// Hand-made feeds and frames for the tests of the agent panels: a few groups, a touch held still, and the
// trades, order messages, reference prints and account blocks a test asks for.

import type { FeedDescription, FrameMessage, SlowBlock } from "../../core/protocol";
import { FeedStore } from "../../core/store";

export const QUANTUM_NS = 100_000_000;

export function testFeed(groups: Array<[string, number]>, extra: Partial<FeedDescription> = {}): FeedDescription {
  let first = 0;
  return {
    feed: 0,
    label: "test",
    source: "sim",
    symbol: "BTCUSDT",
    tick_size: 0.01,
    lot_size: 0.00001,
    price_base: 1000,
    caps: { interactive: false, groups: true, order_counts: true, l3: true, accounts: true, reference: true, hashes: true },
    groups: groups.map(([name, count], g) => {
      const group = { g, name, kind: name, count, first_agent: first, latency: { inbound: 0, outbound: 0 } };
      first += count;
      return group;
    }),
    window: { label: "test" },
    ...extra,
  };
}

export interface TradeRow {
  /** Quantum offset inside the frame (sets the time stamp in the middle of that quantum). */
  k: number;
  p: number;
  q: number;
  a: 1 | -1;
  tg: number;
  mg: number;
}

export interface FrameParts {
  /** Touch held over the whole frame, as tick offsets. */
  bid?: number;
  ask?: number;
  trades?: TradeRow[];
  /** Order messages: `[k, group, kind, count]`. */
  flow?: Array<[number, number, number, number]>;
  /** Reference prints: `[k, price offset]`. */
  refs?: Array<[number, number]>;
  slow?: SlowBlock;
}

/** One frame of `n` quanta from `q0`; the first frame of a store must have `q0` 0 (it is a key frame). */
export function testFrame(q0: number, n: number, parts: FrameParts = {}): FrameMessage {
  const bid = parts.bid ?? 0;
  const ask = parts.ask ?? 2;
  const trades = parts.trades ?? [];
  const flow = parts.flow ?? [];
  const refs = parts.refs ?? [];
  const mid = (k: number) => (q0 + k) * QUANTUM_NS + QUANTUM_NS / 2;
  const key = q0 === 0;
  const frame: FrameMessage = {
    t: "f",
    feed: 0,
    q0,
    n,
    l1: {
      bb: new Int32Array(n).fill(bid),
      bq: new Float64Array(n).fill(100),
      ba: new Int32Array(n).fill(ask),
      aq: new Float64Array(n).fill(100),
    },
    book: key
      ? { key: true, k: Uint16Array.from([0, 0]), s: Int8Array.from([1, -1]), p: Int32Array.from([bid, ask]), q: Float64Array.from([100, 100]) }
      : { key: false, k: new Uint16Array(0), s: new Int8Array(0), p: new Int32Array(0), q: new Float64Array(0) },
    tr: {
      ts: Float64Array.from(trades, (row) => mid(row.k)),
      p: Int32Array.from(trades, (row) => row.p),
      q: Float64Array.from(trades, (row) => row.q),
      a: Int8Array.from(trades, (row) => row.a),
      tg: Uint8Array.from(trades, (row) => row.tg),
      mg: Uint8Array.from(trades, (row) => row.mg),
      pb: Int32Array.from(trades, () => bid),
      pa: Int32Array.from(trades, () => ask),
      fl: new Uint8Array(trades.length),
    },
    ref: { ts: Float64Array.from(refs, ([k]) => mid(k)), p: Int32Array.from(refs, ([, p]) => p), s: new Int8Array(refs.length) },
    flow: {
      k: Uint16Array.from(flow, (row) => row[0]),
      g: Uint8Array.from(flow, (row) => row[1]),
      kind: Uint8Array.from(flow, (row) => row[2]),
      c: Uint32Array.from(flow, (row) => row[3]),
    },
  };
  if (parts.slow) frame.slow = parts.slow;
  return frame;
}

/** A store over a test feed; `historyQuanta` small enough for the tests. */
export function testStore(description: FeedDescription, historyQuanta = 4096): FeedStore {
  return new FeedStore(description, QUANTUM_NS, { historyQuanta, depth: false });
}

/** An account block from per-agent columns. */
export function acct(quote: number[], base: number[], mkr: number[], tkr: number[]): NonNullable<SlowBlock["acct"]> {
  return { quote: Float64Array.from(quote), base: Float64Array.from(base), mkr: Float64Array.from(mkr), tkr: Float64Array.from(tkr) };
}
