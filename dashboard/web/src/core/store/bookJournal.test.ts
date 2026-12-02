import { describe, expect, it } from "vitest";
import { decodeMessage, encodeMessage, type FrameMessage, type HelloMessage } from "../protocol";
import { bufferSource, RecordingReader } from "../recording";
import { SyntheticMarket } from "../sources/syntheticMarket";
import { Book } from "./book";
import { FeedStore } from "./feedStore";

type Levels = { bids: [number, number][]; asks: [number, number][] };

function levelsOf(book: Book): Levels {
  const side = (s: Book["bids"]) => Array.from({ length: s.length }, (_, i) => [s.prices[i], s.qtys[i]] as [number, number]);
  return { bids: side(book.bids), asks: side(book.asks) };
}

/** Records the live book of `store` at the end of every quantum, as the panels would have seen it then. */
function watchLive(store: FeedStore): Map<number, Levels> {
  const live = new Map<number, Levels>();
  store.onQuantum((q) => live.set(q, levelsOf(store.book)));
  return live;
}

/** Every quantum the journal can rebuild gives back the book the store held live at its end. */
function expectExact(store: FeedStore, live: Map<number, Levels>): number {
  const journal = store.journal!;
  const out = new Book();
  let checked = 0;
  for (let q = journal.firstQ; q <= journal.lastQ; q++) {
    expect(journal.bookAt(q, out), `quantum ${q}`).toBe(true);
    expect(levelsOf(out), `quantum ${q}`).toEqual(live.get(q));
    checked++;
  }
  return checked;
}

describe("BookJournal: the book at any retained quantum is exactly the live one", () => {
  it("synthetic source, one quantum per frame and fast frames, key frames every 5 s", () => {
    for (const perFrame of [1, 7]) {
      const market = new SyntheticMarket({ seed: 21 });
      const hello = market.hello();
      const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
      const live = watchLive(store);
      for (let i = 0; i < 1200 / perFrame; i++) store.applyFrame(decodeMessage(encodeMessage(market.nextFrame(perFrame))) as FrameMessage, 0);
      expect(store.journal!.firstQ).toBe(0);
      expect(store.journal!.lastQ).toBe(store.lastQ);
      expect(expectExact(store, live)).toBe(store.lastQ + 1);
    }
  });

  it("keeps working, exactly, when its limits make it forget the oldest quanta", () => {
    const market = new SyntheticMarket({ seed: 4 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, {
      depth: false,
      journal: { maxRows: 1 << 14, snapshotEvery: 20, quanta: 500 },
    });
    const live = watchLive(store);
    for (let i = 0; i < 3000; i++) store.applyFrame(market.nextFrame(1), 0);
    const journal = store.journal!;
    // Forgotten: the start of the session; retained: at most the quanta indexed, all of them exact.
    expect(journal.firstQ).toBeGreaterThan(0);
    expect(journal.lastQ - journal.firstQ + 1).toBeLessThanOrEqual(500);
    expect(journal.bookAt(journal.firstQ - 1, new Book())).toBe(false);
    expect(journal.bookAt(journal.lastQ + 1, new Book())).toBe(false);
    expect(expectExact(store, live)).toBeGreaterThan(50);
    expect(journal.byteLength).toBeLessThan(2 * 1024 * 1024);
  });

  it("starts again with the store after a jump", () => {
    const market = new SyntheticMarket({ seed: 8 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    for (let i = 0; i < 120; i++) store.applyFrame(market.nextFrame(1), 0);
    const epoch = store.journal!.epoch;
    store.restart();
    expect(store.journal!.epoch).toBe(epoch + 1);
    expect(store.journal!.firstQ).toBe(-1);
    // The next frames until the key frame are dropped; from it on, the journal follows again.
    const live = watchLive(store);
    for (let i = 0; i < 160; i++) store.applyFrame(market.nextFrame(1), 0);
    expect(store.journal!.firstQ).toBe(store.baseQ);
    expect(expectExact(store, live)).toBe(store.lastQ - store.baseQ + 1);
  });

  it("a recording the server wrote (`protocol/fixtures/`), frame by frame", async () => {
    const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as {
      existsSync(path: string): boolean;
      readFileSync(path: string): Uint8Array;
    };
    const path = new URL("../../../../protocol/fixtures/synthetic-25s-seed1-per-quantum.mlrec", import.meta.url).pathname;
    if (!fs.existsSync(path)) return;
    const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(path))));
    const hello: HelloMessage = reader.hello;
    const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
    const live = watchLive(store);
    let frames = 0;
    for (let i = 0; i < reader.chunks.length; i++) {
      for (const bytes of await reader.chunk(i)) {
        const message = decodeMessage(bytes);
        if (message.t === "f" && (message.inst ?? 0) === 0 && message.feed === store.feed.feed && store.applyFrame(message, 0)) frames++;
      }
    }
    expect(frames).toBeGreaterThan(100);
    expect(expectExact(store, live)).toBe(store.lastQ - store.baseQ + 1);
  });
});
