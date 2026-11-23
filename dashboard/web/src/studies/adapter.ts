// Feeds the studies of one source from its `FeedStore`.
//
// The store calls `onQuantum` once per quantum, with the store already at the end of that quantum: the touch,
// the full book, the trades and the reference prints stamped before its end, and its order counts. The adapter
// turns that into one `StudyInput` (reused from call to call) and pushes it into the study engine. When the
// store starts again (`onReset`: the first frame, a jump, a key frame after a gap), the engine starts again too.
//
// What the protocol does not carry, and how the adapter copes:
//   * the basis of the reference instrument (perpetual minus spot, `fundamental.replay.base_ticks` of the
//     model): `refBasisTicks` is null and `mid-v` estimates it, saying so in its notes. A field
//     `ref_base_ticks` in the feed description of the hello would make it exact;
//   * a flag for a book that is not usable (the gaps of a real tape): the adapter asks `isBookValid`, which the
//     application answers from the `gap` marks of the feed; without it every book is taken as usable.

import type { FeedDescription } from "../core/protocol";
import type { FeedStore, QuantumInfo } from "../core/store";
import type { StudyEngine } from "./engine";
import type { StudyInput, StudySource } from "./types";

/** The description of a feed as the studies need it. */
export function studySourceOf(feed: FeedDescription, quantumNs: number): StudySource {
  const basis = (feed as FeedDescription & { ref_base_ticks?: unknown }).ref_base_ticks;
  return {
    feed: feed.feed,
    kind: feed.source,
    quantumNs,
    tickSize: feed.tick_size,
    lotSize: feed.lot_size,
    priceBase: feed.price_base,
    orderCounts: feed.caps.order_counts,
    reference: feed.caps.reference,
    // Not in `mlf/1` yet; read if a later version of the hello carries it.
    refBasisTicks: typeof basis === "number" && Number.isFinite(basis) ? basis : null,
  };
}

export interface StoreAdapterOptions {
  /** Whether the book at the end of the quantum ending at `endNs` is usable; true when absent. */
  isBookValid?: (endNs: number) => boolean;
}

/** Order message kinds counted as order messages: submit, cancel and amend (rejections are left out). */
const ORDER_KINDS = [0, 1, 2] as const;

export class StoreStudyAdapter {
  readonly store: FeedStore;
  readonly engine: StudyEngine;
  /** Milliseconds spent in the studies, in total and on the latest quantum. */
  totalMs = 0;
  lastMs = 0;
  quanta = 0;

  private readonly input: StudyInput;
  private readonly isBookValid: ((endNs: number) => boolean) | null;
  private readonly unsubscribe: Array<() => void>;

  constructor(store: FeedStore, engine: StudyEngine, options: StoreAdapterOptions = {}) {
    this.store = store;
    this.engine = engine;
    this.isBookValid = options.isBookValid ?? null;
    const trades = store.trades;
    this.input = {
      q: -1,
      endNs: 0,
      bid: Number.NaN,
      ask: Number.NaN,
      bidQty: 0,
      askQty: 0,
      mid: Number.NaN,
      ref: Number.NaN,
      trades: { ts: trades.ts, p: trades.p, q: trades.q, a: trades.a, mask: trades.mask },
      tradeFrom: 0,
      tradeTo: 0,
      book: { bids: store.book.bids, asks: store.book.asks },
      bookValid: true,
      levelRows: 0,
      orderMessages: Number.NaN,
    };
    this.unsubscribe = [
      store.onQuantum((q, info) => this.quantum(q, info)),
      store.onReset(() => engine.reset()),
    ];
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
  }

  private quantum(q: number, info: QuantumInfo): void {
    const t0 = performance.now();
    const { store, input } = this;
    const touch = store.touch;
    input.q = q;
    input.endNs = info.endNs;
    input.bid = touch.bid.last();
    input.ask = touch.ask.last();
    input.bidQty = touch.bidQty.last();
    input.askQty = touch.askQty.last();
    input.mid = touch.mid.last();
    // The last reference print itself: the touch series carries the mid in its place before the first print.
    const refs = store.refs;
    input.ref = refs.count > 0 ? refs.p[(refs.count - 1) & refs.mask] : Number.NaN;
    input.tradeFrom = info.tradeFrom;
    input.tradeTo = info.tradeTo;
    input.bookValid = this.isBookValid ? this.isBookValid(info.endNs) : true;
    input.levelRows = info.levelRows;
    if (store.feed.caps.order_counts) {
      let messages = 0;
      for (const kind of ORDER_KINDS) messages += info.flowCount(-1, kind);
      input.orderMessages = messages;
    } else {
      input.orderMessages = Number.NaN;
    }
    this.engine.push(input);
    this.lastMs = performance.now() - t0;
    this.totalMs += this.lastMs;
    this.quanta++;
  }
}
