import { encode as pack } from "@msgpack/msgpack";
import { describe, expect, it } from "vitest";
import { encodeMessage, type AckMessage, type EventMessage, type HelloMessage, type ServerMessage } from "./protocol";
import { FeedSession, type SessionOptions } from "./session";
import { SyntheticMarket, type FeedSink, type FeedSource, type SourceBackfill, type SourceCapabilities, type SourceStatus } from "./sources";
import { FeedStore } from "./store";

/** A source the test drives by hand. */
class ManualSource implements FeedSource {
  readonly kind = "synthetic";
  readonly capabilities: SourceCapabilities = { pause: false, step: false, speeds: [1], seek: false, inject: false };
  status: SourceStatus = "idle";
  speed = 1;
  error: string | null = null;
  backfill: SourceBackfill | null = null;
  sink: FeedSink | null = null;
  open(sink: FeedSink): void {
    this.sink = sink;
  }
  close(): void {
    this.sink = null;
  }
  play(): void {}
  pause(): void {}
  setSpeed(): void {}
  step(): void {}
  send(message: ServerMessage): void {
    this.sink!.message(encodeMessage(message));
  }
}

/**
 * A clock that advances a quarter of a millisecond every time it is read, and task queues the test runs by
 * hand: `endTask` plays the end of the current task, `runDeferred` the next task of the event loop.
 */
function harness(sliceMs = 8) {
  let t = 0;
  const deferred: Array<() => void> = [];
  const after: Array<() => void> = [];
  const options: Partial<SessionOptions> = {
    sliceMs,
    now: () => (t += 0.25),
    defer: (run) => void deferred.push(run),
    afterTask: (run) => void after.push(run),
  };
  const endTask = () => {
    for (const run of after.splice(0)) run();
  };
  return {
    options,
    endTask,
    /** Runs the next deferred task; false when there is none. */
    runDeferred(): boolean {
      const run = deferred.shift();
      if (!run) return false;
      run();
      endTask();
      return true;
    },
    get deferredCount() {
      return deferred.length;
    },
  };
}

function reference(seed: number, frames: number, perFrame: number): FeedStore {
  const market = new SyntheticMarket({ seed });
  const hello = market.hello();
  const store = new FeedStore(hello.session.feeds[0], hello.session.quantum_ns, { depth: false });
  for (let i = 0; i < frames; i++) store.applyFrame(market.nextFrame(perFrame), 0);
  return store;
}

function expectSameSeries(a: FeedStore, b: FeedStore): void {
  expect(a.nextQ).toBe(b.nextQ);
  expect(a.trades.count).toBe(b.trades.count);
  expect(a.refs.count).toBe(b.refs.count);
  for (const name of ["t", "bid", "ask", "mid", "spread", "ref"] as const) {
    expect([...a.touch[name].tail(1e6)]).toEqual([...b.touch[name].tail(1e6)]);
  }
  expect([...a.flowTotals]).toEqual([...b.flowTotals]);
}

describe("FeedSession: history applied in slices", () => {
  it("applies a burst of frames a slice at a time, in order, and reports progress", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 61 });
    source.send(market.hello());
    const store = session.store()!;
    const seen: number[] = [];
    store.onQuantum((q) => seen.push(q));
    const order: string[] = [];
    session.onMessage = (message) => order.push(`${message.t}@${store.nextQ}`);
    const fractions: Array<number | null> = [];
    let progressCalls = 0;
    session.onProgress = () => {
      progressCalls++;
      fractions.push(session.backfillFraction);
    };

    // One hour of history would arrive like this: frame after frame in the same task.
    const frames = 60;
    for (let i = 0; i < frames; i++) {
      source.send(market.nextFrame(50));
      if (i === 29) source.send({ t: "ev", ts: store.timeNs, kind: "status", status: "running" } as EventMessage);
    }
    // The first frames were applied on the spot; the rest is waiting, and only one task was asked for.
    expect(store.nextQ).toBeGreaterThan(0);
    expect(store.nextQ).toBeLessThan(frames * 50);
    expect(session.pending).toBeGreaterThan(40);
    expect(h.deferredCount).toBe(1);
    h.endTask();

    let slices = 0;
    let before = store.nextQ;
    while (h.runDeferred()) {
      slices++;
      expect(store.nextQ).toBeGreaterThan(before); // every slice makes progress
      before = store.nextQ;
      expect(h.deferredCount).toBeLessThanOrEqual(1);
    }
    expect(slices).toBeGreaterThan(10);
    expect(progressCalls).toBe(slices);
    expect(session.pending).toBe(0);
    expect(session.backfillFraction).toBeNull();
    // Progress never goes back and ends by saying there is nothing left.
    const numeric = fractions.filter((f): f is number => f !== null);
    for (let i = 1; i < numeric.length; i++) expect(numeric[i]).toBeGreaterThanOrEqual(numeric[i - 1]);
    expect(numeric[numeric.length - 1]).toBeGreaterThan(0.9);
    expect(fractions[fractions.length - 1]).toBeNull();

    // Nothing was lost or reordered.
    expect(seen).toEqual(Array.from({ length: frames * 50 }, (_, q) => q));
    expectSameSeries(store, reference(61, frames, 50));
    expect(order).toEqual(["ev@1500"]);
    expect(session.totals.frames).toBe(frames);
    expect(session.totals.quanta).toBe(frames * 50);
    // No stretch of work went past the slice by more than the last check (eight quanta and their bookkeeping).
    expect(session.totals.longestSliceMs).toBeLessThanOrEqual(8 + 1);
    expect(session.totals.slices).toBe(slices);
  });

  it("splits one very long frame across slices", () => {
    const h = harness(4);
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 62, keyFrameNs: 120e9 });
    source.send(market.hello());
    const store = session.store()!;
    const sampled: number[] = [];
    session.onSample = (sample) => {
      sampled.push(sample.quanta);
      expect(sample.applyMs).toBeGreaterThan(0);
    };
    const frame = market.nextFrame(600);
    expect(frame.n).toBe(600);
    source.send(frame);
    expect(store.frameInProgress).toBe(true);
    expect(session.pending).toBe(1);
    expect(sampled).toEqual([]);
    // A frame that arrives meanwhile waits behind the one in progress.
    source.send(market.nextFrame(1));
    expect(session.pending).toBe(2);
    h.endTask();
    let slices = 0;
    while (h.runDeferred()) slices++;
    expect(slices).toBeGreaterThan(3);
    expect(sampled).toEqual([600, 1]);
    expect(store.frameInProgress).toBe(false);
    expect(store.nextQ).toBe(601);
    const whole = new SyntheticMarket({ seed: 62, keyFrameNs: 120e9 });
    const expected = new FeedStore(whole.hello().session.feeds[0], 100_000_000, { depth: false });
    expected.applyFrame(whole.nextFrame(600), 0);
    expected.applyFrame(whole.nextFrame(1), 0);
    expectSameSeries(store, expected);
  });

  it("applies a message as it arrives while the task has time left, and everything at once without a slice", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 63 });
    source.send(market.hello());
    for (let i = 0; i < 200; i++) {
      source.send(market.nextFrame(1));
      expect(session.pending).toBe(0); // real time: one frame per task
      expect(session.store()!.nextQ).toBe(i + 1);
      h.endTask();
    }
    expect(h.deferredCount).toBe(0);

    const eager = new FeedSession(new ManualSource(), { depth: false }, { ...harness().options, sliceMs: Infinity });
    eager.open();
    const again = new SyntheticMarket({ seed: 63 });
    const manual = eager.source as ManualSource;
    manual.send(again.hello());
    for (let i = 0; i < 40; i++) manual.send(again.nextFrame(50));
    expect(eager.pending).toBe(0);
    expect(eager.store()!.nextQ).toBe(2000);
  });

  it("follows the span announced by the source to report progress", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 64 });
    source.send(market.hello());
    expect(session.backfillFraction).toBeNull();
    source.backfill = { fromQ: 0, toQ: 400 };
    expect(session.backfillFraction).toBe(0);
    for (let i = 0; i < 10; i++) {
      source.send(market.nextFrame(10));
      h.endTask();
    }
    expect(session.backfillFraction).toBe(0.25);
    source.backfill = null;
    expect(session.backfillFraction).toBeNull();
  });

  it("forgets the backlog and empties the stores when the source jumps", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 65 });
    source.send(market.hello());
    const store = session.store()!;
    for (let i = 0; i < 40; i++) source.send(market.nextFrame(50));
    expect(session.pending).toBeGreaterThan(0);
    let jumps = 0;
    session.onDiscontinuity = () => jumps++;
    source.sink!.discontinuity();
    expect(jumps).toBe(1);
    expect(session.pending).toBe(0);
    expect(store.nextQ).toBe(-1);
    expect(store.frameInProgress).toBe(false);
    h.endTask();
    while (h.runDeferred());
    expect(store.nextQ).toBe(-1);
    // The same store starts again at the next key frame, wherever it is.
    const later = new SyntheticMarket({ seed: 65 });
    for (let i = 0; i < 3; i++) later.nextFrame(50);
    source.send(later.nextFrame(50));
    expect(session.store()).toBe(store);
    expect(store.baseQ).toBe(150);
  });

  it("keeps the store of a feed described again, and replaces it when its units change", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 66 });
    const hello = market.hello();
    let changes = 0;
    session.onChange = () => changes++;
    source.send(hello);
    const store = session.store()!;
    source.send(market.nextFrame(10));
    // The server says hello again on a reconnection: same session, same feed, new capabilities.
    const again: HelloMessage = structuredClone(hello);
    again.session.feeds[0].caps.interactive = true;
    source.send(again);
    expect(session.store()).toBe(store);
    expect(store.feed.caps.interactive).toBe(true);
    expect(store.nextQ).toBe(10);
    expect(changes).toBe(2);
    // Another price base is another feed.
    const rebased: HelloMessage = structuredClone(hello);
    rebased.session.feeds[0].price_base += 100;
    source.send(rebased);
    expect(session.store()).not.toBe(store);
    expect(session.store()!.nextQ).toBe(-1);
    // And so is another session.
    const other: HelloMessage = structuredClone(rebased);
    other.session.id = "another";
    const current = session.store();
    source.send(other);
    expect(session.store()).not.toBe(current);
  });

  it("after a swap takes only the key frame of the new world, and empties the store without since_q", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 68 });
    const hello = market.hello();
    source.send(hello);
    const store = session.store()!;
    for (let i = 0; i < 3; i++) source.send(market.nextFrame(10));
    expect(store.nextQ).toBe(30);
    const events: ServerMessage[] = [];
    session.onMessage = (message) => events.push(message);
    // The server rebuilt the world of feed 0: `swap`, a new `hello` and a key frame (§3.1).
    source.send({ t: "ev", ts: 3e9, kind: "swap", feed: 0, reason: "respec" } as EventMessage);
    expect(events.map((event) => (event as EventMessage).kind)).toEqual(["swap"]);
    // A frame of the old world that was already on its way is not taken.
    source.send(market.nextFrame(10));
    expect(store.nextQ).toBe(30);
    // Without `since_q` the history cannot be told apart: it is dropped.
    source.send(structuredClone(hello));
    expect(session.store()).toBe(store);
    expect(store.nextQ).toBe(-1);
    // Ordinary frames are dropped until the key frame.
    let frame = market.nextFrame(10);
    const flush = () => {
      h.endTask();
      while (h.runDeferred());
    };
    while (!frame.book?.key) {
      source.send(frame);
      flush();
      expect(store.nextQ).toBe(-1);
      frame = market.nextFrame(10);
    }
    source.send(frame);
    flush();
    expect(store.baseQ).toBe(frame.q0);
    expect(store.nextQ).toBe(frame.q0 + frame.n);
    // A later `hello` without a swap keeps the history again.
    source.send(structuredClone(hello));
    flush();
    expect(store.nextQ).toBe(frame.q0 + frame.n);
  });

  /** A session whose `hello` carries `since_q`, and frames of one quantum that can be made key frames. */
  function liveWithSince() {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 68 });
    const base = market.hello();
    const helloWith = (since: number[]) => {
      const hello = structuredClone(base);
      const feed0 = hello.session.feeds[0];
      hello.session.feeds = since.map((q, feed) => ({ ...feed0, feed, label: feed === 0 ? "A" : "B", since_q: q }));
      return hello;
    };
    const flush = () => {
      h.endTask();
      while (h.runDeferred());
    };
    /** The next quantum of the market as a frame of `feed`, a key frame when asked. */
    const next = (feed: number, key = false) => {
      const frame = market.nextFrame(1);
      if (key && !frame.book?.key) {
        // The whole book at the end of the quantum, as the key frame after a swap carries it.
        const snapshot = market.snapshot();
        const rows = [...snapshot.bids.map(([p, q]) => [1, p, q]), ...snapshot.asks.map(([p, q]) => [-1, p, q])];
        frame.book = { key: true, k: new Uint16Array(rows.length), s: Int8Array.from(rows, (r) => r[0]), p: Int32Array.from(rows, (r) => r[1]), q: Float64Array.from(rows, (r) => r[2]) };
      }
      return { ...frame, feed };
    };
    return { source, session, helloWith, flush, next, market };
  }

  it("keeps the history of a swapped world whose since_q did not move (a rebuild for a seat or a shock)", () => {
    const { source, session, helloWith, flush, next } = liveWithSince();
    source.send(helloWith([0]));
    for (let i = 0; i < 20; i++) source.send(next(0, i === 0));
    flush();
    const store = session.store(0)!;
    expect([store.baseQ, store.nextQ]).toEqual([0, 20]);
    source.send({ t: "ev", ts: 2e9, kind: "swap", feed: 0, reason: "perp_shock" } as EventMessage);
    source.send(helloWith([0]));
    expect(store.nextQ).toBe(20);
    source.send(next(0, true));
    source.send(next(0));
    flush();
    expect(session.store(0)).toBe(store);
    expect([store.baseQ, store.nextQ]).toEqual([0, 22]);
  });

  it("after a respec with the twin, hands the store of feed 0 to B and starts A afresh", () => {
    const { source, session, helloWith, flush, next } = liveWithSince();
    source.send(helloWith([0]));
    for (let i = 0; i < 20; i++) source.send(next(0, i === 0));
    flush();
    const old = session.store(0)!;
    source.send({ t: "ev", ts: 2e9, kind: "swap", feed: 0, reason: "respec" } as EventMessage);
    source.send(helloWith([20, 20]));
    expect(session.store(1)).toBe(old);
    expect(old.feed.feed).toBe(1);
    const fresh = session.store(0)!;
    expect(fresh).not.toBe(old);
    source.send(next(1, true));
    source.send(next(0, true));
    flush();
    expect([old.baseQ, old.nextQ]).toEqual([0, 21]);
    expect(fresh.nextQ).toBe(22);
  });

  it("hands events and acknowledgements over, and survives a message it cannot decode", () => {
    const h = harness();
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, h.options);
    session.open();
    const market = new SyntheticMarket({ seed: 67 });
    source.send(market.hello());
    const got: ServerMessage[] = [];
    session.onMessage = (message) => got.push(message);
    source.send({ t: "ack", id: 3, ok: false, reason: "paused" } as AckMessage);
    source.sink!.message(pack({ t: "f", feed: 0, q0: 0 }));
    source.sink!.message(pack("nonsense"));
    source.send(market.nextFrame(1));
    expect(got).toEqual([{ t: "ack", id: 3, ok: false, reason: "paused" }]);
    expect(session.totals.errors).toBe(2);
    expect(session.lastError).toMatch(/message|frame/);
    expect(session.store()!.nextQ).toBe(1);
    // A frame of a feed the session does not know is ignored.
    const stray = new SyntheticMarket({ seed: 1 }).nextFrame(1);
    stray.feed = 9;
    source.send(stray);
    expect(session.totals.frames).toBe(1);
    session.close();
    source.sink = session; // a late message after closing is ignored
    session.message(encodeMessage(market.nextFrame(1)));
    expect(session.store()!.nextQ).toBe(1);
  });
});

describe("FeedSession: end-to-end lag", () => {
  it("gives «now − due» of the last frame applied, nothing without stamps, and spots clocks that differ", () => {
    let wall = 1_700_000_000_000;
    const source = new ManualSource();
    const session = new FeedSession(source, { depth: false }, { sliceMs: Infinity, wallNow: () => wall });
    session.open();
    const market = new SyntheticMarket({ seed: 3 });
    source.send(market.hello());
    source.status = "playing";
    // Frames without `due_ms` (a recording, the warm-up, a step): nothing to show.
    source.send(market.nextFrame(1));
    expect(session.endToEndLag()).toEqual({ kind: "none" });
    // Paced frames: the figure grows while nothing new is applied, and starts again with the next frame.
    source.send({ ...market.nextFrame(1), due_ms: wall - 20 });
    expect(session.endToEndLagMs()).toBe(20);
    wall += 130;
    expect(session.endToEndLagMs()).toBe(150);
    source.send({ ...market.nextFrame(1), due_ms: wall - 5 });
    expect(session.endToEndLagMs()).toBe(5);
    // Paused: nothing.
    source.status = "paused";
    expect(session.endToEndLag().kind).toBe("none");
    source.status = "playing";
    // A frame that arrives a second before it was due: the clocks differ, the lag is not measurable…
    source.send({ ...market.nextFrame(1), due_ms: wall + 1000 });
    expect(session.endToEndLag()).toEqual({ kind: "unmeasurable" });
    for (let i = 0; i < 49; i++) source.send({ ...market.nextFrame(1), due_ms: wall - 10 });
    expect(session.endToEndLag()).toEqual({ kind: "unmeasurable" });
    // …until enough frames in a row arrive in time again.
    source.send({ ...market.nextFrame(1), due_ms: wall - 10 });
    expect(session.endToEndLag()).toEqual({ kind: "ms", ms: 10 });
  });
});
