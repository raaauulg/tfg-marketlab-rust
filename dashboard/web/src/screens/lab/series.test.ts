import { describe, expect, it } from "vitest";
import { FeedStore } from "../../core/store";
import { World } from "./double";
import { alignWorlds, FeedSeries } from "./series";

const QUANTUM_NS = 100_000_000;

function storeOf(world: World, feed: number): FeedStore {
  const description = { ...world.market.hello().session.feeds[0], feed };
  return new FeedStore(description, QUANTUM_NS, { depth: false, agents: false });
}

function run(world: World, store: FeedStore, quanta: number): void {
  for (let i = 0; i < quanta; i++) store.applyFrame(world.frame(1), 0);
}

const mids = (series: FeedSeries, from: number, to: number) => Array.from({ length: to - from }, (_, i) => (series.slot(from + i) >= 0 ? series.mid[series.slot(from + i)] : Number.NaN));

describe("the series of A and B across a swap", () => {
  it("keeps the history when the new world's key frame follows it (a rebuild for a seat or a shock)", () => {
    const world = new World(7, 0, 0);
    const store = storeOf(world, 0);
    const series = new FeedSeries(store);
    run(world, store, 30);
    const before = mids(series, 0, 30);
    // The server swaps the world: the store starts again and the new world comes with a key frame at the next quantum.
    store.restart();
    const rebuilt = new World(7, 0, 1);
    rebuilt.fastForward(30);
    rebuilt.forceKey = true;
    run(rebuilt, store, 5);
    expect([series.firstQ, series.endQ]).toEqual([0, 35]);
    expect(mids(series, 0, 30)).toEqual(before);
    // A jump after a restart (a seek) starts the series again.
    store.restart();
    const later = new World(7, 0, 0);
    later.fastForward(100);
    later.forceKey = true;
    run(later, store, 2);
    expect([series.firstQ, series.endQ]).toEqual([100, 102]);
  });

  it("after a respec with the twin, hides A before its since_q and gives B what feed 0 showed until then", () => {
    const old = new World(7, 0, 0);
    const storeA = storeOf(old, 0);
    const a = new FeedSeries(storeA);
    run(old, storeA, 30);
    const shown = mids(a, 0, 30);
    expect(shown.every(Number.isFinite)).toBe(true);
    // Respec with twin at quantum 30: feed 0 is the new world, feed 1 (B) the world replaced; since_q = [30, 30].
    storeA.restart();
    const next = new World(7, 0.3, 0);
    next.fastForward(30);
    next.forceKey = true;
    old.feed = 1;
    old.forceKey = true;
    const storeB = storeOf(old, 1);
    const b = new FeedSeries(storeB);
    alignWorlds(a, b, 30, 30);
    alignWorlds(a, b, 30, 30);
    for (let i = 0; i < 10; i++) {
      storeA.applyFrame(next.frame(1), 0);
      storeB.applyFrame(old.frame(1), 0);
    }
    expect([a.firstQ, a.endQ]).toEqual([30, 40]);
    expect([b.firstQ, b.endQ]).toEqual([0, 40]);
    expect(mids(b, 0, 30)).toEqual(shown);
    expect(mids(a, 0, 30).every(Number.isNaN)).toBe(true);
    expect(mids(b, 30, 40).every(Number.isFinite)).toBe(true);
  });

  it("after a fork, gives B the history of A before the fork", () => {
    const world = new World(7, 0, 0);
    const storeA = storeOf(world, 0);
    const a = new FeedSeries(storeA);
    run(world, storeA, 20);
    const twin = new World(7, 0, 0);
    twin.feed = 1;
    twin.fastForward(20);
    twin.forceKey = true;
    const storeB = storeOf(twin, 1);
    const b = new FeedSeries(storeB);
    alignWorlds(a, b, 0, 20);
    run(twin, storeB, 5);
    run(world, storeA, 5);
    expect([a.firstQ, b.firstQ, b.endQ]).toEqual([0, 0, 25]);
    expect(mids(b, 0, 20)).toEqual(mids(a, 0, 20));
  });
});
