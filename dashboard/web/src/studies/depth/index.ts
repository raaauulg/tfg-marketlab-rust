// Depth within 1, 5 and 10 bp of the mid, as notional in quote units.
//
// A level counts for a band when its distance from the mid, (mid − price) / mid × 10⁴ on the bid side and
// (price − mid) / mid × 10⁴ on the ask side, is at most the band. `d1`, `d5` and `d10` are the mean of the two
// sides, which is the depth moment of the calibration and of the validation tables (there: sampled once per
// second after the warm-up, median over the window); the other six outputs give each side on its own.
// There is no value while a side of the book is empty or while the book is flagged unusable.

import { notionalWithin, twoSided } from "../book";
import type { StudyDefinition } from "../types";

export const DEPTH_BANDS_BP = [1, 5, 10] as const;

const definition: StudyDefinition = {
  id: "depth",
  order: 80,
  title: "study.depth.title",
  short: "study.depth.short",
  params: [],
  presets: [{ id: "default", label: "study.preset.default", params: {} }],
  outputs: [
    { id: "d1", label: "study.depth.out.d1", unit: "quote", decimals: 0 },
    { id: "d5", label: "study.depth.out.d5", unit: "quote", decimals: 0 },
    { id: "d10", label: "study.depth.out.d10", unit: "quote", decimals: 0 },
    { id: "bid1", label: "study.depth.out.bid1", unit: "quote", decimals: 0, side: "bid" },
    { id: "ask1", label: "study.depth.out.ask1", unit: "quote", decimals: 0, side: "ask" },
    { id: "bid5", label: "study.depth.out.bid5", unit: "quote", decimals: 0, side: "bid" },
    { id: "ask5", label: "study.depth.out.ask5", unit: "quote", decimals: 0, side: "ask" },
    { id: "bid10", label: "study.depth.out.bid10", unit: "quote", decimals: 0, side: "bid" },
    { id: "ask10", label: "study.depth.out.ask10", unit: "quote", decimals: 0, side: "ask" },
  ],
  views: [
    { id: "mean", label: "study.depth.view.mean", outputs: ["d1", "d5", "d10"] },
    { id: "bp1", label: "study.depth.view.bp1", outputs: ["bid1", "ask1"] },
    { id: "bp5", label: "study.depth.view.bp5", outputs: ["bid5", "ask5"] },
    { id: "bp10", label: "study.depth.view.bp10", outputs: ["bid10", "ask10"] },
  ],
  primary: ["d1"],
  alerts: [
    {
      id: "depth-thin",
      name: "alert.rule.depthThin",
      mode: "all",
      conditions: [{ output: "d1", abs: false, op: "lt", threshold: { kind: "percentile", p: 5 } }],
      sustainS: 5,
      cooldownS: 120,
      severity: "warning",
      enabled: false,
      published: false,
    },
  ],
  create(_params, source) {
    const { priceBase } = source;
    const toQuote = source.tickSize * source.lotSize;
    const bands = Float64Array.from(DEPTH_BANDS_BP);
    const bid = new Float64Array(bands.length);
    const ask = new Float64Array(bands.length);
    let seen = false;
    return {
      update(input, values, progress) {
        if (!input.bookValid || !twoSided(input.bid, input.ask)) {
          values.fill(Number.NaN);
        } else {
          seen = true;
          const mid = (input.bid + input.ask) / 2;
          notionalWithin(input.book.bids, true, mid, priceBase, bands, bid);
          notionalWithin(input.book.asks, false, mid, priceBase, bands, ask);
          for (let b = 0; b < bands.length; b++) {
            values[b] = 0.5 * (bid[b] + ask[b]) * toQuote;
            values[3 + 2 * b] = bid[b] * toQuote;
            values[4 + 2 * b] = ask[b] * toQuote;
          }
        }
        progress.fill(seen ? 1 : 0);
      },
    };
  },
};

export default definition;
