import { describe, expect, it } from "vitest";
import { decodeMessage, encodeMessage, type FrameMessage } from "../protocol";
import { SyntheticMarket, type BookSnapshot } from "../sources/syntheticMarket";
import { Book } from "./book";
import { CandleSeries } from "./candles";
import { DepthHistory, dequantizeDepth, quantizeDepth } from "./depthHistory";
import { FeedStore, type QuantumInfo } from "./feedStore";
import { MirrorRing } from "./ring";

function rebuilt(book: Book): BookSnapshot {
  const side = (s: Book["bids"]) =>
    Array.from({ length: s.length }, (_, i) => [s.prices[i], s.qtys[i]] as [number, number]);
  return { bids: side(book.bids), asks: side(book.asks) };
}

/** Sends a frame through the codec, as it would travel, before applying it. */
function viaWire(frame: FrameMessage): FrameMessage {
  return decodeMessage(encodeMessage(frame)) as FrameMessage;
}

describe("MirrorRing", () => {
  it("hands out contiguous windows across the wrap", () => {
    const ring = new MirrorRing(5);
    for (let i = 0; i < 13; i++) ring.push(i);
    expect(ring.length).toBe(5);
    expect(ring.first).toBe(8);
    expect([...ring.tail(5)]).toEqual([8, 9, 10, 11, 12]);
    expect([...ring.tail(3)]).toEqual([10, 11, 12]);
    expect([...ring.range(9, 12)]).toEqual([9, 10, 11]);
    expect([...ring.range(0, 100)]).toEqual([8, 9, 10, 11, 12]);
    expect(ring.at(11)).toBe(11);
    ring.setLast(99);
    expect([...ring.tail(2)]).toEqual([11, 99]);
  });
});

describe("Book", () => {
  it("keeps levels sorted and removes a level on zero", () => {
    const book = new Book();
    for (const [side, price, qty] of [[1, 10, 5], [1, 8, 2], [1, 9, 7], [-1, 12, 1], [-1, 11, 4], [1, 9, 0], [1, 7, 3]] as const) {
      book.apply(side, price, qty, 0);
    }
    expect(rebuilt(book)).toEqual({ bids: [[7, 3], [8, 2], [10, 5]], asks: [[11, 4], [12, 1]] });
    expect(book.bids.prices[book.bids.bestIndex]).toBe(10);
    expect(book.asks.prices[book.asks.bestIndex]).toBe(11);
    expect(book.bids.quantityAt(8)).toBe(2);
    expect(book.bids.quantityAt(9)).toBe(0);
  });

  it("grows past its initial capacity", () => {
    const book = new Book();
    for (let p = 5000; p > 0; p--) book.apply(1, p * 3, p, 0);
    expect(book.bids.length).toBe(5000);
    expect(book.bids.prices[0]).toBe(3);
    expect(book.bids.prices[4999]).toBe(15000);
    expect(book.bids.quantityAt(300)).toBe(100);
  });

  it("a key frame drops the levels it does not mention and logs only real changes", () => {
    const book = new Book();
    book.apply(1, 10, 5, 0);
    book.apply(1, 9, 5, 0);
    book.apply(-1, 11, 5, 0);
    const before = book.changes.count;
    book.beginKeyFrame();
    book.apply(1, 10, 5, 1); // unchanged
    book.apply(-1, 11, 6, 1); // changed
    book.endKeyFrame(1); // 9 was stale
    expect(rebuilt(book)).toEqual({ bids: [[10, 5]], asks: [[11, 6]] });
    expect(book.staleLevels).toBe(1);
    expect(book.changes.count - before).toBe(2);
  });
});

describe("FeedStore: key frame + deltas rebuild the book of the source", () => {
  it("matches the generator's book after every frame, in real-time and in fast frames", () => {
    for (const perFrame of [1, 10]) {
      const market = new SyntheticMarket({ seed: 11 });
      const hello = market.hello();
      const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
      let keyFrames = 0;
      for (let i = 0; i < 400; i++) {
        const frame = market.nextFrame(perFrame);
        if (frame.book!.key) keyFrames++;
        expect(store.applyFrame(viaWire(frame), 0)).toBe(true);
        expect(rebuilt(store.book)).toEqual(market.snapshot());
      }
      expect(keyFrames).toBeGreaterThan(perFrame === 1 ? 7 : 70);
      expect(store.lastQ).toBe(market.nextQuantum - 1);
    }
  });

  it("the touch series agrees with the rebuilt book at the end of every quantum", () => {
    const market = new SyntheticMarket({ seed: 3 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    store.onQuantum(() => {
      const { bids, asks } = store.book;
      expect(store.touch.bid.last()).toBe(bids.prices[bids.bestIndex]);
      expect(store.touch.ask.last()).toBe(asks.prices[asks.bestIndex]);
      expect(store.touch.bidQty.last()).toBe(bids.qtys[bids.bestIndex]);
      expect(store.touch.askQty.last()).toBe(asks.qtys[asks.bestIndex]);
    });
    for (let i = 0; i < 100; i++) store.applyFrame(viaWire(market.nextFrame(7)), 0);
    expect(store.quanta).toBe(market.nextQuantum);
  });

  it("a client that joins late waits for a key frame and then agrees", () => {
    const market = new SyntheticMarket({ seed: 5 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    for (let i = 0; i < 23; i++) market.nextFrame(1);
    let applied = 0;
    for (let i = 0; i < 120; i++) {
      const frame = market.nextFrame(1);
      if (store.applyFrame(viaWire(frame), 0)) {
        applied++;
        expect(rebuilt(store.book)).toEqual(market.snapshot());
      }
    }
    expect(store.droppedFrames).toBe(27); // quanta 23…49, until the key frame at quantum 50
    expect(store.baseQ).toBe(50);
    expect(applied).toBe(120 - 27);
  });

  it("a gap in the feed is not papered over", () => {
    const market = new SyntheticMarket({ seed: 5 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    store.applyFrame(viaWire(market.nextFrame(1)), 0);
    market.nextFrame(1); // lost
    expect(store.applyFrame(viaWire(market.nextFrame(1)), 0)).toBe(false);
    expect(store.lastQ).toBe(0);
  });

  it("keeps every trade and the reference prints", () => {
    const market = new SyntheticMarket({ seed: 9 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false, tradeCapacity: 64 });
    let trades = 0;
    let volume = 0;
    let lastPrice = 0;
    for (let i = 0; i < 300; i++) {
      const frame = market.nextFrame(1);
      trades += frame.tr!.ts.length;
      for (let j = 0; j < frame.tr!.ts.length; j++) {
        volume += frame.tr!.q[j];
        lastPrice = frame.tr!.p[j];
      }
      store.applyFrame(viaWire(frame), 0);
    }
    expect(store.trades.count).toBe(trades);
    expect(store.trades.capacity).toBe(64);
    expect(store.trades.p[(trades - 1) & store.trades.mask]).toBe(lastPrice);
    const oneSecond = store.candles.get(1)!;
    expect(oneSecond.total).toBe(30);
    expect(oneSecond.volume.tail(30).reduce((a, b) => a + b, 0)).toBe(volume);
    expect(store.refs.count).toBeGreaterThan(100);
  });
});

/** A copy of what a listener saw in one quantum (the `info` object itself is reused by the store). */
interface SeenQuantum {
  q: number;
  endNs: number;
  tradeFrom: number;
  tradeTo: number;
  refFrom: number;
  refTo: number;
  levelRows: number;
  slow: boolean;
  /** `flow[g + 1][kind]`; row 0 is the sum over groups. */
  flow: number[][];
}

function copyInfo(info: QuantumInfo, groups: number): SeenQuantum {
  const flow: number[][] = [];
  for (let g = -1; g < groups; g++) flow.push([0, 1, 2, 3].map((kind) => info.flowCount(g, kind)));
  const { q, endNs, tradeFrom, tradeTo, refFrom, refTo, levelRows } = info;
  return { q, endNs, tradeFrom, tradeTo, refFrom, refTo, levelRows, slow: info.slow !== null, flow };
}

describe("FeedStore: per-quantum notice", () => {
  const QUANTA = 300;

  /** Runs `QUANTA` quanta of the synthetic market through a store, `perFrame` quanta per frame. */
  function run(perFrame: number, slice = 0): { seen: SeenQuantum[]; store: FeedStore; frames: FrameMessage[] } {
    const market = new SyntheticMarket({ seed: 17 });
    const hello = market.hello();
    const feed = hello.session.feeds[0]!;
    const store = new FeedStore(feed, hello.session.quantum_ns, { depth: false });
    const seen: SeenQuantum[] = [];
    const frames: FrameMessage[] = [];
    store.onQuantum((q, info) => {
      // The store reflects exactly this quantum while the listener runs.
      expect(info.q).toBe(q);
      expect(store.lastQ).toBe(q);
      expect(info.endNs).toBe((q + 1) * store.quantumNs);
      expect(store.touch.t.last()).toBe(info.endNs / 1e9);
      expect(store.trades.count).toBe(info.tradeTo);
      expect(store.refs.count).toBe(info.refTo);
      for (let i = info.tradeFrom; i < info.tradeTo; i++) {
        const ts = store.trades.ts[i & store.trades.mask]!;
        expect(ts).toBeLessThan(info.endNs);
        expect(ts).toBeGreaterThanOrEqual(info.endNs - store.quantumNs);
      }
      for (let i = info.refFrom; i < info.refTo; i++) {
        const ts = store.refs.ts[i & store.refs.mask]!;
        expect(ts).toBeLessThan(info.endNs);
        expect(ts).toBeGreaterThanOrEqual(info.endNs - store.quantumNs);
      }
      if (info.slow) expect(store.slow).toBe(info.slow);
      seen.push(copyInfo(info, feed.groups.length));
    });
    while (market.nextQuantum < QUANTA) {
      const frame = viaWire(market.nextFrame(Math.min(perFrame, QUANTA - market.nextQuantum)));
      frames.push(frame);
      if (slice > 0) {
        expect(store.beginFrame(frame)).toBe(true);
        let calls = 0;
        while (!store.advanceFrame(slice, 0)) calls++;
        expect(calls).toBe(Math.ceil(frame.n / slice) - 1);
        expect(store.frameInProgress).toBe(false);
      } else {
        expect(store.applyFrame(frame, 0)).toBe(true);
      }
    }
    return { seen, store, frames };
  }

  it("tells every listener which trades, prints, level rows and order counts belong to the quantum", () => {
    const { seen, store, frames } = run(1);
    expect(seen.length).toBe(QUANTA);
    let trades = 0;
    let refs = 0;
    const flow = new Map<string, number>();
    const totals = [0, 0, 0, 0];
    for (const [i, frame] of frames.entries()) {
      const info = seen[i]!;
      expect(info.q).toBe(frame.q0);
      // One quantum per frame: the rows of the frame are the rows of the quantum.
      expect(info.tradeFrom).toBe(trades);
      trades += frame.tr!.ts.length;
      expect(info.tradeTo).toBe(trades);
      expect(info.refFrom).toBe(refs);
      refs += frame.ref!.ts.length;
      expect(info.refTo).toBe(refs);
      flow.clear();
      for (let j = 0; j < frame.flow!.c.length; j++) {
        const key = `${frame.flow!.g[j]}:${frame.flow!.kind[j]}`;
        flow.set(key, (flow.get(key) ?? 0) + frame.flow!.c[j]!);
        totals[frame.flow!.kind[j]!]! += frame.flow!.c[j]!;
      }
      for (let g = 0; g < info.flow.length - 1; g++) {
        for (let kind = 0; kind < 4; kind++) expect(info.flow[g + 1]![kind]).toBe(flow.get(`${g}:${kind}`) ?? 0);
      }
      for (let kind = 0; kind < 4; kind++) {
        let sum = 0;
        for (let g = 1; g < info.flow.length; g++) sum += info.flow[g]![kind]!;
        expect(info.flow[0]![kind]).toBe(sum);
      }
      expect(info.slow).toBe(frame.slow !== undefined);
    }
    expect(trades).toBeGreaterThan(500);
    expect(store.trades.count).toBe(trades);
    expect([...store.flowTotals]).toEqual(totals);
    expect(seen.filter((info) => info.slow).length).toBe(QUANTA / 10);
  });

  it("counts as level rows the levels whose quantity changed, key frames included", () => {
    const market = new SyntheticMarket({ seed: 23 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0]!, hello.session.quantum_ns, { depth: false });
    const counts: number[] = [];
    store.onQuantum((_q, info) => counts.push(info.levelRows));
    const flat = (snapshot: BookSnapshot) => {
      const out = new Map<string, number>();
      for (const [price, qty] of snapshot.bids) out.set(`b${price}`, qty);
      for (const [price, qty] of snapshot.asks) out.set(`a${price}`, qty);
      return out;
    };
    let before = new Map<string, number>();
    let keyFrames = 0;
    for (let i = 0; i < 120; i++) {
      const frame = market.nextFrame(1);
      if (frame.book!.key) keyFrames++;
      store.applyFrame(viaWire(frame), 0);
      const after = flat(market.snapshot());
      let changed = 0;
      for (const [level, qty] of after) if (before.get(level) !== qty) changed++;
      for (const level of before.keys()) if (!after.has(level)) changed++;
      expect(counts[i]).toBe(changed);
      before = after;
    }
    expect(keyFrames).toBe(3);
    // The first quantum builds the whole book; the later key frames repeat it and add nothing.
    expect(counts[0]).toBeGreaterThan(400);
    expect(counts[50]).toBeLessThan(100);
    expect(counts[100]).toBeLessThan(100);
  });

  it("does not depend on how the quanta are packed into frames, nor on applying a frame in slices", () => {
    const reference = run(1);
    for (const [perFrame, slice] of [[7, 0], [50, 0], [50, 3], [50, 1], [50, 64]] as const) {
      const other = run(perFrame, slice);
      // The low-cadence block travels with a frame, so the quantum it is reported with does depend on the packing.
      const withoutSlow = (seen: SeenQuantum[]) => seen.map((info) => ({ ...info, slow: false }));
      expect(withoutSlow(other.seen)).toEqual(withoutSlow(reference.seen));
      expect(other.seen.filter((info) => info.slow).length).toBe(other.frames.filter((frame) => frame.slow).length);
      expect(rebuilt(other.store.book)).toEqual(rebuilt(reference.store.book));
      expect(other.store.version).toBe(
        slice > 0 ? other.frames.reduce((sum, frame) => sum + Math.ceil(frame.n / slice), 0) : other.frames.length,
      );
      for (const name of ["t", "bid", "ask", "mid", "spread", "spreadMean", "ref"] as const) {
        expect([...other.store.touch[name].tail(QUANTA)]).toEqual([...reference.store.touch[name].tail(QUANTA)]);
      }
      expect([...other.store.trades.ts.subarray(0, other.store.trades.count)]).toEqual(
        [...reference.store.trades.ts.subarray(0, reference.store.trades.count)],
      );
      expect([...other.store.candles.get(1)!.volume.tail(30)]).toEqual([...reference.store.candles.get(1)!.volume.tail(30)]);
    }
  });

  it("answers zero for a kind or a group it has not seen, and keeps old listeners working", () => {
    const market = new SyntheticMarket({ seed: 2 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0]!, hello.session.quantum_ns, { depth: false });
    const quanta: number[] = [];
    let infos = 0;
    const off = store.onQuantum((q) => quanta.push(q));
    store.onQuantum((_q, info) => {
      infos++;
      expect(info.flowCount(-1, 4)).toBe(0);
      expect(info.flowCount(-1, -1)).toBe(0);
      expect(info.flowCount(200, 0)).toBe(0);
      expect(info.flowCount(-2, 0)).toBe(0);
    });
    store.applyFrame(market.nextFrame(5), 0);
    off();
    store.applyFrame(market.nextFrame(5), 0);
    expect(quanta).toEqual([0, 1, 2, 3, 4]);
    expect(infos).toBe(10);
  });

  it("tells when the store starts again, and refuses a second frame while one is in progress", () => {
    const market = new SyntheticMarket({ seed: 5 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0]!, hello.session.quantum_ns, { depth: false });
    const resets: number[] = [];
    store.onReset((q0) => resets.push(q0));
    store.applyFrame(market.nextFrame(10), 0);
    for (let i = 0; i < 4; i++) market.nextFrame(10); // lost: quanta 10…49
    const keyFrame = market.nextFrame(10);
    expect(keyFrame.book!.key).toBe(true);
    expect(store.beginFrame(keyFrame)).toBe(true);
    expect(resets).toEqual([0, 50]);
    expect(store.frameQuantaLeft).toBe(10);
    expect(() => store.beginFrame(market.nextFrame(1))).toThrow();
    expect(store.advanceFrame(4, 0)).toBe(false);
    expect(store.lastQ).toBe(53);
    expect(store.advanceFrame(100, 0)).toBe(true);
    expect(store.lastQ).toBe(59);
    expect(store.trades.count).toBe(keyFrame.tr!.ts.length);
  });
});

describe("FeedStore: frames that repeat what it holds", () => {
  function fresh(seed: number): { market: SyntheticMarket; store: FeedStore } {
    const market = new SyntheticMarket({ seed });
    const hello = market.hello();
    return { market, store: new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false }) };
  }

  it("ignores a frame it already holds and takes only the new quanta of one that overlaps", () => {
    const whole = fresh(41);
    const resumed = fresh(41);
    const frames: FrameMessage[] = [];
    for (let i = 0; i < 30; i++) frames.push(whole.market.nextFrame(7));
    for (const frame of frames) whole.store.applyFrame(viaWire(frame), 0);

    // The second store receives the same feed, loses the connection after quantum 60 (in the middle of a
    // frame, since it had applied only part of it) and is sent the history again from the key frame at 50.
    const seen: number[] = [];
    resumed.store.onQuantum((q) => seen.push(q));
    let applied = 0;
    for (const frame of frames) {
      if (frame.q0 + frame.n > 61) break;
      resumed.store.applyFrame(viaWire(frame), 0);
      applied++;
    }
    expect(resumed.store.lastQ).toBeLessThanOrEqual(60);
    const at = resumed.store.nextQ;
    const from = frames.findIndex((frame) => frame.q0 === 50);
    expect(frames[from].book!.key).toBe(true);
    expect(from).toBeLessThan(applied);
    let duplicates = 0;
    for (const frame of frames.slice(from)) {
      const taken = resumed.store.applyFrame(viaWire(frame), 0);
      if (frame.q0 + frame.n <= at) {
        expect(taken).toBe(false);
        duplicates++;
      } else expect(taken).toBe(true);
    }
    expect(duplicates).toBeGreaterThan(0);
    expect(resumed.store.duplicateFrames).toBe(duplicates);
    expect(resumed.store.droppedFrames).toBe(0);
    // Every quantum was announced exactly once and the two stores hold the same.
    expect(seen).toEqual(Array.from({ length: whole.store.nextQ }, (_, q) => q));
    expect(resumed.store.baseQ).toBe(0);
    expect(rebuilt(resumed.store.book)).toEqual(rebuilt(whole.store.book));
    expect(resumed.store.trades.count).toBe(whole.store.trades.count);
    expect(resumed.store.refs.count).toBe(whole.store.refs.count);
    expect([...resumed.store.flowTotals]).toEqual([...whole.store.flowTotals]);
    for (const name of ["t", "bid", "ask", "mid", "spread", "ref"] as const) {
      expect([...resumed.store.touch[name].tail(1000)]).toEqual([...whole.store.touch[name].tail(1000)]);
    }
    expect(resumed.store.agents!.flow.sum(0, 1000, -1, -1)).toBe(whole.store.agents!.flow.sum(0, 1000, -1, -1));
  });

  it("a key frame that overlaps rebuilds the book even if the store had drifted", () => {
    // Two generators of the same market, packed differently: the store follows the first up to quantum 54 and
    // is then sent the key frame of the second, which covers quanta 50…59.
    const { market: byFive, store } = fresh(43);
    const { market: byTen } = fresh(43);
    for (let i = 0; i < 11; i++) store.applyFrame(viaWire(byFive.nextFrame(5)), 0);
    expect(store.nextQ).toBe(55);
    for (let i = 0; i < 5; i++) byTen.nextFrame(10);
    const keyFrame = byTen.nextFrame(10);
    expect([keyFrame.q0, keyFrame.n, keyFrame.book!.key]).toEqual([50, 10, true]);

    store.book.apply(1, -999_999, 123, 0);
    store.book.apply(-1, 999_999, 456, 0);
    const changesBefore = store.book.changes.count;
    const tradesBefore = store.trades.count;
    const seen: number[] = [];
    store.onQuantum((q) => seen.push(q));
    expect(store.applyFrame(viaWire(keyFrame), 5)).toBe(true);
    expect(seen).toEqual([55, 56, 57, 58, 59]);
    expect(store.baseQ).toBe(0);
    expect(rebuilt(store.book)).toEqual(byTen.snapshot());
    // Only the trades of the new quanta were appended.
    let fresher = 0;
    for (const ts of keyFrame.tr!.ts) if (ts >= 55 * store.quantumNs) fresher++;
    expect(store.trades.count - tradesBefore).toBe(fresher);
    // What the replay changed is stamped in the past, so nothing flashes; the new quanta are stamped now.
    const log = store.book.changes;
    const stamps = new Set<number>();
    for (let i = changesBefore; i < log.count; i++) stamps.add(log.at[i % log.capacity]);
    expect([...stamps].sort()).toEqual([Number.NEGATIVE_INFINITY, 5]);
  });

  it("restart forgets everything and waits for a key frame anywhere", () => {
    const { market, store } = fresh(47);
    const resets: number[] = [];
    store.onReset((q0) => resets.push(q0));
    for (let i = 0; i < 20; i++) store.applyFrame(market.nextFrame(10), 0);
    store.restart();
    expect(store.nextQ).toBe(-1);
    expect(store.quanta).toBe(0);
    expect(store.trades.count).toBe(0);
    // Going back in time is fine after a restart: the same frames can be played again.
    const again = new SyntheticMarket({ seed: 47 });
    again.nextFrame(50);
    again.nextFrame(1); // the key frame at quantum 50, lost
    expect(store.applyFrame(again.nextFrame(1), 0)).toBe(false); // not a key frame
    for (let i = 0; i < 48; i++) again.nextFrame(1);
    expect(store.applyFrame(again.nextFrame(10), 0)).toBe(true);
    expect(store.baseQ).toBe(100);
    expect(rebuilt(store.book)).toEqual(again.snapshot());
    expect(resets).toEqual([0, 0, 100]);
  });
});

describe("CandleSeries", () => {
  const second = 1e9;

  it("aggregates trades into open, high, low, close and volume", () => {
    const candles = new CandleSeries(second, 100);
    candles.addTrade(0.1 * second, 100, 2, 1);
    candles.addTrade(0.5 * second, 104, 1, -1);
    candles.addTrade(0.9 * second, 98, 3, 1);
    candles.addTrade(1.2 * second, 99, 5, -1);
    expect(candles.total).toBe(2);
    expect([...candles.t.tail(2)]).toEqual([0, 1]);
    expect([...candles.open.tail(2)]).toEqual([100, 99]);
    expect([...candles.high.tail(2)]).toEqual([104, 99]);
    expect([...candles.low.tail(2)]).toEqual([98, 99]);
    expect([...candles.close.tail(2)]).toEqual([98, 99]);
    expect([...candles.volume.tail(2)]).toEqual([6, 5]);
    expect([...candles.buyVolume.tail(2)]).toEqual([5, 0]);
  });

  it("fills intervals without trades with flat candles at the previous close", () => {
    const candles = new CandleSeries(second, 100);
    candles.addTrade(0.2 * second, 50, 1, 1);
    candles.mark(1 * second, 50.5, 51);
    candles.mark(2 * second, 50.5, 51);
    candles.addTrade(3.7 * second, 53, 2, 1);
    expect([...candles.t.tail(4)]).toEqual([0, 1, 2, 3]);
    expect([...candles.open.tail(4)]).toEqual([50, 50, 50, 53]);
    expect([...candles.close.tail(4)]).toEqual([50, 50, 50, 53]);
    expect([...candles.volume.tail(4)]).toEqual([1, 0, 0, 2]);
    expect(candles.mid.at(2)).toBe(50.5);
  });

  it("a candle that was opened by the clock takes its open from its first trade", () => {
    const candles = new CandleSeries(second, 100);
    candles.addTrade(0.5 * second, 10, 1, 1);
    candles.mark(1 * second, 10.5, 10);
    candles.addTrade(1.5 * second, 12, 1, 1);
    candles.addTrade(1.6 * second, 11, 1, -1);
    expect([candles.open.last(), candles.high.last(), candles.low.last(), candles.close.last()]).toEqual([12, 12, 11, 11]);
  });

  it("5 s and 1 min candles are the aggregation of the 1 s candles", () => {
    const market = new SyntheticMarket({ seed: 21 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    for (let i = 0; i < 1250; i++) store.applyFrame(market.nextFrame(1), 0);
    const s1 = store.candles.get(1)!;
    for (const seconds of [5, 60] as const) {
      const big = store.candles.get(seconds)!;
      expect(big.total).toBe(Math.ceil(125 / seconds));
      for (let k = 0; k < big.total; k++) {
        const from = k * seconds;
        const to = Math.min(s1.total, from + seconds);
        const traded = [];
        for (let i = from; i < to; i++) if (s1.volume.at(i) > 0) traded.push(i);
        let volume = 0;
        for (let i = from; i < to; i++) volume += s1.volume.at(i);
        expect(big.volume.at(k)).toBe(volume);
        if (traded.length === 0) continue;
        expect(big.open.at(k)).toBe(s1.open.at(traded[0]));
        expect(big.close.at(k)).toBe(s1.close.at(traded[traded.length - 1]));
        expect(big.high.at(k)).toBe(Math.max(...traded.map((i) => s1.high.at(i))));
        expect(big.low.at(k)).toBe(Math.min(...traded.map((i) => s1.low.at(i))));
      }
    }
  });
});

describe("DepthHistory", () => {
  it("quantises quantities on a log scale that can be inverted within one step", () => {
    expect(quantizeDepth(0)).toBe(0);
    for (const qty of [1, 17, 5_000, 123_456, 9e7]) {
      const back = dequantizeDepth(quantizeDepth(qty));
      expect(Math.abs(Math.log(back / qty))).toBeLessThan(0.05);
    }
  });

  it("writes each level into the bucket of every resolution that covers it", () => {
    const depth = new DepthHistory({ capacity: 4, rows: 8, lods: [1, 4] });
    const book = new Book();
    book.apply(1, 99, 1000, 0); // best bid
    book.apply(1, 97, 3000, 0);
    book.apply(1, 90, 500, 0); // outside the 1-tick window, inside the 4-tick one
    book.apply(-1, 100, 2000, 0); // best ask
    book.apply(-1, 300, 10, 0); // outside both
    depth.write(book, 99, 100);
    const center = depth.centerOf(0);
    expect(center).toBe(100); // 99.5 rounded to the 4-tick grid
    const cell = (lod: number, price: number, channel: number) => {
      const row = Math.floor((price - center) / depth.lods[lod]) + depth.rows / 2;
      return depth.data[(lod * depth.rows + row) * 2 + channel];
    };
    expect(cell(0, 99, 0)).toBe(quantizeDepth(1000));
    expect(cell(0, 97, 0)).toBe(quantizeDepth(3000));
    expect(cell(0, 100, 1)).toBe(quantizeDepth(2000));
    expect(cell(0, 100, 0)).toBe(0);
    // 4-tick buckets: [96, 100) holds both near bids, [88, 92) the far one.
    expect(cell(1, 96, 0)).toBe(quantizeDepth(4000));
    expect(cell(1, 90, 0)).toBe(quantizeDepth(500));
    expect(cell(1, 100, 1)).toBe(quantizeDepth(2000));
    expect(depth.data.reduce((n, b) => n + (b > 0 ? 1 : 0), 0)).toBe(6);
  });
});
