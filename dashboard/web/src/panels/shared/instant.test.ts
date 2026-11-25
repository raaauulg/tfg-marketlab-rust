import { afterEach, describe, expect, it } from "vitest";
import { decodeMessage, encodeMessage, type FrameMessage } from "../../core/protocol";
import { bufferSource, RecordingReader } from "../../core/recording";
import { SyntheticMarket } from "../../core/sources/syntheticMarket";
import { FeedStore, type Book } from "../../core/store";
import {
  fixInstant,
  fixedInstant,
  gotoInstant,
  instantSpan,
  instantView,
  parseClock,
  quantumOf,
  releaseInstant,
  stepInstant,
  tradesEndAt,
} from "./instant";

type Levels = { bids: [number, number][]; asks: [number, number][] };

function levelsOf(book: Book): Levels {
  const side = (s: Book["bids"]) => Array.from({ length: s.length }, (_, i) => [s.prices[i], s.qtys[i]] as [number, number]);
  return { bids: side(book.bids), asks: side(book.asks) };
}

/** What a panel showing the present would have read at the end of every quantum: the book and the newest trade. */
interface Seen {
  levels: Levels;
  /** Sequence number one past the newest trade. */
  tradeEnd: number;
  bid: number;
  ask: number;
}

function runSynthetic(quanta: number, perFrame = 1, seed = 31): { store: FeedStore; seen: Map<number, Seen> } {
  const market = new SyntheticMarket({ seed });
  const hello = market.hello();
  const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
  const seen = new Map<number, Seen>();
  store.onQuantum((q) => seen.set(q, { levels: levelsOf(store.book), tradeEnd: store.trades.count, bid: store.touch.bid.last(), ask: store.touch.ask.last() }));
  for (let i = 0; i < quanta / perFrame; i++) store.applyFrame(decodeMessage(encodeMessage(market.nextFrame(perFrame))) as FrameMessage, 0);
  return { store, seen };
}

afterEach(() => releaseInstant());

describe("the fixed instant", () => {
  it("shows the book, the touch and the tape exactly as they were live at that instant", () => {
    const { store, seen } = runSynthetic(900, 3);
    const span = instantSpan(store)!;
    expect(span.fromNs).toBe(store.quantumNs);
    expect(span.toNs).toBe(store.timeNs);
    expect(store.lastQ).toBeGreaterThan(800);
    for (const q of [0, 1, 49, 50, 51, 333, 600, store.lastQ - 1, store.lastQ]) {
      const tNs = (q + 1) * store.quantumNs;
      expect(fixInstant(store, tNs)).toBe(tNs);
      const view = instantView(store);
      expect(view.kind).toBe("at");
      if (view.kind !== "at") continue;
      expect(view.q).toBe(q);
      expect(levelsOf(view.book)).toEqual(seen.get(q)!.levels);
      // The touch series at the index of the instant is the touch of that quantum.
      expect(store.touch.bid.at(view.index)).toBe(seen.get(q)!.bid);
      expect(store.touch.ask.at(view.index)).toBe(seen.get(q)!.ask);
      // The tape ends at the last trade the store had at the end of that quantum.
      expect(tradesEndAt(store, tNs)).toBe(seen.get(q)!.tradeEnd);
    }
  });

  it("a recording the server wrote (`protocol/fixtures/`): book and tape at every instant", async () => {
    const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as {
      existsSync(path: string): boolean;
      readFileSync(path: string): Uint8Array;
    };
    const path = new URL("../../../../protocol/fixtures/synthetic-25s-seed1-per-quantum.mlrec", import.meta.url).pathname;
    if (!fs.existsSync(path)) return;
    const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(path))));
    const store = new FeedStore(reader.hello.session.feeds[0], reader.quantumNs, { depth: false });
    const seen = new Map<number, Seen>();
    store.onQuantum((q) => seen.set(q, { levels: levelsOf(store.book), tradeEnd: store.trades.count, bid: Number.NaN, ask: Number.NaN }));
    for (let i = 0; i < reader.chunks.length; i++) {
      for (const bytes of await reader.chunk(i)) {
        const message = decodeMessage(bytes);
        if (message.t === "f" && (message.inst ?? 0) === 0 && message.feed === store.feed.feed) store.applyFrame(message, 0);
      }
    }
    expect(seen.size).toBeGreaterThan(100);
    for (const [q, live] of seen) {
      const tNs = (q + 1) * store.quantumNs;
      const view = instantView(store, tNs);
      expect(view.kind, `quantum ${q}`).toBe("at");
      if (view.kind === "at") expect(levelsOf(view.book), `quantum ${q}`).toEqual(live.levels);
      expect(tradesEndAt(store, tNs), `quantum ${q}`).toBe(live.tradeEnd);
    }
  });

  it("stays put while the session runs on, and says when it is no longer retained", () => {
    const market = new SyntheticMarket({ seed: 2 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false, historyQuanta: 300 });
    for (let i = 0; i < 200; i++) store.applyFrame(market.nextFrame(1), 0);
    const tNs = 150 * store.quantumNs;
    fixInstant(store, tNs);
    const before = instantView(store);
    expect(before.kind).toBe("at");
    const levels = before.kind === "at" ? levelsOf(before.book) : null;
    for (let i = 0; i < 100; i++) store.applyFrame(market.nextFrame(1), 0);
    const after = instantView(store);
    expect(fixedInstant()).toBe(tNs);
    expect(after.kind === "at" ? levelsOf(after.book) : null).toEqual(levels);
    // 300 quanta of touch are kept: once the session is 300 quanta past it, the instant is gone.
    for (let i = 0; i < 300; i++) store.applyFrame(market.nextFrame(1), 0);
    const gone = instantView(store);
    expect(gone.kind).toBe("outside");
    if (gone.kind === "outside") expect(gone.span!.fromNs).toBeGreaterThan(tNs);
  });

  it("puts what is fixed on the grid of the quanta and inside what is retained", () => {
    const { store } = runSynthetic(100);
    expect(fixInstant(store, 1_234_567_890)).toBe(1_200_000_000);
    expect(fixInstant(store, 1_260_000_000)).toBe(1_300_000_000);
    expect(fixInstant(store, -5)).toBe(store.quantumNs);
    expect(fixInstant(store, 1e15)).toBe(store.timeNs);
    expect(quantumOf(store, 1_300_000_000)).toBe(12);
  });

  it("moves by a quantum or a second with the keys, and never out of what is retained", () => {
    const { store } = runSynthetic(100);
    // No instant: a step forward does nothing, a step back fixes one just before the latest quantum.
    expect(stepInstant(store, 100e6)).toBeNull();
    expect(stepInstant(store, -100e6)).toBe(store.timeNs - 100e6);
    expect(stepInstant(store, -1e9)).toBe(store.timeNs - 1.1e9);
    expect(stepInstant(store, 100e6)).toBe(store.timeNs - 1e9);
    expect(stepInstant(store, 5e9)).toBe(store.timeNs);
    expect(stepInstant(store, -60e9)).toBe(store.quantumNs);
  });
});

describe("«Ir a»", () => {
  it("reads hh:mm:ss with or without tenths, with a comma or a point", () => {
    expect(parseClock("00:14:27,3")).toBe((14 * 60 + 27.3) * 1e9);
    expect(parseClock("00:14:27.3")).toBe((14 * 60 + 27.3) * 1e9);
    expect(parseClock(" 1:02:03 ")).toBe((3600 + 120 + 3) * 1e9);
    expect(parseClock("02:03")).toBe(123e9);
    expect(parseClock("7")).toBe(7e9);
    expect(parseClock("00:61:00")).toBeNull();
    expect(parseClock("00:01:60")).toBeNull();
    expect(parseClock("ayer")).toBeNull();
    expect(parseClock("")).toBeNull();
  });

  it("fixes a time in memory and refuses one outside it, saying what is", () => {
    const { store } = runSynthetic(100);
    expect(gotoInstant(store, "00:00:05,0")).toEqual({ kind: "fixed", tNs: 5e9 });
    expect(fixedInstant()).toBe(5e9);
    const outside = gotoInstant(store, "00:01:00");
    expect(outside.kind).toBe("outside");
    if (outside.kind === "outside") expect(outside.span).toEqual({ fromNs: store.quantumNs, toNs: store.timeNs });
    expect(fixedInstant()).toBe(5e9);
    expect(gotoInstant(store, "5 h")).toEqual({ kind: "invalid" });
    const empty = new FeedStore(store.feed, store.quantumNs, { depth: false });
    expect(gotoInstant(empty, "00:00:01")).toEqual({ kind: "empty" });
  });
});
