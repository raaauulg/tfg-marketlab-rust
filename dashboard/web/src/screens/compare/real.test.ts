// The measures of the real column against the series of the tape itself: on the sample of a converted real span
// (`protocol/fixtures/real/real-600s-3s.mlrec`), the book the page rebuilds from the level rows has, at every
// quantum, the touch of the tape (`l1`), so the spread and the depth the comparison takes from the book are those
// of the series the server checked against the tape.

import { describe, expect, it } from "vitest";
import { decodeMessage, EMPTY_PRICE, type FrameMessage } from "../../core/protocol";
import { bufferSource } from "../../core/recording/bytes";
import { RecordingReader } from "../../core/recording/reader";
import { FeedStore } from "../../core/store";
import { FeedTracker } from "./tracker";
import { realFeedInfo } from "./spans";

interface FileSystem {
  readFileSync(path: string): Uint8Array;
}
const fs = (await import(/* @vite-ignore */ ["node", "fs"].join(":"))) as FileSystem;
const FIXTURE = new URL("../../../../protocol/fixtures/real/real-600s-3s.mlrec", import.meta.url).pathname;

async function frames(): Promise<{ reader: RecordingReader; frames: FrameMessage[] }> {
  const reader = await RecordingReader.open(bufferSource(new Uint8Array(fs.readFileSync(FIXTURE))));
  const out: FrameMessage[] = [];
  for (let index = 0; index < reader.chunks.length; index++) {
    for (const bytes of await reader.chunk(index)) {
      const message = decodeMessage(bytes);
      if (message.t === "f") out.push(message as FrameMessage);
    }
  }
  return { reader, frames: out };
}

describe("the real column on a converted span of the tape", () => {
  it("rebuilds a book whose touch is the l1 of the tape at every quantum", async () => {
    const { reader, frames: list } = await frames();
    const feed = reader.hello.session.feeds[0];
    expect(feed.source).toBe("real");
    expect(realFeedInfo(feed).depth).toMatchObject({ mode: "band", bandBp: 25, bandTicks: 21222 });
    expect(realFeedInfo(feed).depth.recentreTicks).toBeGreaterThan(0);
    const store = new FeedStore(feed, reader.quantumNs, { depth: false, agents: false });
    const touches: Array<[number, number, number, number]> = [];
    store.onQuantum(() => {
      const bids = store.book.bids;
      const asks = store.book.asks;
      const bi = bids.bestIndex;
      const ai = asks.bestIndex;
      touches.push([bi < 0 ? EMPTY_PRICE : bids.prices[bi], bi < 0 ? 0 : bids.qtys[bi], ai < 0 ? EMPTY_PRICE : asks.prices[ai], ai < 0 ? 0 : asks.qtys[ai]]);
    });
    const l1: Array<[number, number, number, number]> = [];
    for (const frame of list) {
      store.applyFrame(frame, 0);
      for (let k = 0; k < frame.n; k++) l1.push([frame.l1!.bb[k], frame.l1!.bq[k], frame.l1!.ba[k], frame.l1!.aq[k]]);
    }
    expect(touches.length).toBe(30);
    expect(touches).toEqual(l1);
  });

  it("takes the spread and the depth of the measures from that book", async () => {
    const { reader, frames: list } = await frames();
    const feed = reader.hello.session.feeds[0];
    const store = new FeedStore(feed, reader.quantumNs, { depth: false, agents: false });
    const tracker = new FeedTracker(store, [], 3);
    let oneTick = 0;
    let twoSided = 0;
    let touchSum = 0;
    for (const frame of list) {
      store.applyFrame(frame, 0);
      for (let k = 0; k < frame.n; k++) {
        const bid = frame.l1!.bb[k];
        const ask = frame.l1!.ba[k];
        if (bid === EMPTY_PRICE || ask === EMPTY_PRICE) continue;
        twoSided++;
        if (ask - bid === 1) oneTick++;
        touchSum += frame.l1!.bq[k] + frame.l1!.aq[k];
      }
    }
    const result = tracker.measures.result();
    expect(result.spread1.samples).toBe(twoSided);
    expect(result.spread1.value).toBe(oneTick / twoSided);
    // Within 1 bp of the mid there is at least the touch, on both sides (mean of the two sides).
    expect(result.depth1.value).toBeGreaterThanOrEqual((touchSum / twoSided / 2) * feed.lot_size - 1e-12);
    expect(result.depth10.value).toBeGreaterThanOrEqual(result.depth5.value);
    expect(result.depth5.value).toBeGreaterThanOrEqual(result.depth1.value);
    tracker.dispose();
  });
});
