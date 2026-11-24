// Feeds the measures of the comparison from the stores of the session: per feed, a study engine with the two
// studies the comparison reads (live VPIN and the order-to-trade proxy over the span), the store adapter that
// builds the input of every quantum, and the accumulator of the span. Quanta inside the stretches of the real
// tape without a valid book are flagged unusable for the studies and left out of the measures, on both feeds.

import type { FeedStore } from "../../core/store";
import { StoreStudyAdapter, studySourceOf } from "../../studies/adapter";
import { StudyEngine } from "../../studies/engine";
import { STUDIES } from "../../studies/registry";
import type { StudyRun } from "../../studies/run";
import { SpanMeasures } from "./measures";
import { MAX_SPAN_S, quantumInvalid, type Interval } from "./spans";

/** The parameters of the two studies the comparison reads. */
export const VPIN_LIVE = { bucketBase: 1, buckets: 50 } as const;
export function otrParams(spanS: number): { windowS: number; bandBp: number } {
  return { windowS: Math.min(MAX_SPAN_S, Math.max(5, Math.ceil(spanS / 5) * 5)), bandBp: 5 };
}

export class FeedTracker {
  readonly store: FeedStore;
  readonly measures: SpanMeasures;
  private readonly engine: StudyEngine;
  private readonly adapter: StoreStudyAdapter;
  private readonly vpin: StudyRun;
  private readonly otr: StudyRun;
  private readonly stop: Array<() => void> = [];

  constructor(store: FeedStore, invalid: readonly Interval[], spanS: number) {
    this.store = store;
    const quantumNs = store.quantumNs;
    const isValid = (endNs: number) => !quantumInvalid(invalid, endNs, quantumNs);
    this.measures = new SpanMeasures({ priceBase: store.feed.price_base, lotSize: store.feed.lot_size, quantumNs });
    this.engine = new StudyEngine(studySourceOf(store.feed, quantumNs), STUDIES, { capacity: 16 });
    this.adapter = new StoreStudyAdapter(store, this.engine, { isBookValid: isValid });
    this.vpin = this.engine.acquire("vpin", VPIN_LIVE);
    this.otr = this.engine.acquire("order-trade-ratio", otrParams(spanS));
    const otrIndex = this.otr.def.outputs.findIndex((output) => output.id === "proxy");
    this.stop.push(
      this.engine.listen((input, reset) => {
        if (reset || !input) {
          this.measures.reset();
          return;
        }
        this.measures.push(input, isValid(input.endNs), this.vpin.values[0], this.otr.values[otrIndex]);
      }),
    );
  }

  dispose(): void {
    for (const off of this.stop) off();
    this.adapter.dispose();
    this.engine.release(this.vpin);
    this.engine.release(this.otr);
  }
}
