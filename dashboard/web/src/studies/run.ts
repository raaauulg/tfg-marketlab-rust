// One study running on one source with one set of parameters: the instance, the history of every output and
// what the interface reads from them (current value, change over a minute, state).

import type { MessageKey } from "../i18n";
import { MirrorRing } from "../core/store/ring";
import {
  NEED_REASON,
  paramsKey,
  type OutputState,
  type StudyDefinition,
  type StudyInput,
  type StudyInstance,
  type StudyParams,
  type StudySource,
} from "./types";

/** Quanta of history kept per output when the engine is not told otherwise (one hour at 100 ms). */
export const DEFAULT_RUN_CAPACITY = 36_000;

export function runKey(feed: number, studyId: string, params: StudyParams): string {
  return `${feed}:${studyId}:${paramsKey(params)}`;
}

export class StudyRun {
  readonly key: string;
  readonly def: StudyDefinition;
  readonly params: StudyParams;
  readonly source: StudySource;
  /** End of each quantum, in seconds of session time. Index 0 is the first quantum this run saw. */
  readonly t: MirrorRing;
  /** History of each output, parallel to `t` and in the order of `def.outputs`. */
  readonly series: readonly MirrorRing[];
  /** Latest value and warm-up progress of each output. */
  readonly values: Float64Array;
  readonly progress: Float64Array;
  /** Why each output cannot exist on this source; null when it can. */
  readonly unavailable: ReadonlyArray<MessageKey | null>;
  /** Quantum index of the first and of the latest quantum processed; -1 before the first. */
  firstQ = -1;
  lastQ = -1;
  /** Bumped on every quantum and on every restart. */
  version = 0;
  /** Users of this run (tiles, charts, alert rules); the engine drops the run when it reaches zero. */
  refs = 0;

  private instance: StudyInstance;
  private readonly indexById = new Map<string, number>();

  constructor(def: StudyDefinition, params: StudyParams, source: StudySource, capacity = DEFAULT_RUN_CAPACITY) {
    this.def = def;
    this.params = params;
    this.source = source;
    this.key = runKey(source.feed, def.id, params);
    const n = def.outputs.length;
    this.t = new MirrorRing(capacity);
    this.series = def.outputs.map(() => new MirrorRing(capacity));
    this.values = new Float64Array(n).fill(Number.NaN);
    this.progress = new Float64Array(n);
    this.unavailable = def.outputs.map((output) => {
      for (const need of output.needs ?? []) if (!source[need]) return NEED_REASON[need];
      return null;
    });
    def.outputs.forEach((output, i) => this.indexById.set(output.id, i));
    this.instance = def.create(params, source);
  }

  /** Position of an output in `def.outputs`, or -1. */
  index(outputId: string): number {
    return this.indexById.get(outputId) ?? -1;
  }

  /** Number of quanta processed since the run (re)started. */
  get quanta(): number {
    return this.t.total;
  }

  /** Feeds one quantum to the study and appends its outputs to the history. */
  push(input: StudyInput): void {
    const { values, progress, series, unavailable } = this;
    this.instance.update(input, values, progress);
    for (let i = 0; i < values.length; i++) {
      if (unavailable[i] !== null) {
        values[i] = Number.NaN;
        progress[i] = 0;
      }
      series[i].push(values[i]);
    }
    this.t.push(input.endNs / 1e9);
    if (this.firstQ < 0) this.firstQ = input.q;
    this.lastQ = input.q;
    this.version++;
  }

  /** Forgets everything: the next quantum is the first one of a new computation. */
  reset(): void {
    this.instance = this.def.create(this.params, this.source);
    this.t.clear();
    for (const ring of this.series) ring.clear();
    this.values.fill(Number.NaN);
    this.progress.fill(0);
    this.firstQ = -1;
    this.lastQ = -1;
    this.version++;
  }

  /** Latest value of an output; NaN while it has none. */
  value(i: number): number {
    return this.values[i];
  }

  /** True when the output is defined: available on this source and past its warm-up. */
  defined(i: number): boolean {
    return this.unavailable[i] === null && this.progress[i] >= 1;
  }

  state(i: number): OutputState {
    const reason = this.unavailable[i];
    if (reason !== null) return { state: "unavailable", reason };
    const progress = this.progress[i];
    if (progress >= 1) return { state: "defined" };
    return { state: "warming", progress: Math.max(0, progress) };
  }

  /** Change of an output over the last `seconds` of session time; NaN when either end has no value. */
  delta(i: number, seconds = 60): number {
    const ring = this.series[i];
    const back = Math.round((seconds * 1e9) / this.source.quantumNs);
    const at = ring.total - 1 - back;
    if (at < ring.first) return Number.NaN;
    return ring.last() - ring.at(at);
  }

  /** Index of the first output of `def.primary` that this source can give (the first one otherwise). */
  primaryIndex(): number {
    for (const id of this.def.primary) {
      const i = this.index(id);
      if (i >= 0 && this.unavailable[i] === null) return i;
    }
    return Math.max(0, this.index(this.def.primary[0] ?? ""));
  }

  /** Events completed since the run (re)started; 0 for a study without events. */
  events(): number {
    return this.instance.events?.() ?? 0;
  }

  notes(): readonly MessageKey[] {
    return this.instance.notes?.() ?? [];
  }
}
