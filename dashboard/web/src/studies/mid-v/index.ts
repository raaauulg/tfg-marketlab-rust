// |mid − V|: how far the spot mid is from the reference value V, in basis points.
//
// In the model V is exogenous: the replayed perpetual brought to the level of the spot, V = perpetual − basis,
// where the basis (`fundamental.replay.base_ticks`, perpetual minus spot, in ticks) is measured once per window
// and held fixed. The validation computes (mid − V) on a one-second grid, with V the last value strictly before
// each instant and one basis point taken as a ten-thousandth of the start price; its mean absolute value over a
// window is the tracking error of criteria A4 and A8.
//
// Here, at the end of every quantum: V = last reference print before the end of the quantum − basis, and
// deviation = (mid − V) / mid × 10⁴ (the mid of the instant instead of the start price: the two differ by the
// relative price drift of the session, a fraction of a percent of the value). There is no value while a side
// of the book is empty, the book is unusable or no reference print has arrived.
//
// The basis. The frames carry the prints of the perpetual but the feed description does not carry the basis.
// When the source gives it (`refBasisTicks`), it is used as it is. When it does not, the basis is estimated as
// the mean of (reference − mid) over the session so far, the output counts as warming for the first
// `estimateS` seconds and the instance says so in its notes. With an estimated basis the deviation is measured
// against the session's own mean level, so a constant offset between spot and V cannot be seen.

import type { MessageKey } from "../../i18n";
import { twoSided } from "../book";
import type { StudyDefinition } from "../types";

/** Tracking-error threshold of criterion A8 (mean over a six-hour window), and the level no window may reach. */
export const MID_V_A8_BP = 1.2;
export const MID_V_A8_MAX_BP = 5;

const ESTIMATED: readonly MessageKey[] = ["study.midV.note.estimatedBasis"];
const NONE: readonly MessageKey[] = [];

const definition: StudyDefinition = {
  id: "mid-v",
  order: 90,
  title: "study.midV.title",
  short: "study.midV.short",
  params: [{ id: "estimateS", label: "study.param.estimateS", default: 60, min: 10, max: 600, step: 10 }],
  presets: [{ id: "default", label: "study.preset.default", params: { estimateS: 60 } }],
  outputs: [
    { id: "abs", label: "study.midV.out.abs", unit: "bp", decimals: 2, needs: ["reference"] },
    { id: "mean", label: "study.midV.out.mean", unit: "bp", decimals: 2, needs: ["reference"] },
    { id: "signed", label: "study.midV.out.signed", unit: "bp", decimals: 2, needs: ["reference"] },
  ],
  views: [
    { id: "abs", label: "study.midV.view.abs", outputs: ["abs", "mean"] },
    { id: "signed", label: "study.midV.out.signed", outputs: ["signed"] },
  ],
  primary: ["abs"],
  alerts: [
    {
      id: "mid-v",
      name: "alert.rule.midV",
      mode: "all",
      conditions: [{ output: "abs", abs: false, op: "gt", threshold: { kind: "absolute", value: MID_V_A8_BP } }],
      // The instantaneous value overshoots for a moment after every jump of the perpetual.
      sustainS: 5,
      cooldownS: 60,
      severity: "serious",
      enabled: true,
      published: true,
    },
    {
      id: "mid-v-critical",
      name: "alert.rule.midVCritical",
      mode: "all",
      conditions: [{ output: "abs", abs: false, op: "gt", threshold: { kind: "absolute", value: MID_V_A8_MAX_BP } }],
      sustainS: 5,
      cooldownS: 60,
      severity: "critical",
      enabled: true,
      published: true,
    },
  ],
  create(params, source) {
    const { priceBase } = source;
    const given = source.refBasisTicks;
    const warm = given === null ? Math.max(1, Math.round((params.estimateS * 1e9) / source.quantumNs)) : 1;
    let samples = 0;
    let basisSum = 0;
    let absSum = 0;
    return {
      update(input, values, progress) {
        const { mid, ref } = input;
        if (!input.bookValid || !twoSided(input.bid, input.ask) || ref !== ref) {
          values[0] = values[2] = Number.NaN;
        } else {
          samples++;
          basisSum += ref - mid;
          const basis = given === null ? basisSum / samples : given;
          const deviation = ((mid - (ref - basis)) / (priceBase + mid)) * 1e4;
          absSum += Math.abs(deviation);
          values[0] = Math.abs(deviation);
          values[2] = deviation;
        }
        values[1] = samples > 0 ? absSum / samples : Number.NaN;
        progress[0] = progress[1] = progress[2] = Math.min(1, samples / warm);
      },
      notes() {
        return given === null ? ESTIMATED : NONE;
      },
    };
  },
};

export default definition;
