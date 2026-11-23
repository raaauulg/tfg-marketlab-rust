// Resilience: how the book rebuilds after a large trade.
//
// Large trade. The trades of one quantum that share aggressor side and millisecond stamp are one event (a
// sweep prints one row per level it takes, all with the same stamp). An event is large when its notional,
// Σ price × quantity, is at least `minNotional` quote units (25 000 by default; see below). If several events of a
// quantum are large, the largest one is taken (the buy on a tie). Only one event is followed at a time: a
// large trade that arrives while another is being followed is skipped.
//
// What is followed, on the side the trade consumed (asks after a buy, bids after a sell), at the end of every
// quantum from the one of the trade until `horizonS` seconds later (10 by default):
//   queue    quantity at the best price of that side;
//   depth1   notional of that side within 1 bp of the mid;
//   depth5   the same within 5 bp.
// The previous level of each is its mean over the `baselineS` seconds (1 by default) of usable, two-sided book
// just before the quantum of the trade. Its replenishment time is the time from the end of that quantum to
// the end of the first quantum in which it is back to at least `recoverFraction` (0.8) of the previous level:
// 0 when it never fell below, `horizonS` when it had not returned by the horizon (censored).
//
// Mid reversion. With s the aggressor sign, m0 the mid just before the quantum of the trade, m1 the mid at its
// end and mH the mid at the horizon, the impact is I = s·(m1 − m0) and the reversion is
// clamp(1 − s·(mH − m0) / I, 0, 1): 1 when the mid is back at m0 or beyond, 0 when it kept the whole move or
// went further. When I ≤ 0 there is nothing to revert and the reversion is 1.
//
// Score of an event, in [0, 1]: the mean of (1 − t_queue / horizon), (1 − t_depth1 / horizon),
// (1 − t_depth5 / horizon) and the mid reversion. 1 means everything was back at once; 0, nothing came back
// within the horizon. The spread is deliberately absent: it is one tick nearly always and says nothing.
//
// Outputs: `score` is the mean score of the last `events` events (warming until `minEvents` of them exist);
// `last`, `tQueue`, `tDepth1`, `tDepth5` and `midRev` describe the last event that reached its horizon and
// keep that value until the next one does (they are event outputs: an alert on them is checked once per
// event). Times are whole quanta. There are no published figures for this study and the times are heuristic.
//
// Size of a large trade. The impact tables of the model start their large bracket at 100 000, but the model's
// sessions rarely print a trade that size: 30 minutes of the reference session (26 Sep, from the server) have 3
// events of at least 100 000, 31 of at least 50 000 and 95 of at least 25 000. With 100 000 the score would stay
// warming for most of a session; with 25 000 the third event comes after about a minute and the score is defined
// within the first two. 100 000 stays as a preset, for long sessions and for real tapes.

import { notionalWithin, twoSided } from "../book";
import type { StudyDefinition } from "../types";

const BANDS = Float64Array.of(1, 5);

const definition: StudyDefinition = {
  id: "resilience",
  order: 30,
  title: "study.resilience.title",
  short: "study.resilience.short",
  params: [
    { id: "minNotional", label: "study.param.minNotional", default: 25_000, min: 1000, max: 10_000_000, step: 1000 },
    { id: "horizonS", label: "study.param.horizonS", default: 10, min: 1, max: 60, step: 1 },
    { id: "recoverFraction", label: "study.param.recoverFraction", default: 0.8, min: 0.5, max: 1, step: 0.05 },
    { id: "baselineS", label: "study.param.baselineS", default: 1, min: 0.1, max: 10, step: 0.1 },
    { id: "events", label: "study.param.events", default: 10, min: 1, max: 100, step: 1 },
    { id: "minEvents", label: "study.param.minEvents", default: 3, min: 1, max: 50, step: 1 },
  ],
  // The first preset is the one a study opens with.
  presets: [
    { id: "medium", label: "study.resilience.preset.medium", params: { minNotional: 25_000 } },
    { id: "large", label: "study.resilience.preset.large", params: { minNotional: 100_000 } },
  ],
  outputs: [
    { id: "score", label: "study.resilience.out.score", unit: "ratio", decimals: 2, range: [0, 1] },
    { id: "last", label: "study.resilience.out.last", unit: "ratio", decimals: 2, range: [0, 1], event: true },
    { id: "midRev", label: "study.resilience.out.midRev", unit: "ratio", decimals: 2, range: [0, 1], event: true },
    { id: "tQueue", label: "study.resilience.out.tQueue", unit: "seconds", decimals: 1, event: true },
    { id: "tDepth1", label: "study.resilience.out.tDepth1", unit: "seconds", decimals: 1, event: true },
    { id: "tDepth5", label: "study.resilience.out.tDepth5", unit: "seconds", decimals: 1, event: true },
  ],
  views: [
    { id: "score", label: "study.resilience.view.score", outputs: ["score", "last", "midRev"] },
    { id: "times", label: "study.resilience.view.times", outputs: ["tQueue", "tDepth1", "tDepth5"] },
  ],
  primary: ["score"],
  alerts: [
    {
      // Heuristic warning level: the queue at the touch or the depth within 1 bp was not back after 1 s. Off by
      // default: with it on, a slow event raises both rules.
      id: "resilience-warn",
      name: "alert.rule.resilienceWarn",
      mode: "any",
      conditions: [
        { output: "tQueue", abs: false, op: "gt", threshold: { kind: "absolute", value: 1 } },
        { output: "tDepth1", abs: false, op: "gt", threshold: { kind: "absolute", value: 1 } },
      ],
      sustainS: 0,
      cooldownS: 0,
      severity: "warning",
      enabled: false,
      published: false,
    },
    {
      // Heuristic: the queue at the touch or the depth within 1 bp was not back to 80 % after 5 s. The times are
      // event outputs, so the rule is checked once per large trade, when its horizon ends.
      id: "resilience-slow",
      name: "alert.rule.resilienceSlow",
      mode: "any",
      conditions: [
        { output: "tQueue", abs: false, op: "gt", threshold: { kind: "absolute", value: 5 } },
        { output: "tDepth1", abs: false, op: "gt", threshold: { kind: "absolute", value: 5 } },
      ],
      sustainS: 0,
      cooldownS: 0,
      severity: "serious",
      enabled: true,
      published: false,
    },
  ],
  create(params, source) {
    const dt = source.quantumNs / 1e9;
    const { priceBase } = source;
    const toQuote = source.tickSize * source.lotSize;
    const horizon = Math.max(1, Math.round(params.horizonS / dt));
    const horizonS = horizon * dt;
    const baseline = Math.max(1, Math.round(params.baselineS / dt));
    const keep = Math.max(1, Math.round(params.events));
    const minEvents = Math.max(1, Math.round(params.minEvents));
    const { minNotional, recoverFraction } = params;

    // The last `baseline` usable samples of [bid queue, bid depth1, bid depth5, ask queue, ask depth1, ask depth5].
    const history = new Float64Array(baseline * 6);
    let samples = 0;
    let previousMid = Number.NaN;
    const now = new Float64Array(6);
    const band = new Float64Array(2);

    // The event being followed.
    let active = false;
    let side = 0;
    let elapsed = 0;
    let m0 = 0;
    let impact = 0;
    const level0 = new Float64Array(3);
    const time = new Float64Array(3);

    // Finished events.
    const scores = new Float64Array(keep);
    let finished = 0;
    let scoreMean = Number.NaN;
    let last = Number.NaN;
    let lastReversion = Number.NaN;
    const lastTime = new Float64Array(3).fill(Number.NaN);

    return {
      update(input, values, progress) {
        const usable = input.bookValid && twoSided(input.bid, input.ask);
        if (usable) {
          const mid = (input.bid + input.ask) / 2;
          now[0] = input.bidQty;
          notionalWithin(input.book.bids, true, mid, priceBase, BANDS, band);
          now[1] = band[0] * toQuote;
          now[2] = band[1] * toQuote;
          now[3] = input.askQty;
          notionalWithin(input.book.asks, false, mid, priceBase, BANDS, band);
          now[4] = band[0] * toQuote;
          now[5] = band[1] * toQuote;
        }

        if (!active && samples > 0 && previousMid === previousMid) {
          // Largest group of trades with the same stamp (to the millisecond) and the same aggressor.
          const { ts, p, q, a, mask } = input.trades;
          let best = 0;
          let bestSide = 0;
          let stamp = -1;
          let buy = 0;
          let sell = 0;
          for (let i = input.tradeFrom; i <= input.tradeTo; i++) {
            const k = i & mask;
            const ms = i < input.tradeTo ? Math.floor(ts[k] / 1e6) : -2;
            if (ms !== stamp) {
              if (buy > best) {
                best = buy;
                bestSide = 1;
              }
              if (sell > best) {
                best = sell;
                bestSide = -1;
              }
              buy = 0;
              sell = 0;
              stamp = ms;
            }
            if (i < input.tradeTo) {
              const notional = (priceBase + p[k]) * q[k] * toQuote;
              if (a[k] > 0) buy += notional;
              else sell += notional;
            }
          }
          if (bestSide !== 0 && best >= minNotional) {
            active = true;
            side = bestSide;
            elapsed = 0;
            m0 = previousMid;
            impact = usable ? side * ((input.bid + input.ask) / 2 - m0) : 0;
            const offset = side > 0 ? 3 : 0;
            const n = Math.min(samples, baseline);
            for (let x = 0; x < 3; x++) {
              let sum = 0;
              for (let j = 0; j < n; j++) sum += history[j * 6 + offset + x];
              level0[x] = sum / n;
              time[x] = -1;
            }
          }
        }

        if (active) {
          if (usable) {
            const offset = side > 0 ? 3 : 0;
            for (let x = 0; x < 3; x++) {
              if (time[x] < 0 && now[offset + x] >= recoverFraction * level0[x]) time[x] = elapsed * dt;
            }
          }
          if (elapsed === horizon) {
            for (let x = 0; x < 3; x++) if (time[x] < 0) time[x] = horizonS;
            const moved = side * (input.mid - m0);
            const reversion = impact > 0 ? Math.min(1, Math.max(0, 1 - moved / impact)) : 1;
            const score = (3 - (time[0] + time[1] + time[2]) / horizonS + reversion) / 4;
            scores[finished % keep] = score;
            finished++;
            const n = Math.min(finished, keep);
            let sum = 0;
            for (let j = 0; j < n; j++) sum += scores[j];
            scoreMean = sum / n;
            last = score;
            lastReversion = reversion;
            lastTime.set(time);
            active = false;
          } else {
            elapsed++;
          }
        }

        if (usable) {
          history.set(now, (samples % baseline) * 6);
          samples++;
          previousMid = (input.bid + input.ask) / 2;
        }

        values[0] = scoreMean;
        values[1] = last;
        values[2] = lastReversion;
        values[3] = lastTime[0];
        values[4] = lastTime[1];
        values[5] = lastTime[2];
        progress[0] = Math.min(1, finished / minEvents);
        progress[1] = progress[2] = progress[3] = progress[4] = progress[5] = finished > 0 ? 1 : 0;
      },
      events() {
        return finished;
      },
    };
  },
};

export default definition;
