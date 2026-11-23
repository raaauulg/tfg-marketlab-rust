// Book imbalance: (bid − ask) / (bid + ask) of resting quantity, in three versions.
//
//   imb1  the touch only: best-bid and best-ask quantity (`imb1` of the reference pipeline, line 156).
//   imb5  the first `levels` occupied levels of each side (`imb5` of the reference, lines 157-158).
//   imbw  the book within `rangeBp` of the mid, each level weighted by exp(−d / decayBp), d being its
//         distance from the mid in basis points: levels near the touch count most.
//
// Each version is 0 when both sums are 0. There is no value while a side of the book is empty or while the
// book is flagged unusable (a gap of a real tape). The reference keeps the previous value in the first case;
// its strategies ignore it there through `two_sided`.

import { topQuantity, twoSided } from "../book";
import type { StudyDefinition } from "../types";

/** Published threshold of strategy T5, which also requires a one-tick spread. */
export const IMB1_T5_THRESHOLD = 0.8;

const definition: StudyDefinition = {
  id: "book-imbalance",
  order: 20,
  title: "study.bookImbalance.title",
  short: "study.bookImbalance.short",
  params: [
    { id: "levels", label: "study.param.levels", default: 5, min: 2, max: 50, step: 1 },
    { id: "rangeBp", label: "study.param.rangeBp", default: 5, min: 0.5, max: 50, step: 0.5 },
    { id: "decayBp", label: "study.param.decayBp", default: 1, min: 0.1, max: 20, step: 0.1 },
  ],
  presets: [{ id: "default", label: "study.preset.default", params: { levels: 5, rangeBp: 5, decayBp: 1 } }],
  outputs: [
    { id: "imb1", label: "study.bookImbalance.out.imb1", unit: "ratio", decimals: 2, range: [-1, 1] },
    { id: "imb5", label: "study.bookImbalance.out.imb5", unit: "ratio", decimals: 2, range: [-1, 1] },
    { id: "imbw", label: "study.bookImbalance.out.imbw", unit: "ratio", decimals: 2, range: [-1, 1] },
  ],
  // At the quantum resolution the three versions overlap into a band: each one has its own view as well.
  views: [
    { id: "imb1", label: "study.bookImbalance.out.imb1", outputs: ["imb1"] },
    { id: "imb5", label: "study.bookImbalance.out.imb5", outputs: ["imb5"] },
    { id: "imbw", label: "study.bookImbalance.out.imbw", outputs: ["imbw"] },
    { id: "all", label: "study.bookImbalance.view.all", outputs: ["imb1", "imb5", "imbw"] },
  ],
  primary: ["imb1"],
  alerts: [
    {
      id: "imb1",
      name: "alert.rule.imb1",
      mode: "all",
      conditions: [{ output: "imb1", abs: true, op: "gt", threshold: { kind: "absolute", value: IMB1_T5_THRESHOLD } }],
      // Without persistence this condition is met thousands of times per six-hour window.
      sustainS: 1,
      cooldownS: 30,
      severity: "warning",
      enabled: true,
      published: true,
    },
  ],
  create(params, source) {
    const levels = Math.round(params.levels);
    const { rangeBp, decayBp } = params;
    const { priceBase } = source;
    let seen = false;
    return {
      update(input, values, progress) {
        const { bid, ask, bidQty, askQty, book } = input;
        if (!input.bookValid || !twoSided(bid, ask)) {
          values[0] = values[1] = values[2] = Number.NaN;
        } else {
          seen = true;
          const touch = bidQty + askQty;
          values[0] = touch > 0 ? (bidQty - askQty) / touch : 0;

          const top = topQuantity(book.bids, true, levels);
          const topAsk = topQuantity(book.asks, false, levels);
          values[1] = top + topAsk > 0 ? (top - topAsk) / (top + topAsk) : 0;

          const mid = (bid + ask) / 2;
          const midAbs = priceBase + mid;
          let weightedBid = 0;
          let weightedAsk = 0;
          const bids = book.bids;
          for (let i = bids.length - 1; i >= 0; i--) {
            const d = ((mid - bids.prices[i]) / midAbs) * 1e4;
            if (d > rangeBp) break;
            weightedBid += Math.exp(-d / decayBp) * bids.qtys[i];
          }
          const asks = book.asks;
          for (let i = 0; i < asks.length; i++) {
            const d = ((asks.prices[i] - mid) / midAbs) * 1e4;
            if (d > rangeBp) break;
            weightedAsk += Math.exp(-d / decayBp) * asks.qtys[i];
          }
          const weighted = weightedBid + weightedAsk;
          values[2] = weighted > 0 ? (weightedBid - weightedAsk) / weighted : 0;
        }
        progress[0] = progress[1] = progress[2] = seen ? 1 : 0;
      },
    };
  },
};

export default definition;
