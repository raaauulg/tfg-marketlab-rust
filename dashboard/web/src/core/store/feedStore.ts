// The store of one feed: everything the panels read, rebuilt from the frames of that feed.
//
// Panels never subscribe to individual changes. They keep the `version` they last painted and look at the
// store again on their next animation frame, so a burst of frames costs one repaint.

import { AgentStore, type AgentStoreOptions } from "../agents/agentStore";
import { EMPTY_PRICE, type FeedDescription, type FrameMessage, type SlowBlock } from "../protocol";
import { Book } from "./book";
import { BookJournal, type BookJournalOptions } from "./bookJournal";
import { CandleSeries } from "./candles";
import { DEFAULT_DEPTH_OPTIONS, DepthHistory, type DepthHistoryOptions } from "./depthHistory";
import { MirrorRing } from "./ring";
import { RefRing, TradeRing } from "./trades";

/** Candle intervals kept by every store, in seconds. */
export const CANDLE_INTERVALS_S = [1, 5, 60] as const;
export type CandleIntervalS = (typeof CANDLE_INTERVALS_S)[number];

export interface FeedStoreOptions {
  /** Quanta of touch history retained (mid, spread, sizes). */
  historyQuanta: number;
  tradeCapacity: number;
  refCapacity: number;
  /** Candles retained per interval. */
  candleCapacity: number;
  /** History of the full book for the heat map; `false` to do without it. */
  depth: DepthHistoryOptions | false;
  /**
   * Data of the agents (order counts, taker volume, accounts, latencies, owners, desk). By default it is kept
   * for the feeds that describe groups, sized after `historyQuanta`; `false` to do without it.
   */
  agents?: Partial<AgentStoreOptions> | false;
  /**
   * The journal of the book, to rebuild it at any retained quantum (a fixed instant); kept by default with the
   * limits of `DEFAULT_JOURNAL_OPTIONS`; `false` to do without it.
   */
  journal?: Partial<BookJournalOptions> | false;
}

export const DEFAULT_STORE_OPTIONS: FeedStoreOptions = {
  historyQuanta: 36_000,
  tradeCapacity: 262_144,
  refCapacity: 131_072,
  candleCapacity: 7_200,
  depth: DEFAULT_DEPTH_OPTIONS,
};

/** Per-quantum series of the touch. Index 0 is the first quantum this store received (`baseQ`). */
export interface TouchSeries {
  /** End of the quantum, in seconds of session time. */
  t: MirrorRing;
  /** Best bid and ask as tick offsets; NaN while the side is empty. */
  bid: MirrorRing;
  ask: MirrorRing;
  bidQty: MirrorRing;
  askQty: MirrorRing;
  /** Mid in tick offsets, carried forward while a side is empty. */
  mid: MirrorRing;
  /** Spread in ticks, carried forward while a side is empty. */
  spread: MirrorRing;
  /** Mean spread over the last second. */
  spreadMean: MirrorRing;
  /** Last reference price seen up to the end of the quantum, carried forward. */
  ref: MirrorRing;
}

export interface StoreMemory {
  touch: number;
  trades: number;
  refs: number;
  candles: number;
  depth: number;
  book: number;
  agents: number;
  /** The journal of the book (its changes and snapshots). */
  journal: number;
  total: number;
}

/**
 * What happened in one quantum, handed to the listeners of `FeedStore.onQuantum`.
 *
 * The object is reused from one call to the next: it is valid only during the call.
 */
export interface QuantumInfo {
  /** Quantum index. */
  q: number;
  /** End of the quantum, in ns of session time. */
  endNs: number;
  /** Absolute (total-based) index in `store.trades` of the first trade of this quantum. */
  tradeFrom: number;
  /** One past the last trade of this quantum; equal to `store.trades.count` during the call. */
  tradeTo: number;
  /** Same for `store.refs` (reference prints). */
  refFrom: number;
  refTo: number;
  /**
   * Level rows applied in this quantum, after the per-quantum merge: the levels whose quantity at the end of
   * the quantum differs from the one the book held before. The rows of a key frame that repeat what the book
   * already holds are not counted, so a key frame does not show up as a burst; the first quantum after the
   * store started or jumped (`q === store.baseQ`) does count the whole book.
   */
  levelRows: number;
  /**
   * The low-cadence block of the frame, on the quantum it is reported with (the last quantum of its frame);
   * null on every other quantum.
   */
  slow: SlowBlock | null;
  /** Order messages of this quantum by kind (0 submit, 1 cancel, 2 amend, 3 reject); group -1 sums all groups. */
  flowCount(group: number, kind: number): number;
}

export type QuantumListener = (q: number, info: QuantumInfo) => void;

const FLOW_KINDS = 4;

/** The reusable `QuantumInfo` of a store. Row 0 of `counts` sums all groups; row `g + 1` is group `g`. */
class QuantumRecord implements QuantumInfo {
  q = -1;
  endNs = 0;
  tradeFrom = 0;
  tradeTo = 0;
  refFrom = 0;
  refTo = 0;
  levelRows = 0;
  slow: SlowBlock | null = null;
  private counts: Float64Array;
  private dirty = false;

  constructor(groups: number) {
    this.counts = new Float64Array((groups + 1) * FLOW_KINDS);
  }

  flowCount(group: number, kind: number): number {
    if (kind < 0 || kind >= FLOW_KINDS) return 0;
    const at = (group + 1) * FLOW_KINDS + kind;
    return group >= -1 && at < this.counts.length ? this.counts[at] : 0;
  }

  addFlow(group: number, kind: number, count: number): void {
    if (kind >= FLOW_KINDS) return;
    const at = (group + 1) * FLOW_KINDS + kind;
    if (at >= this.counts.length) {
      const grown = new Float64Array((group + 1 + 1) * FLOW_KINDS);
      grown.set(this.counts);
      this.counts = grown;
    }
    this.counts[at] += count;
    this.counts[kind] += count;
    this.dirty = true;
  }

  clearFlow(): void {
    if (!this.dirty) return;
    this.counts.fill(0);
    this.dirty = false;
  }
}

/** Where the application of a frame stands, so a long frame can be applied in slices. */
interface FrameCursor {
  frame: FrameMessage | null;
  /** Next quantum offset to apply. */
  k: number;
  /** Next row of the level, trade, reference and flow blocks. */
  li: number;
  ti: number;
  ri: number;
  fi: number;
}

export class FeedStore {
  /** Description of the feed; replaced when the session describes the same feed again (see `describe`). */
  feed: FeedDescription;
  readonly quantumNs: number;
  readonly options: FeedStoreOptions;
  readonly book = new Book();
  readonly touch: TouchSeries;
  readonly trades: TradeRing;
  readonly refs: RefRing;
  readonly candles: ReadonlyMap<CandleIntervalS, CandleSeries>;
  readonly depth: DepthHistory | null;
  /** What the feed says about its agents; null for a feed without groups (a real tape). */
  readonly agents: AgentStore | null;
  /** The record that rebuilds the book at any retained quantum; null when the store keeps none. */
  readonly journal: BookJournal | null;

  /** Quantum index of the first quantum held by the per-quantum series. */
  baseQ = 0;
  /** Quantum index the next frame must start at; -1 before the first frame. */
  nextQ = -1;
  /** Bumped every time quanta are applied (once per frame, or once per slice of a long frame). */
  version = 0;
  /** Frames ignored because they did not follow the previous one and carried no key frame. */
  droppedFrames = 0;
  /** Frames ignored because the store already held every quantum they carried. */
  duplicateFrames = 0;
  /** Latest low-cadence block. */
  slow: SlowBlock | null = null;
  /** Order messages seen so far, by kind (submit, cancel, amend, reject). */
  readonly flowTotals = new Float64Array(4);
  /** Milliseconds spent writing the depth history (part of the time spent in `applyFrame`). */
  depthMs = 0;

  private readonly meanWindow: number;
  private spreadSum = 0;
  private readonly quantumListeners = new Set<QuantumListener>();
  private readonly resetListeners = new Set<(q0: number) => void>();
  private readonly info: QuantumRecord;
  private readonly cursor: FrameCursor = { frame: null, k: 0, li: 0, ti: 0, ri: 0, fi: 0 };

  constructor(feed: FeedDescription, quantumNs: number, options: Partial<FeedStoreOptions> = {}) {
    this.feed = feed;
    this.quantumNs = quantumNs;
    this.options = { ...DEFAULT_STORE_OPTIONS, ...options };
    const ring = () => new MirrorRing(this.options.historyQuanta);
    this.touch = {
      t: ring(),
      bid: ring(),
      ask: ring(),
      bidQty: ring(),
      askQty: ring(),
      mid: ring(),
      spread: ring(),
      spreadMean: ring(),
      ref: ring(),
    };
    this.trades = new TradeRing(this.options.tradeCapacity);
    this.refs = new RefRing(this.options.refCapacity);
    this.candles = new Map(
      CANDLE_INTERVALS_S.map((seconds) => [seconds, new CandleSeries(seconds * 1e9, this.options.candleCapacity)]),
    );
    this.depth = this.options.depth ? new DepthHistory(this.options.depth) : null;
    const agents = this.options.agents;
    this.agents =
      agents !== false && (feed.groups?.length ?? 0) > 0
        ? new AgentStore(feed, { historyQuanta: this.options.historyQuanta, ...agents })
        : null;
    this.journal = this.options.journal === false ? null : new BookJournal(this.options.journal ?? {});
    this.book.sink = this.journal;
    this.meanWindow = Math.max(1, Math.round(1e9 / quantumNs));
    this.info = new QuantumRecord((feed.groups ?? []).reduce((max, group) => Math.max(max, group.g + 1), 0));
  }

  /** Index of the latest quantum, or -1 before the first frame. */
  get lastQ(): number {
    return this.nextQ - 1;
  }

  /** Number of quanta received since `baseQ`. */
  get quanta(): number {
    return this.touch.t.total;
  }

  /** Session time at the end of the latest quantum, in ns. */
  get timeNs(): number {
    return this.nextQ < 0 ? 0 : this.nextQ * this.quantumNs;
  }

  /** Converts a tick offset to a price in quote units. */
  priceOf(offset: number): number {
    return (this.feed.price_base + offset) * this.feed.tick_size;
  }

  /** Converts lots to base units. */
  qtyOf(lots: number): number {
    return lots * this.feed.lot_size;
  }

  /** Converts money in tick·lot (balances, notional, profit and loss) to quote units. */
  quoteOf(tickLots: number): number {
    return tickLots * this.feed.tick_size * this.feed.lot_size;
  }

  /**
   * Calls `listener` after each quantum has been applied. During the call for quantum `q` the store already
   * reflects that quantum and nothing later: the book and the touch at its end, the trades and the reference
   * prints stamped before its end, and its order counts. `info` says which rows are those of the quantum; it is
   * reused between calls.
   */
  onQuantum(listener: QuantumListener): () => void {
    this.quantumListeners.add(listener);
    return () => this.quantumListeners.delete(listener);
  }

  /**
   * Calls `listener` when the store forgets everything and starts again at quantum `q0`: the first frame, a
   * jump of the feed, a key frame after a gap. Whoever accumulates over `onQuantum` starts again as well.
   */
  onReset(listener: (q0: number) => void): () => void {
    this.resetListeners.add(listener);
    return () => this.resetListeners.delete(listener);
  }

  /**
   * Applies one frame. Returns false when the frame had to be ignored: it does not follow the previous one
   * and cannot rebuild the book because it is not a key frame.
   */
  applyFrame(frame: FrameMessage, nowMs: number = performance.now()): boolean {
    if (!this.beginFrame(frame)) return false;
    this.advanceFrame(frame.n, nowMs);
    return true;
  }

  /** True while a frame started with `beginFrame` still has quanta to apply. */
  get frameInProgress(): boolean {
    return this.cursor.frame !== null;
  }

  /** Quanta of the frame in progress that are still to be applied. */
  get frameQuantaLeft(): number {
    const frame = this.cursor.frame;
    return frame ? frame.n - this.cursor.k : 0;
  }

  /**
   * Starts applying a frame without applying any quantum yet; `advanceFrame` does the work, in as many slices
   * as the caller wants. Returns false when the frame had to be ignored (see `applyFrame`).
   */
  beginFrame(frame: FrameMessage): boolean {
    const cursor = this.cursor;
    if (cursor.frame) throw new Error("the previous frame is still being applied");
    const key = frame.book?.key === true;
    let skip = 0;
    if (frame.q0 !== this.nextQ) {
      if (this.nextQ >= 0 && frame.q0 < this.nextQ && frame.q0 >= this.baseQ) {
        // The frame repeats quanta the store already holds (history resent after a reconnection).
        if (frame.q0 + frame.n <= this.nextQ) {
          this.duplicateFrames++;
          return false;
        }
        skip = this.nextQ - frame.q0;
      } else if (!key) {
        this.droppedFrames++;
        return false;
      } else {
        this.reset(frame.q0);
      }
    }
    cursor.frame = frame;
    cursor.k = 0;
    cursor.li = 0;
    cursor.ti = 0;
    cursor.ri = 0;
    cursor.fi = 0;
    if (skip > 0) this.skipQuanta(frame, skip, key);
    else if (key) this.book.beginKeyFrame();
    return true;
  }

  /**
   * Passes over the first `skip` quanta of a frame, which the store already holds: nothing is appended to the
   * series and no listener is called. A key frame still rebuilds the book from its rows (it is the authority
   * on the book); an ordinary frame leaves the book alone, since its rows only repeat what was applied.
   */
  private skipQuanta(frame: FrameMessage, skip: number, key: boolean): void {
    const cursor = this.cursor;
    const endNs = (frame.q0 + skip) * this.quantumNs;
    const levels = frame.book;
    if (levels) {
      const rows = levels.k.length;
      const book = this.book;
      // Changes replayed here are not news: they are stamped far in the past so no panel flashes them.
      const never = Number.NEGATIVE_INFINITY;
      if (key) book.beginKeyFrame();
      let li = 0;
      while (li < rows && levels.k[li] === 0) {
        if (key) book.apply(levels.s[li], levels.p[li], levels.q[li], never);
        li++;
      }
      if (key) book.endKeyFrame(never);
      while (li < rows && levels.k[li] < skip) {
        if (key) book.apply(levels.s[li], levels.p[li], levels.q[li], never);
        li++;
      }
      cursor.li = li;
    }
    const trades = frame.tr;
    if (trades) while (cursor.ti < trades.ts.length && trades.ts[cursor.ti] < endNs) cursor.ti++;
    const refs = frame.ref;
    if (refs) while (cursor.ri < refs.ts.length && refs.ts[cursor.ri] < endNs) cursor.ri++;
    const flow = frame.flow;
    if (flow) while (cursor.fi < flow.k.length && flow.k[cursor.fi] < skip) cursor.fi++;
    cursor.k = skip;
  }

  /**
   * Applies up to `maxQuanta` quanta of the frame in progress. Returns true once the frame is finished (also
   * when there was none).
   */
  advanceFrame(maxQuanta: number, nowMs: number = performance.now()): boolean {
    const cursor = this.cursor;
    const frame = cursor.frame;
    if (!frame) return true;

    const { n, q0 } = frame;
    const quantumNs = this.quantumNs;
    const touch = this.touch;
    const trades = frame.tr;
    const refs = frame.ref;
    const levels = frame.book;
    const flow = frame.flow;
    const l1 = frame.l1;
    const key = levels?.key === true;
    const book = this.book;
    const candles = this.candles;
    const depth = this.depth;
    const tradeRing = this.trades;
    const refRing = this.refs;
    const info = this.info;
    const agents = this.agents;

    const tradeRows = trades ? trades.ts.length : 0;
    const refRows = refs ? refs.ts.length : 0;
    const levelRows = levels ? levels.k.length : 0;
    const flowRows = flow ? flow.k.length : 0;
    let { li, ti, ri, fi } = cursor;
    let lastRef = touch.ref.last();
    const to = Math.min(n, cursor.k + Math.max(1, Math.floor(maxQuanta)));

    for (let k = cursor.k; k < to; k++) {
      const q = q0 + k;
      const endNs = (q + 1) * quantumNs;
      const last = k === n - 1;

      let changed = 0;
      if (levels) {
        const lk = levels.k;
        while (li < levelRows && lk[li] <= k) {
          if (book.apply(levels.s[li], levels.p[li], levels.q[li], nowMs)) changed++;
          li++;
        }
      }
      if (k === 0 && key) changed += book.endKeyFrame(nowMs);

      const tradeFrom = tradeRing.count;
      if (trades) {
        const ts = trades.ts;
        const from = ti;
        while (ti < tradeRows && (ts[ti] < endNs || last)) {
          for (const series of candles.values()) series.addTrade(ts[ti], trades.p[ti], trades.q[ti], trades.a[ti]);
          ti++;
        }
        if (ti > from) tradeRing.appendRows(trades, from, ti);
      }
      const refFrom = refRing.count;
      if (refs) {
        const ts = refs.ts;
        const from = ri;
        while (ri < refRows && (ts[ri] < endNs || last)) {
          lastRef = refs.p[ri];
          ri++;
        }
        if (ri > from) refRing.appendRows(refs, from, ri);
      }

      info.clearFlow();
      if (flow) {
        const fk = flow.k;
        while (fi < flowRows && (fk[fi] <= k || last)) {
          const kind = flow.kind[fi];
          const count = flow.c[fi];
          if (kind < FLOW_KINDS) this.flowTotals[kind] += count;
          info.addFlow(flow.g[fi], kind, count);
          fi++;
        }
      }

      let bid: number;
      let ask: number;
      let bidQty: number;
      let askQty: number;
      if (l1) {
        bid = l1.bb[k] === EMPTY_PRICE ? Number.NaN : l1.bb[k];
        ask = l1.ba[k] === EMPTY_PRICE ? Number.NaN : l1.ba[k];
        bidQty = l1.bq[k];
        askQty = l1.aq[k];
      } else {
        const bi = book.bids.bestIndex;
        const ai = book.asks.bestIndex;
        bid = bi < 0 ? Number.NaN : book.bids.prices[bi];
        ask = ai < 0 ? Number.NaN : book.asks.prices[ai];
        bidQty = bi < 0 ? 0 : book.bids.qtys[bi];
        askQty = ai < 0 ? 0 : book.asks.qtys[ai];
      }
      const twoSided = bid === bid && ask === ask;
      const mid = twoSided ? (bid + ask) / 2 : touch.mid.last();
      const spread = twoSided ? ask - bid : touch.spread.last();

      const index = touch.t.total;
      if (spread === spread) this.spreadSum += spread;
      if (index >= this.meanWindow) {
        const old = touch.spread.at(index - this.meanWindow);
        if (old === old) this.spreadSum -= old;
      }
      touch.t.push(endNs / 1e9);
      touch.bid.push(bid);
      touch.ask.push(ask);
      touch.bidQty.push(bidQty);
      touch.askQty.push(askQty);
      touch.mid.push(mid);
      touch.spread.push(spread);
      touch.spreadMean.push(this.spreadSum / Math.min(index + 1, this.meanWindow));
      if (lastRef !== lastRef) lastRef = mid;
      touch.ref.push(lastRef);

      if (mid === mid) {
        for (const series of candles.values()) series.mark(q * quantumNs, mid, lastRef);
      }
      if (depth) {
        const t0 = performance.now();
        depth.write(book, bid, ask);
        this.depthMs += performance.now() - t0;
      }
      this.nextQ = q + 1;
      this.journal?.endQuantum(q, book);

      // The low-cadence block describes the state at the end of its frame: it goes with the last quantum.
      const slow = last && frame.slow ? frame.slow : null;
      if (slow) this.slow = slow;

      info.q = q;
      info.endNs = endNs;
      info.tradeFrom = tradeFrom;
      info.tradeTo = tradeRing.count;
      info.refFrom = refFrom;
      info.refTo = refRing.count;
      info.levelRows = changed;
      info.slow = slow;
      if (agents) agents.quantum(info, tradeRing, mid);
      for (const listener of this.quantumListeners) listener(q, info);
    }

    cursor.k = to;
    cursor.li = li;
    cursor.ti = ti;
    cursor.ri = ri;
    cursor.fi = fi;
    this.version++;
    if (to < n) return false;
    cursor.frame = null;
    return true;
  }

  /**
   * Takes a new description of the same feed (the session said hello again). The units must be the same: a
   * feed with another tick, lot or price base is another store.
   */
  describe(feed: FeedDescription): void {
    this.feed = feed;
  }

  /**
   * Forgets everything, as before the first frame: the next key frame starts the store wherever it is. Used
   * when the source jumps (a seek in a recording).
   */
  restart(): void {
    this.cursor.frame = null;
    this.reset(0);
    this.nextQ = -1;
  }

  /** Bytes held by the typed arrays of the store. */
  memory(): StoreMemory {
    const touch = Object.values(this.touch).reduce((sum, ring: MirrorRing) => sum + ring.byteLength, 0);
    let candles = 0;
    for (const series of this.candles.values()) candles += series.byteLength;
    const book =
      (this.book.bids.prices.length + this.book.asks.prices.length) * 16 +
      this.book.changes.capacity * 14;
    const out = {
      touch,
      trades: this.trades.byteLength,
      refs: this.refs.byteLength,
      candles,
      depth: this.depth?.byteLength ?? 0,
      book,
      agents: this.agents?.byteLength ?? 0,
      journal: this.journal?.byteLength ?? 0,
      total: 0,
    };
    out.total = out.touch + out.trades + out.refs + out.candles + out.depth + out.book + out.agents + out.journal;
    return out;
  }

  /** Forgets everything and starts again at quantum `q0` (used when the feed jumps). */
  private reset(q0: number): void {
    this.baseQ = q0;
    this.nextQ = q0;
    this.book.clear();
    this.journal?.reset();
    for (const ring of Object.values(this.touch) as MirrorRing[]) ring.clear();
    this.trades.clear();
    this.refs.clear();
    for (const series of this.candles.values()) series.clear();
    this.depth?.clear();
    this.spreadSum = 0;
    this.flowTotals.fill(0);
    this.slow = null;
    this.agents?.clear();
    for (const listener of this.resetListeners) listener(q0);
  }
}
