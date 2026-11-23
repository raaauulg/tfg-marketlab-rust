// Order-to-trade ratio over a sliding window (60 s by default).
//
//   exact  order messages (submissions, cancellations and amendments) divided by the number of trades. Only a
//          source that counts order messages has it; a real tape does not.
//   proxy  level updates within a band of the mid divided by the number of trades. A level update is a price
//          level whose resting quantity at the end of a quantum differs from the end of the previous one (net:
//          several changes of one level inside a quantum count once, and changes that cancel out are not seen),
//          and it counts when its price is within `bandBp` basis points of the mid at the end of the quantum
//          (5 bp by default: the widest depth band of the validation, and the range of `imbw`). Far levels,
//          which a deep real book has and the model's nearly empty book does not, are left out, so the proxy
//          compares like with like on real and simulated feeds. It is labelled as a proxy.
//
// The study keeps the levels near the mid at the end of each quantum (within three times the band) to compare
// the next quantum against them; a level counts only when the previous mid also had it in that reach, so a
// jump of the mid of more than twice the band within one quantum leaves out the levels it uncovers. The first
// quantum, and the first after an unusable one, have no previous book and count no update.
//
// A trade is one row of the trade stream (one fill; a sweep is several). Both ratios have no value while no
// trade falls in the window. Quanta in which the book is flagged unusable are left out of all three counts.
// The counts are whole numbers, so the running sums are exact.

import type { BookSideView, StudyDefinition } from "../types";

/** Reach of the kept levels, in bands: a level is compared only where the previous quantum also held it. */
const REACH = 3;

/**
 * Levels of one side within `reachBp` of the mid into `into` (price → quantity), nearest first; `isBid` walks the
 * side from its best (last) level down.
 */
function levelsNear(side: BookSideView, isBid: boolean, mid: number, midAbs: number, reachBp: number, into: Map<number, number>): void {
  into.clear();
  const { length, prices, qtys } = side;
  const step = isBid ? -1 : 1;
  for (let i = isBid ? length - 1 : 0; i >= 0 && i < length; i += step) {
    const distance = (Math.abs(prices[i] - mid) / midAbs) * 1e4;
    if (distance > reachBp) break;
    into.set(prices[i], qtys[i]);
  }
}

/** Levels of one side that changed between two quanta and lie within the band now and within reach before. */
function changedNear(now: Map<number, number>, before: Map<number, number>, mid: number, midAbs: number, bandBp: number, previousMid: number, previousMidAbs: number, reachBp: number): number {
  const within = (price: number) => (Math.abs(price - mid) / midAbs) * 1e4 <= bandBp && (Math.abs(price - previousMid) / previousMidAbs) * 1e4 <= reachBp;
  let changed = 0;
  for (const [price, qty] of now) if (within(price) && before.get(price) !== qty) changed++;
  for (const price of before.keys()) if (!now.has(price) && within(price)) changed++;
  return changed;
}

const definition: StudyDefinition = {
  id: "order-trade-ratio",
  order: 40,
  title: "study.orderTradeRatio.title",
  short: "study.orderTradeRatio.short",
  params: [
    { id: "windowS", label: "study.param.windowS", default: 60, min: 5, max: 900, step: 5 },
    { id: "bandBp", label: "study.param.bandBp", default: 5, min: 0.5, max: 50, step: 0.5 },
  ],
  presets: [
    { id: "w60", label: "study.orderTradeRatio.preset.w60", tag: "study.orderTradeRatio.preset.w60", params: { windowS: 60, bandBp: 5 } },
    { id: "w300", label: "study.orderTradeRatio.preset.w300", tag: "study.orderTradeRatio.preset.w300", params: { windowS: 300, bandBp: 5 } },
  ],
  outputs: [
    { id: "exact", label: "study.orderTradeRatio.out.exact", unit: "perTrade", decimals: 1, needs: ["orderCounts"] },
    { id: "proxy", label: "study.orderTradeRatio.out.proxy", unit: "perTrade", decimals: 1, proxy: true },
  ],
  views: [{ id: "both", label: "study.orderTradeRatio.view.both", outputs: ["exact", "proxy"] }],
  primary: ["exact", "proxy"],
  alerts: [
    {
      id: "otr-proxy",
      name: "alert.rule.otrProxy",
      mode: "all",
      conditions: [{ output: "proxy", abs: false, op: "gt", threshold: { kind: "percentile", p: 95 } }],
      sustainS: 5,
      cooldownS: 120,
      severity: "warning",
      enabled: true,
      published: false,
    },
  ],
  create(params, source) {
    const window = Math.max(1, Math.round((params.windowS * 1e9) / source.quantumNs));
    const trades = new Float64Array(window);
    const messages = new Float64Array(window);
    const rows = new Float64Array(window);
    let n = 0;
    let tradeSum = 0;
    let messageSum = 0;
    let rowSum = 0;
    const bandBp = params.bandBp;
    const reachBp = REACH * bandBp;
    const { priceBase } = source;
    // Levels near the mid at the end of the previous usable quantum, and at the end of this one.
    let bidsBefore = new Map<number, number>();
    let asksBefore = new Map<number, number>();
    let bidsNow = new Map<number, number>();
    let asksNow = new Map<number, number>();
    let previousMid = Number.NaN;
    return {
      update(input, values, progress) {
        const slot = n % window;
        if (n >= window) {
          tradeSum -= trades[slot];
          messageSum -= messages[slot];
          rowSum -= rows[slot];
        }
        const valid = input.bookValid;
        const t = valid ? input.tradeTo - input.tradeFrom : 0;
        const m = valid && input.orderMessages === input.orderMessages ? input.orderMessages : 0;
        const mid = input.mid;
        let r = 0;
        if (valid && mid === mid) {
          const midAbs = priceBase + mid;
          levelsNear(input.book.bids, true, mid, midAbs, reachBp, bidsNow);
          levelsNear(input.book.asks, false, mid, midAbs, reachBp, asksNow);
          if (previousMid === previousMid) {
            const previousAbs = priceBase + previousMid;
            r = changedNear(bidsNow, bidsBefore, mid, midAbs, bandBp, previousMid, previousAbs, reachBp) + changedNear(asksNow, asksBefore, mid, midAbs, bandBp, previousMid, previousAbs, reachBp);
          }
          [bidsBefore, bidsNow] = [bidsNow, bidsBefore];
          [asksBefore, asksNow] = [asksNow, asksBefore];
          previousMid = mid;
        } else {
          previousMid = Number.NaN;
        }
        trades[slot] = t;
        messages[slot] = m;
        rows[slot] = r;
        tradeSum += t;
        messageSum += m;
        rowSum += r;
        n++;
        values[0] = tradeSum > 0 ? messageSum / tradeSum : Number.NaN;
        values[1] = tradeSum > 0 ? rowSum / tradeSum : Number.NaN;
        progress[0] = progress[1] = Math.min(1, n / window);
      },
    };
  },
};

export default definition;
