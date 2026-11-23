import { describe, expect, it } from "vitest";
import { EMPTY_PRICE, type FrameMessage } from "../core/protocol";
import { SyntheticMarket } from "../core/sources/syntheticMarket";
import { FeedStore } from "../core/store";
import { StoreStudyAdapter, studySourceOf } from "./adapter";
import { StudyEngine } from "./engine";
import { STUDIES } from "./registry";
import { firstDifference } from "./testing/harness";
import type { StudyDefinition, StudyInput } from "./types";

/** A study that copies what it is given, to compare with the frames. */
function recorder(seen: Array<Omit<StudyInput, "trades" | "book"> & { trades: number; levels: number }>): StudyDefinition {
  return {
    id: "recorder",
    order: 0,
    title: "study.title",
    short: "study.title",
    params: [],
    presets: [{ id: "default", label: "study.title", params: {} }],
    outputs: [{ id: "x", label: "study.title", unit: "ratio", decimals: 0 }],
    views: [],
    primary: ["x"],
    alerts: [],
    create() {
      return {
        update(input, values, progress) {
          const { trades: _trades, book, ...rest } = input;
          seen.push({ ...rest, trades: input.tradeTo - input.tradeFrom, levels: book.bids.length + book.asks.length });
          values[0] = 0;
          progress[0] = 1;
        },
      };
    },
  };
}

function setUp(definitions: ReadonlyMap<string, StudyDefinition>, seed = 5) {
  const market = new SyntheticMarket({ seed });
  const hello = market.hello();
  const feed = hello.session.feeds[0];
  const store = new FeedStore(feed, hello.session.quantum_ns, { depth: false, agents: false });
  const engine = new StudyEngine(studySourceOf(feed, hello.session.quantum_ns), definitions);
  const adapter = new StoreStudyAdapter(store, engine);
  return { market, store, engine, adapter, feed };
}

describe("study adapter", () => {
  it("takes the basis of the reference from the feed description when it comes, and null otherwise", () => {
    const feed = new SyntheticMarket({ seed: 1 }).hello().session.feeds[0];
    expect(studySourceOf({ ...feed, ref_base_ticks: -4061 }, 100_000_000).refBasisTicks).toBe(-4061);
    const { ref_base_ticks: _omitted, ...without } = feed;
    expect(studySourceOf(without, 100_000_000).refBasisTicks).toBeNull();
    expect(studySourceOf({ ...feed, ref_base_ticks: Number.NaN }, 100_000_000).refBasisTicks).toBeNull();
  });

  it("describes the feed and hands each quantum to the studies as the frames say", () => {
    const seen: Parameters<typeof recorder>[0] = [];
    const def = recorder(seen);
    const { market, store, engine, feed } = setUp(new Map([[def.id, def]]));
    expect(engine.source).toMatchObject({ feed: 0, kind: "sim", orderCounts: true, reference: true, refBasisTicks: feed.ref_base_ticks ?? null });
    expect(engine.source.priceBase).toBe(feed.price_base);
    engine.acquire("recorder");
    const frames: FrameMessage[] = [];
    for (let i = 0; i < 600; i++) {
      const frame = market.nextFrame(1);
      frames.push(frame);
      store.applyFrame(frame, 0);
    }
    expect(seen.length).toBe(600);
    let ref = Number.NaN;
    frames.forEach((frame, i) => {
      const got = seen[i];
      expect(got.q).toBe(frame.q0);
      expect(got.endNs).toBe((frame.q0 + 1) * 100_000_000);
      const bb = frame.l1!.bb[0];
      const ba = frame.l1!.ba[0];
      expect(got.bid).toBe(bb === EMPTY_PRICE ? Number.NaN : bb);
      expect(got.ask).toBe(ba === EMPTY_PRICE ? Number.NaN : ba);
      expect(got.bidQty).toBe(frame.l1!.bq[0]);
      expect(got.trades).toBe(frame.tr?.ts.length ?? 0);
      if (frame.ref && frame.ref.p.length > 0) ref = frame.ref.p[frame.ref.p.length - 1];
      expect(Object.is(got.ref, ref) || got.ref === ref).toBe(true);
      let orders = 0;
      const flow = frame.flow;
      if (flow) for (let r = 0; r < flow.k.length; r++) if (flow.kind[r] < 3) orders += flow.c[r];
      expect(got.orderMessages).toBe(orders);
      expect(got.bookValid).toBe(true);
      expect(got.levels).toBeGreaterThan(10);
    });
    expect(seen.some((s) => s.levelRows > 0)).toBe(true);
  });

  it("gives the same study values whatever the framing of the quanta", () => {
    const one = setUp(STUDIES, 9);
    const ten = setUp(STUDIES, 9);
    for (const side of [one, ten]) for (const id of STUDIES.keys()) side.engine.acquire(id);
    for (let i = 0; i < 300; i++) one.store.applyFrame(one.market.nextFrame(1), 0);
    for (let i = 0; i < 30; i++) ten.store.applyFrame(ten.market.nextFrame(10), 0);
    expect(one.engine.quanta).toBe(300);
    expect(ten.engine.quanta).toBe(300);
    one.engine.runs.forEach((run, r) => {
      const other = ten.engine.runs[r];
      expect(other.key).toBe(run.key);
      run.series.forEach((ring, o) => {
        expect(firstDifference(ring.range(0, 300), other.series[o].range(0, 300)), `${run.key} ${run.def.outputs[o].id}`).toBe(-1);
      });
    });
  });

  it("restarts the studies when the store starts again, and stops on dispose", () => {
    const { market, store, engine, adapter } = setUp(STUDIES);
    const run = engine.acquire("ti");
    for (let i = 0; i < 50; i++) store.applyFrame(market.nextFrame(1), 0);
    expect(run.quanta).toBe(50);
    store.restart();
    expect(engine.restarts).toBeGreaterThanOrEqual(1);
    expect(run.quanta).toBe(0);
    adapter.dispose();
    // Without the adapter nothing reaches the engine any more.
    const before = engine.quanta;
    for (let i = 0; i < 5; i++) store.applyFrame(market.nextFrame(1), 0);
    expect(engine.quanta).toBe(before);
  });

  it("asks whether the book is usable", () => {
    const seen: Parameters<typeof recorder>[0] = [];
    const def = recorder(seen);
    const market = new SyntheticMarket({ seed: 3 });
    const hello = market.hello();
    const store = new FeedStore(hello.session.feeds[0], 100_000_000, { depth: false, agents: false });
    const engine = new StudyEngine(studySourceOf(hello.session.feeds[0], 100_000_000), new Map([[def.id, def]]));
    new StoreStudyAdapter(store, engine, { isBookValid: (endNs) => endNs > 1e9 });
    engine.acquire("recorder");
    for (let i = 0; i < 20; i++) store.applyFrame(market.nextFrame(1), 0);
    expect(seen.map((s) => s.bookValid)).toEqual([...Array(10).fill(false), ...Array(10).fill(true)]);
  });
});
