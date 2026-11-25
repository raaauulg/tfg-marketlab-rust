// VPIN with the true aggressor side.
//
// Buyer- and seller-initiated volume accumulate in a bucket of fixed volume. When the bucket fills, the excess
// is split in proportion to the buy fraction accumulated so far and carried into the next bucket; the
// imbalance of the bucket is |buy − sell| / bucket. One trade can close several buckets. VPIN is the mean of
// the last N bucket imbalances and has no value until N buckets are complete. This is the definition of the
// reference pipeline (`xover/features/pipeline.py`, 123-139 and 180), operation by operation, so the values
// are bit-identical to it.
//
// Presets:
//   live   1 base unit × 50 buckets. The study preset needs 1000 base units and is defined after up to about
//          1.6 h of simulation (the figure of the pre-registration, about 0.17 base units per second; less in
//          busier windows), so this one is defined after at most about 5 minutes (somewhat later on a quieter
//          real tape). N stays at 50, so the
//          mean has as many terms as in the study, and one base unit is still far above the typical trade, so
//          a bucket is not a single trade. Small buckets read higher than large ones: the two presets are not
//          comparable with each other.
//   study  20 base units × 50 buckets, the definition behind the published threshold 0.42836 (strategy T2).
//          Up to about 1.6 h of simulation to be defined, less in busier windows; on the real tape it is
//          defined over a median of 66.4 % of a window (vpin_frac_defined).

import type { StudyDefinition } from "../types";

/** Published threshold of strategy T2: the 80th percentile of the calibration windows. */
export const VPIN_T2_THRESHOLD = 0.42836;

const definition: StudyDefinition = {
  id: "vpin",
  order: 10,
  title: "study.vpin.title",
  short: "study.vpin.short",
  params: [
    { id: "bucketBase", label: "study.param.bucketBase", default: 1, min: 0.01, max: 1000, step: 0.01 },
    { id: "buckets", label: "study.param.buckets", default: 50, min: 2, max: 500, step: 1 },
  ],
  presets: [
    { id: "live", label: "study.vpin.preset.live", params: { bucketBase: 1, buckets: 50 } },
    { id: "study", label: "study.vpin.preset.study", params: { bucketBase: 20, buckets: 50 } },
  ],
  outputs: [{ id: "vpin", label: "study.vpin.out.vpin", unit: "ratio", decimals: 3, range: [0, 1] }],
  views: [{ id: "vpin", label: "study.vpin.out.vpin", outputs: ["vpin"] }],
  primary: ["vpin"],
  alerts: [
    {
      id: "vpin-study",
      name: "alert.rule.vpinStudy",
      mode: "all",
      conditions: [
        { output: "vpin", preset: "study", abs: false, op: "gt", threshold: { kind: "absolute", value: VPIN_T2_THRESHOLD } },
      ],
      sustainS: 0,
      cooldownS: 300,
      severity: "warning",
      enabled: true,
      published: true,
    },
    {
      id: "vpin-live",
      name: "alert.rule.vpinLive",
      mode: "all",
      conditions: [{ output: "vpin", preset: "live", abs: false, op: "gt", threshold: { kind: "percentile", p: 95 } }],
      sustainS: 10,
      cooldownS: 300,
      severity: "warning",
      enabled: true,
      published: false,
    },
  ],
  create(params, source) {
    const bucket = Math.max(1, Math.round(params.bucketBase / source.lotSize));
    const count = Math.max(1, Math.round(params.buckets));
    const imbalances = new Float64Array(count);
    let closed = 0;
    let buy = 0;
    let sell = 0;
    let vpin = Number.NaN;
    return {
      update(input, values, progress) {
        const { q, a, mask } = input.trades;
        const before = closed;
        for (let i = input.tradeFrom; i < input.tradeTo; i++) {
          const k = i & mask;
          if (a[k] > 0) buy += q[k];
          else sell += q[k];
          while (buy + sell >= bucket) {
            const total = buy + sell;
            const over = total - bucket;
            const buyFraction = buy / total;
            const buyIn = buy - over * buyFraction;
            const sellIn = sell - over * (1 - buyFraction);
            imbalances[closed % count] = Math.abs(buyIn - sellIn) / bucket;
            closed++;
            buy = over * buyFraction;
            sell = over * (1 - buyFraction);
          }
        }
        if (closed !== before && closed >= count) {
          // Summed oldest first with Neumaier's compensation, which is what `sum()` of the reference does
          // (Python 3.12 and later), so the mean is the same number to the last bit.
          let sum = 0;
          let compensation = 0;
          const oldest = closed % count;
          for (let j = 0; j < count; j++) {
            const x = imbalances[(oldest + j) % count];
            const t = sum + x;
            compensation += Math.abs(sum) >= Math.abs(x) ? sum - t + x : x - t + sum;
            sum = t;
          }
          vpin = (sum + compensation) / count;
        }
        values[0] = vpin;
        progress[0] = closed >= count ? 1 : (closed + (buy + sell) / bucket) / count;
      },
    };
  },
};

export default definition;
