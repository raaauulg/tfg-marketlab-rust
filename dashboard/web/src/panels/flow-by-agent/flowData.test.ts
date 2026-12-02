import { describe, expect, it } from "vitest";
import { FAMILIES } from "../../core/agents";
import { GROUP_OWN_DESK, GROUP_SEEDED } from "../../core/protocol";
import { bucketByFamily, familyMatrix, familyShares, MATRIX_COLUMNS, messageRates, SEEDED_COLUMN, type BucketRequest } from "./flowData";
import { QUANTUM_NS, testFeed, testFrame, testStore } from "./testing";

const BG = FAMILIES.indexOf("background");
const MAKERS = FAMILIES.indexOf("makers");
const NOISE = FAMILIES.indexOf("noise");
const PERP = FAMILIES.indexOf("perp");
const OWN = FAMILIES.indexOf("own");

/**
 * Two frames of five seconds each. Groups: zi (0, background), mm (1, makers), noise (2), fund (3, perp).
 * Trades of the first: zi buys 100 lots from mm, noise sells 50 to the seeded liquidity, fund buys 30 from zi,
 * the desk buys 20 from mm; of the second: zi buys 200 from mm. Order messages: zi 10 submits and mm 40
 * amends in the first frame, mm 5 cancels in the second.
 */
function session() {
  const store = testStore(testFeed([["zi", 2], ["mm", 1], ["noise", 1], ["fund", 1]]));
  store.applyFrame(
    testFrame(0, 50, {
      trades: [
        { k: 0, p: 2, q: 100, a: 1, tg: 0, mg: 1 },
        { k: 10, p: 0, q: 50, a: -1, tg: 2, mg: GROUP_SEEDED },
        { k: 20, p: 2, q: 20, a: 1, tg: GROUP_OWN_DESK, mg: 1 },
        { k: 49, p: 2, q: 30, a: 1, tg: 3, mg: 0 },
      ],
      flow: [
        [0, 0, 0, 10],
        [1, 1, 2, 40],
      ],
    }),
    0,
  );
  store.applyFrame(testFrame(50, 50, { trades: [{ k: 5, p: 2, q: 200, a: 1, tg: 0, mg: 1 }], flow: [[0, 1, 1, 5]] }), 0);
  return store;
}

function request(store: ReturnType<typeof session>, extra: Partial<BucketRequest>): BucketRequest {
  return { baseQ: store.baseQ, quanta: store.quanta, quantumNs: QUANTUM_NS, bucketQuanta: 50, buckets: 2, measure: "volume", kind: -1, ...extra };
}

describe("flow by family", () => {
  it("sums aggressor volume by family in buckets aligned on the session", () => {
    const store = session();
    const buckets = bucketByFamily(store.agents!, request(store, {}));
    expect(Array.from(buckets.startQ)).toEqual([0, 50]);
    expect(Array.from(buckets.covered)).toEqual([50, 50]);
    expect(buckets.values[BG][0]).toBe(100);
    expect(buckets.values[MAKERS][0]).toBe(0);
    expect(buckets.values[NOISE][0]).toBe(50);
    expect(buckets.values[PERP][0]).toBe(30);
    expect(buckets.values[OWN][0]).toBe(20);
    expect(buckets.values[BG][1]).toBe(200);
    expect(Array.from(buckets.totals)).toEqual([200, 200]);
    // Shares over the window: 300, 0, 50, 30 and 20 lots of 400.
    expect(Array.from(familyShares(buckets, "volume"))).toEqual([0.75, 0, 0.125, 0.075, 0.05]);
  });

  it("leaves the buckets before the history empty and rates a partial bucket over what it holds", () => {
    const store = session();
    store.applyFrame(testFrame(100, 10, { flow: [[0, 0, 0, 3]] }), 0);
    const buckets = bucketByFamily(store.agents!, request(store, { buckets: 4, measure: "messages" }));
    expect(Array.from(buckets.startQ)).toEqual([-50, 0, 50, 100]);
    expect(Array.from(buckets.covered)).toEqual([0, 50, 50, 10]);
    // 10 submits and 40 amends over 5 s; 5 cancels over 5 s; 3 submits over the 1 s held of the last bucket.
    expect(buckets.values[BG][1]).toBeCloseTo(2, 12);
    expect(buckets.values[MAKERS][1]).toBeCloseTo(8, 12);
    expect(buckets.values[MAKERS][2]).toBeCloseTo(1, 12);
    expect(buckets.values[BG][3]).toBeCloseTo(3, 12);
    expect(buckets.values[BG][0]).toBe(0);
    // Only cancels: the makers' 5 in the third bucket.
    const cancels = bucketByFamily(store.agents!, request(store, { buckets: 4, measure: "messages", kind: 1 }));
    expect(Array.from(cancels.totals)).toEqual([0, 0, 1, 0]);
    // Weighted by the quanta held: 10 + 40 + 5 + 3 messages, of which 13 by the background family.
    const shares = familyShares(buckets, "messages");
    expect(shares[BG]).toBeCloseTo(13 / 58, 12);
    expect(shares[MAKERS]).toBeCloseTo(45 / 58, 12);
  });

  it("folds the taker × maker matrix into families, with the initial liquidity apart", () => {
    const store = session();
    const matrix = familyMatrix(store.agents!, store.trades, 0, 10e9);
    const cell = (taker: number, maker: number) => matrix.lots[taker * MATRIX_COLUMNS + maker];
    expect(matrix.total).toBe(400);
    expect(cell(BG, MAKERS)).toBe(300);
    expect(cell(NOISE, SEEDED_COLUMN)).toBe(50);
    expect(cell(PERP, BG)).toBe(30);
    expect(cell(OWN, MAKERS)).toBe(20);
    expect(matrix.lots.reduce((a, b) => a + b, 0)).toBe(400);
    // Only the second frame.
    const later = familyMatrix(store.agents!, store.trades, 5e9, 10e9);
    expect(later.total).toBe(200);
    expect(later.lots[BG * MATRIX_COLUMNS + MAKERS]).toBe(200);
  });

  it("gives message rates by family and kind over the quanta held", () => {
    const store = session();
    const rates = messageRates(store.agents!, 0, 100, QUANTUM_NS);
    const rate = (family: number, kind: number) => rates[family * 4 + kind];
    expect(rate(BG, 0)).toBeCloseTo(1, 12);
    expect(rate(MAKERS, 2)).toBeCloseTo(4, 12);
    expect(rate(MAKERS, 1)).toBeCloseTo(0.5, 12);
    expect(rate(NOISE, 0)).toBe(0);
    // A span reaching past the latest quantum is cut to what is held.
    expect(messageRates(store.agents!, 50, 500, QUANTUM_NS)[MAKERS * 4 + 1]).toBeCloseTo(1, 12);
  });
});
