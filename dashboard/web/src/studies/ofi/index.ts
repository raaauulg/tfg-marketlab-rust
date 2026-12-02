// Order-flow imbalance at the touch (Cont, Kukanov and Stoikov), raw and as a z-score.
//
// Between two consecutive observations of the touch, (pb, pq, pa, paq) → (b, bq, a, aq), the event is
//   e = [b ≥ pb]·bq − [b ≤ pb]·pq − [a ≤ pa]·aq + [a ≥ pa]·paq
// and it only exists when both sides are present in both observations. OFI_w is the sum of the events of a
// window, and z = OFI_w / sqrt(EWMA of OFI_w²), the EWMA having the given half-life.
//
// This follows the reference pipeline (`xover/features/pipeline.py`, 78-102 and 164-169) on its bar clock,
// quirks included, so that values and thresholds are comparable:
//   * a bar is closed with the touch seen at the previous step, so the value at the end of quantum i covers the
//     changes up to the end of quantum i − 1;
//   * the reported sum spans round(w / quantum) − 1 events, while the variance is fed with sums of
//     round(w / quantum) events;
//   * the variance starts at the first squared sum, without bias correction. If that first sum is small the
//     z-score is inflated for a long time, which is why the output counts as warming for one half-life.
// The raw sum is whole lots and therefore exact; the z-score agrees with the reference to rounding error.
//
// Presets: `live` (1 s window, 300 s half-life: defined after 5 minutes), `study1` and `study5` (1 s and 5 s
// windows with the 1800 s half-life of the study; |z| > 4 over 1 s is the threshold of strategy T3).

import type { StudyDefinition } from "../types";

export const OFI_T3_THRESHOLD = 4;

const definition: StudyDefinition = {
  id: "ofi",
  order: 60,
  title: "study.ofi.title",
  short: "study.ofi.short",
  params: [
    { id: "windowS", label: "study.param.windowS", default: 1, min: 0.5, max: 30, step: 0.5 },
    { id: "halfLifeS", label: "study.param.halfLifeS", default: 300, min: 30, max: 7200, step: 30 },
  ],
  presets: [
    { id: "live", label: "study.ofi.preset.live", tag: "study.ofi.tag.live", params: { windowS: 1, halfLifeS: 300 } },
    { id: "study1", label: "study.ofi.preset.study1", params: { windowS: 1, halfLifeS: 1800 } },
    { id: "study5", label: "study.ofi.preset.study5", params: { windowS: 5, halfLifeS: 1800 } },
  ],
  outputs: [
    { id: "z", label: "study.ofi.out.z", unit: "z", decimals: 2 },
    { id: "ofi", label: "study.ofi.out.ofi", unit: "base", decimals: 3 },
  ],
  views: [
    { id: "z", label: "study.ofi.out.z", outputs: ["z"] },
    { id: "ofi", label: "study.ofi.out.ofi", outputs: ["ofi"] },
  ],
  primary: ["z"],
  alerts: [
    {
      id: "ofi-z",
      name: "alert.rule.ofiZ",
      mode: "all",
      conditions: [{ output: "z", preset: "study1", abs: true, op: "gt", threshold: { kind: "absolute", value: OFI_T3_THRESHOLD } }],
      sustainS: 0,
      cooldownS: 30,
      severity: "warning",
      enabled: false,
      published: true,
    },
  ],
  create(params, source) {
    const dt = source.quantumNs / 1e9;
    const window = Math.max(1, Math.round(params.windowS / dt));
    const alpha = 1 - 2 ** (-dt / params.halfLifeS);
    const warmBars = Math.max(1, Math.round(params.halfLifeS / dt));
    const toBase = source.lotSize;
    /** Cumulative OFI at the close of the last `window + 1` bars. */
    const closes = new Float64Array(window + 1);
    let bars = 0;
    let cumulative = 0;
    let variance = Number.NaN;
    // Touch at the last close that had an observation, and the observation waiting to close the next bar.
    let hasLast = false;
    let lastBid = Number.NaN;
    let lastBidQty = 0;
    let lastAsk = Number.NaN;
    let lastAskQty = 0;
    let hasPending = false;
    let pendingBid = Number.NaN;
    let pendingBidQty = 0;
    let pendingAsk = Number.NaN;
    let pendingAskQty = 0;
    return {
      update(input, values, progress) {
        // Close a bar with the observation of the previous quantum (none before the first one).
        if (hasPending) {
          if (hasLast && pendingBid === pendingBid && pendingAsk === pendingAsk && lastBid === lastBid && lastAsk === lastAsk) {
            cumulative +=
              (pendingBid >= lastBid ? pendingBidQty : 0) -
              (pendingBid <= lastBid ? lastBidQty : 0) -
              (pendingAsk <= lastAsk ? pendingAskQty : 0) +
              (pendingAsk >= lastAsk ? lastAskQty : 0);
          }
          hasLast = true;
          lastBid = pendingBid;
          lastBidQty = pendingBidQty;
          lastAsk = pendingAsk;
          lastAskQty = pendingAskQty;
        }
        closes[bars % (window + 1)] = cumulative;
        bars++;
        if (bars > window) {
          const x = cumulative - closes[(bars - 1 - window) % (window + 1)];
          variance = variance !== variance ? x * x : variance + alpha * (x * x - variance);
        }
        hasPending = true;
        pendingBid = input.bid;
        pendingBidQty = input.bidQty;
        pendingAsk = input.ask;
        pendingAskQty = input.askQty;

        const sum = bars >= window ? cumulative - closes[(bars - window) % (window + 1)] : Number.NaN;
        values[0] = variance === variance && variance > 0 && sum === sum ? sum / Math.sqrt(variance) : Number.NaN;
        values[1] = sum * toBase;
        progress[0] = Math.min(1, bars / warmBars);
        progress[1] = Math.min(1, bars / window);
      },
    };
  },
};

export default definition;
