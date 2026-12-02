// The studies of one source: which ones run, and the per-quantum loop that feeds them.

import { DEFAULT_RUN_CAPACITY, runKey, StudyRun } from "./run";
import { resolveParams, type StudyDefinition, type StudyInput, type StudyParams, type StudySource } from "./types";

export interface StudyEngineOptions {
  /** Quanta of history kept per output. */
  capacity?: number;
}

/** Called after every study has consumed a quantum (`reset` false) or after the engine restarted (`reset` true). */
export type EngineListener = (input: StudyInput | null, reset: boolean) => void;

export class StudyEngine {
  readonly source: StudySource;
  /** Quantum index of the latest quantum processed; -1 before the first and after a restart. */
  lastQ = -1;
  /** Session time at the end of the latest quantum, ns. */
  timeNs = 0;
  /** Bumped whenever the set of runs changes. */
  runsVersion = 0;
  /** Number of quanta processed and restarts so far. */
  quanta = 0;
  restarts = 0;

  private readonly definitions: ReadonlyMap<string, StudyDefinition>;
  private readonly capacity: number;
  private readonly byKey = new Map<string, StudyRun>();
  private list: StudyRun[] = [];
  private readonly listeners = new Set<EngineListener>();

  constructor(source: StudySource, definitions: ReadonlyMap<string, StudyDefinition>, options: StudyEngineOptions = {}) {
    this.source = source;
    this.definitions = definitions;
    this.capacity = options.capacity ?? DEFAULT_RUN_CAPACITY;
  }

  definition(studyId: string): StudyDefinition | undefined {
    return this.definitions.get(studyId);
  }

  /**
   * The run of a study with these parameters, created if it does not exist yet; one run per (source, study,
   * parameters). Every `acquire` must be matched by a `release`. A run created in the middle of a session
   * starts with the next quantum: its warm-up counts from there.
   */
  acquire(studyId: string, params?: StudyParams): StudyRun {
    const def = this.definitions.get(studyId);
    if (!def) throw new Error(`unknown study "${studyId}"`);
    const resolved = resolveParams(def, params ?? def.presets[0]?.params);
    const key = runKey(this.source.feed, studyId, resolved);
    let run = this.byKey.get(key);
    if (!run) {
      run = new StudyRun(def, resolved, this.source, this.capacity);
      this.byKey.set(key, run);
      this.list = [...this.list, run];
      this.runsVersion++;
    }
    run.refs++;
    return run;
  }

  release(run: StudyRun): void {
    if (this.byKey.get(run.key) !== run) return;
    run.refs--;
    if (run.refs > 0) return;
    this.byKey.delete(run.key);
    this.list = this.list.filter((other) => other !== run);
    this.runsVersion++;
  }

  /** The run of a study with these parameters, if it is running. */
  find(studyId: string, params?: StudyParams): StudyRun | undefined {
    const def = this.definitions.get(studyId);
    if (!def) return undefined;
    return this.byKey.get(runKey(this.source.feed, studyId, resolveParams(def, params ?? def.presets[0]?.params)));
  }

  /** The runs, in creation order. The array is replaced when the set changes. */
  get runs(): readonly StudyRun[] {
    return this.list;
  }

  /**
   * Feeds one quantum to every run and then tells the listeners. A quantum that does not follow the previous
   * one (a jump in a recording, a new key frame after a gap) restarts every run first, so what a study shows
   * depends only on the quanta since the restart.
   */
  push(input: StudyInput): void {
    if (this.lastQ >= 0 && input.q !== this.lastQ + 1) this.reset();
    const runs = this.list;
    for (let i = 0; i < runs.length; i++) runs[i].push(input);
    this.lastQ = input.q;
    this.timeNs = input.endNs;
    this.quanta++;
    for (const listener of this.listeners) listener(input, false);
  }

  /** Restarts every run and tells the listeners. */
  reset(): void {
    for (const run of this.list) run.reset();
    this.lastQ = -1;
    this.restarts++;
    for (const listener of this.listeners) listener(null, true);
  }

  /** Subscribes to the end of every quantum and to restarts. */
  listen(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
