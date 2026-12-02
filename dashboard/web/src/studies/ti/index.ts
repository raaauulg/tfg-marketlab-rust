// Trade-flow imbalance TI_w.
//
// TI_w = (B − S) / (B + S), with B and S the buyer- and seller-initiated volume of the last w seconds, and 0
// when nothing traded. The window is counted on the quantum clock, as in the reference pipeline
// (`xover/features/pipeline.py`, 172-179): it holds the trades of the last round(w / quantum) quanta, the
// current one included, and everything seen so far while the session is younger than w.
//
// Volumes are whole lots, so the running sums are exact and the value is bit-identical to the reference.

import type { StudyDefinition } from "../types";

const definition: StudyDefinition = {
  id: "ti",
  order: 50,
  title: "study.ti.title",
  short: "study.ti.short",
  params: [{ id: "windowS", label: "study.param.windowS", default: 5, min: 1, max: 900, step: 1 }],
  presets: [
    { id: "w5", label: "study.ti.preset.w5", tag: "study.ti.preset.w5", params: { windowS: 5 } },
    { id: "w1", label: "study.ti.preset.w1", tag: "study.ti.preset.w1", params: { windowS: 1 } },
    { id: "w30", label: "study.ti.preset.w30", tag: "study.ti.preset.w30", params: { windowS: 30 } },
    { id: "w300", label: "study.ti.preset.w300", tag: "study.ti.preset.w300", params: { windowS: 300 } },
  ],
  outputs: [{ id: "ti", label: "study.ti.out.ti", unit: "ratio", decimals: 2, range: [-1, 1] }],
  views: [{ id: "ti", label: "study.ti.out.ti", outputs: ["ti"] }],
  primary: ["ti"],
  alerts: [
    {
      // On its own 0.7 is exceeded most of the time (the real median of |TI_5s| is 0.82): the stand-alone rule
      // uses 0.95 held for 3 s. The published pair (VPIN > 0.428 and |TI_5s| > 0.7) is the composite rule of
      // `src/alerts/defaults.ts`.
      id: "ti-extreme",
      name: "alert.rule.tiExtreme",
      mode: "all",
      conditions: [{ output: "ti", abs: true, op: "gt", threshold: { kind: "absolute", value: 0.95 } }],
      sustainS: 3,
      cooldownS: 30,
      severity: "warning",
      enabled: false,
      published: false,
    },
  ],
  create(params, source) {
    const window = Math.max(1, Math.round((params.windowS * 1e9) / source.quantumNs));
    const buy = new Float64Array(window);
    const sell = new Float64Array(window);
    let n = 0;
    let buys = 0;
    let sells = 0;
    return {
      update(input, values, progress) {
        const slot = n % window;
        if (n >= window) {
          buys -= buy[slot];
          sells -= sell[slot];
        }
        let b = 0;
        let s = 0;
        const { q, a, mask } = input.trades;
        for (let i = input.tradeFrom; i < input.tradeTo; i++) {
          const k = i & mask;
          if (a[k] > 0) b += q[k];
          else s += q[k];
        }
        buy[slot] = b;
        sell[slot] = s;
        buys += b;
        sells += s;
        n++;
        values[0] = buys + sells > 0 ? (buys - sells) / (buys + sells) : 0;
        progress[0] = Math.min(1, n / window);
      },
    };
  },
};

export default definition;
