// Order-to-trade ratio over a sliding window (60 s by default).
//
//   exact  order messages (submissions, cancellations and amendments) divided by the number of trades. Only a
//          source that counts order messages has it; a real tape does not.
//   proxy  level updates divided by the number of trades, where a level update is a price level whose resting
//          quantity changed in a quantum (net: several changes of one level inside a quantum count once, and
//          changes that cancel out are not seen). It can be computed on real and simulated feeds alike, over
//          the whole book, and is labelled as a proxy.
//
// A trade is one row of the trade stream (one fill; a sweep is several). Both ratios have no value while no
// trade falls in the window. Quanta in which the book is flagged unusable are left out of all three counts.
// The counts are whole numbers, so the running sums are exact.

import type { StudyDefinition } from "../types";

const definition: StudyDefinition = {
  id: "order-trade-ratio",
  order: 40,
  title: "study.orderTradeRatio.title",
  short: "study.orderTradeRatio.short",
  params: [{ id: "windowS", label: "study.param.windowS", default: 60, min: 5, max: 900, step: 5 }],
  presets: [
    { id: "w60", label: "study.orderTradeRatio.preset.w60", tag: "study.orderTradeRatio.preset.w60", params: { windowS: 60 } },
    { id: "w300", label: "study.orderTradeRatio.preset.w300", tag: "study.orderTradeRatio.preset.w300", params: { windowS: 300 } },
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
        const r = valid ? input.levelRows : 0;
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
