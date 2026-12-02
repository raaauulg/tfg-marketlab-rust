// The alert engine of one source: evaluates the rules after every quantum of its study engine.
//
// A rule goes through these states, in simulated time (the end of each quantum):
//   idle      the combination of its conditions does not hold;
//   pending   it holds, since `sinceNs`; the rule fires once it has held for `sustainS` seconds;
//   firing    it fired and still holds (it does not fire again while it holds);
//   cooldown  it fired less than `cooldownS` seconds ago and no longer holds: it cannot fire again until the
//             cool-down ends, and the pending span only starts counting after it.
// Two more states say why a rule cannot fire: `warming` (a study it reads, or the session percentile it
// compares against, is not defined yet) and `unavailable` (the source cannot give an output it reads). A
// condition in warm-up never holds, so no rule fires during the warm-up of a study it reads.
//
// When a rule fires, the firing goes to the history, then the actions run: a mark on the time axes (kept open
// until the combination stops holding), the bell, and a pause of the source, once per firing.

import type { TimeMark } from "../core/marks";
import type { StudyEngine } from "../studies/engine";
import type { StudyRun } from "../studies/run";
import { presetParams, type StudyInput, type StudyParams } from "../studies/types";
import { SessionPercentile } from "./percentile";
import type { AlertCondition, AlertFiring, AlertRule, RuleState, RuleStatus } from "./types";

/** What the engine pauses. The application hands in its transport; tests hand in a counter. */
export interface PauseTarget {
  pause(firing: AlertFiring): void;
}

export interface MarkTarget {
  add(mark: TimeMark): void;
}

export interface AlertSinks {
  /** Every firing, once, right after it enters the history. */
  fired?(firing: AlertFiring, rule: AlertRule): void;
  /** A firing stopped holding (its `endNs` is now set). */
  ended?(firing: AlertFiring): void;
  marks?: MarkTarget;
  pause?: PauseTarget;
}

export interface AlertEngineOptions {
  /** Firings kept in the history of the engine. */
  historyLimit?: number;
  /** Samples a session percentile needs before it is defined. */
  percentileMinSamples?: number;
}

type ConditionResult = "unavailable" | "warming" | boolean;

interface CompiledCondition {
  readonly cond: AlertCondition;
  readonly run: StudyRun | null;
  readonly index: number;
  readonly event: boolean;
  tracker: SessionPercentile | null;
  prev: number;
  latched: boolean;
  events: number;
  value: number;
  threshold: number;
}

interface CompiledRule {
  readonly rule: AlertRule;
  readonly signature: string;
  readonly conditions: CompiledCondition[];
  state: RuleState;
  sinceNs: number;
  cooldownUntilNs: number;
  firing: AlertFiring | null;
}

const DEFAULT_HISTORY = 500;

/** Identifier of the mark of a firing. */
export function alertMarkId(firing: AlertFiring): string {
  return `alert:${firing.id}`;
}

export class AlertEngine {
  readonly studies: StudyEngine;
  /** Firings, oldest first. Replaced on every change. */
  history: readonly AlertFiring[] = [];
  /** Bumped whenever the history or a rule state changes. */
  version = 0;

  private sinks: AlertSinks;
  private readonly historyLimit: number;
  private readonly minSamples: number;
  private rules: CompiledRule[] = [];
  private readonly trackers = new Map<string, { tracker: SessionPercentile; condition: CompiledCondition }>();
  private readonly unlisten: () => void;
  private lastNs = 0;

  constructor(studies: StudyEngine, sinks: AlertSinks = {}, options: AlertEngineOptions = {}) {
    this.studies = studies;
    this.sinks = sinks;
    this.historyLimit = options.historyLimit ?? DEFAULT_HISTORY;
    this.minSamples = options.percentileMinSamples ?? 60;
    this.unlisten = studies.listen((input, reset) => (reset ? this.restart() : input && this.evaluate(input)));
  }

  setSinks(sinks: AlertSinks): void {
    this.sinks = sinks;
  }

  /** Replaces the rules. A rule that did not change keeps its state; the others start idle. */
  setRules(rules: readonly AlertRule[]): void {
    const previous = new Map(this.rules.map((compiled) => [compiled.rule.id, compiled]));
    const next: CompiledRule[] = [];
    for (const rule of rules) {
      const signature = JSON.stringify(rule);
      const old = previous.get(rule.id);
      if (old && old.signature === signature) {
        previous.delete(rule.id);
        next.push(old);
        continue;
      }
      next.push(this.compile(rule, signature));
    }
    for (const old of previous.values()) this.drop(old);
    this.rules = next;
    this.rebuildTrackers();
    this.version++;
  }

  /** Stops listening and releases every study run. */
  dispose(): void {
    this.unlisten();
    for (const compiled of this.rules) this.drop(compiled);
    this.rules = [];
    this.trackers.clear();
  }

  status(ruleId: string): RuleStatus | undefined {
    const compiled = this.rules.find((candidate) => candidate.rule.id === ruleId);
    if (!compiled) return undefined;
    return {
      state: compiled.state,
      sinceNs: compiled.state === "pending" || compiled.state === "firing" ? compiled.sinceNs : Number.NaN,
      untilNs: compiled.state === "cooldown" ? compiled.cooldownUntilNs : Number.NaN,
      values: compiled.conditions.map((condition) => condition.value),
      thresholds: compiled.conditions.map((condition) => condition.threshold),
    };
  }

  /** The most severe state among the enabled rules that read a study: firing beats pending; null when neither. */
  studyAlert(studyId: string): { state: "firing" | "pending"; severity: AlertRule["severity"] } | null {
    const order = { warning: 0, serious: 1, critical: 2 } as const;
    let best: { state: "firing" | "pending"; severity: AlertRule["severity"] } | null = null;
    for (const compiled of this.rules) {
      if (compiled.state !== "firing" && compiled.state !== "pending") continue;
      if (!compiled.rule.conditions.some((cond) => cond.study === studyId)) continue;
      const candidate = { state: compiled.state, severity: compiled.rule.severity };
      if (
        best === null ||
        (candidate.state === "firing" && best.state === "pending") ||
        (candidate.state === best.state && order[candidate.severity] > order[best.severity])
      ) {
        best = candidate;
      }
    }
    return best;
  }

  clearHistory(): void {
    this.history = [];
    this.version++;
  }

  // ---- internals ------------------------------------------------------------------------------------------

  private compile(rule: AlertRule, signature: string): CompiledRule {
    const conditions = rule.enabled ? rule.conditions.map((cond) => this.compileCondition(cond)) : [];
    return {
      rule,
      signature,
      conditions,
      state: rule.enabled ? "idle" : "disabled",
      sinceNs: Number.NaN,
      cooldownUntilNs: Number.NEGATIVE_INFINITY,
      firing: null,
    };
  }

  private compileCondition(cond: AlertCondition): CompiledCondition {
    const def = this.studies.definition(cond.study);
    let run: StudyRun | null = null;
    let index = -1;
    let event = false;
    if (def) {
      const params: StudyParams = cond.params ?? presetParams(def, cond.preset);
      run = this.studies.acquire(cond.study, params);
      index = run.index(cond.output);
      event = def.outputs[index]?.event === true;
    }
    return {
      cond,
      run,
      index,
      event,
      tracker: null,
      prev: Number.NaN,
      latched: false,
      events: 0,
      value: Number.NaN,
      threshold: Number.NaN,
    };
  }

  private drop(compiled: CompiledRule): void {
    if (compiled.firing) this.endFiring(compiled, this.lastNs);
    for (const condition of compiled.conditions) if (condition.run) this.studies.release(condition.run);
  }

  /** One tracker per (run, output, abs), shared by every condition that compares against a percentile of it. */
  private rebuildTrackers(): void {
    const old = new Map(this.trackers);
    this.trackers.clear();
    for (const compiled of this.rules) {
      for (const condition of compiled.conditions) {
        if (condition.cond.threshold.kind !== "percentile" || !condition.run || condition.index < 0) continue;
        const key = `${condition.run.key}|${condition.cond.output}|${condition.cond.abs ? 1 : 0}`;
        let entry = this.trackers.get(key) ?? old.get(key);
        if (!entry) entry = { tracker: new SessionPercentile(this.minSamples), condition };
        this.trackers.set(key, entry);
        condition.tracker = entry.tracker;
      }
    }
  }

  private restart(): void {
    for (const compiled of this.rules) {
      if (compiled.firing) this.endFiring(compiled, this.lastNs);
      compiled.state = compiled.rule.enabled ? "idle" : "disabled";
      compiled.sinceNs = Number.NaN;
      compiled.cooldownUntilNs = Number.NEGATIVE_INFINITY;
      for (const condition of compiled.conditions) {
        condition.prev = Number.NaN;
        condition.latched = false;
        condition.events = 0;
        condition.value = Number.NaN;
        condition.threshold = Number.NaN;
      }
    }
    for (const { tracker } of this.trackers.values()) tracker.clear();
    this.version++;
  }

  private compared(condition: CompiledCondition): number {
    const run = condition.run!;
    const value = run.value(condition.index);
    return condition.cond.abs ? Math.abs(value) : value;
  }

  private evaluate(input: StudyInput): void {
    const now = input.endNs;
    this.lastNs = now;
    for (const { tracker, condition } of this.trackers.values()) {
      const run = condition.run!;
      if (run.defined(condition.index)) tracker.offer(now, this.compared(condition));
    }
    let changed = false;
    for (const compiled of this.rules) {
      if (!compiled.rule.enabled) continue;
      const before = compiled.state;
      this.step(compiled, now);
      if (compiled.state !== before) changed = true;
    }
    if (changed) this.version++;
  }

  private check(condition: CompiledCondition): ConditionResult {
    const { run, index, cond } = condition;
    if (!run || index < 0 || run.unavailable[index] !== null) return "unavailable";
    if (!run.defined(index)) {
      condition.value = Number.NaN;
      return "warming";
    }
    const value = this.compared(condition);
    condition.value = value;
    let threshold: number;
    if (cond.threshold.kind === "absolute") threshold = cond.threshold.value;
    else threshold = condition.tracker ? condition.tracker.quantile(cond.threshold.p) : Number.NaN;
    condition.threshold = threshold;
    if (threshold !== threshold) return "warming";

    // An event output is a new observation only on the quantum in which a new event completes.
    let fresh = true;
    if (condition.event) {
      const events = run.events();
      fresh = events !== condition.events;
      condition.events = events;
      if (!fresh) return false;
    }
    if (value !== value) return false;
    const prev = condition.prev;
    condition.prev = value;
    switch (cond.op) {
      case "gt":
        return value > threshold;
      case "lt":
        return value < threshold;
      case "crossUp":
        if (prev === prev && prev <= threshold && value > threshold) condition.latched = true;
        else if (value <= threshold) condition.latched = false;
        return condition.latched;
      case "crossDown":
        if (prev === prev && prev >= threshold && value < threshold) condition.latched = true;
        else if (value >= threshold) condition.latched = false;
        return condition.latched;
    }
  }

  private step(compiled: CompiledRule, now: number): void {
    const { rule } = compiled;
    let holds = rule.mode === "all";
    let warming = false;
    let available = 0;
    for (const condition of compiled.conditions) {
      const result = this.check(condition);
      if (result === "unavailable") {
        if (rule.mode === "all") holds = false;
        continue;
      }
      available++;
      if (result === "warming") {
        warming = true;
        if (rule.mode === "all") holds = false;
        continue;
      }
      if (rule.mode === "all") holds = holds && result;
      else holds = holds || result;
    }
    if (compiled.conditions.length === 0) holds = false;
    const unavailable = available === 0 || (rule.mode === "all" && available < compiled.conditions.length);

    if (compiled.firing) {
      if (holds) {
        compiled.state = "firing";
        return;
      }
      this.endFiring(compiled, now);
    }
    if (now < compiled.cooldownUntilNs) {
      compiled.state = "cooldown";
      compiled.sinceNs = Number.NaN;
      return;
    }
    if (!holds) {
      compiled.state = unavailable ? "unavailable" : warming ? "warming" : "idle";
      compiled.sinceNs = Number.NaN;
      return;
    }
    if (compiled.sinceNs !== compiled.sinceNs) compiled.sinceNs = now;
    if (now - compiled.sinceNs >= rule.sustainS * 1e9 - 1) {
      this.fire(compiled, now);
      return;
    }
    compiled.state = "pending";
  }

  private fire(compiled: CompiledRule, now: number): void {
    const { rule } = compiled;
    const feed = this.studies.source.feed;
    const firing: AlertFiring = {
      id: `${feed}:${rule.id}:${now}`,
      ruleId: rule.id,
      name: rule.name,
      nameKey: rule.nameKey,
      severity: rule.severity,
      feed,
      tsNs: now,
      sinceNs: compiled.sinceNs,
      values: compiled.conditions.map((condition) => condition.value),
      thresholds: compiled.conditions.map((condition) => condition.threshold),
      paused: rule.actions.pause && this.sinks.pause !== undefined,
    };
    compiled.firing = firing;
    compiled.state = "firing";
    compiled.cooldownUntilNs = now + rule.cooldownS * 1e9;
    const history = this.history.length >= this.historyLimit ? this.history.slice(1) : this.history.slice();
    history.push(firing);
    this.history = history;
    this.version++;
    this.sinks.fired?.(firing, rule);
    if (rule.actions.mark) this.sinks.marks?.add(this.markOf(firing, rule));
    if (rule.actions.pause) this.sinks.pause?.pause(firing);
  }

  private endFiring(compiled: CompiledRule, now: number): void {
    const firing = compiled.firing!;
    compiled.firing = null;
    const ended: AlertFiring = { ...firing, endNs: now };
    const at = this.history.lastIndexOf(firing);
    if (at >= 0) {
      const history = this.history.slice();
      history[at] = ended;
      this.history = history;
    }
    this.version++;
    if (compiled.rule.actions.mark) this.sinks.marks?.add(this.markOf(ended, compiled.rule));
    this.sinks.ended?.(ended);
  }

  private markOf(firing: AlertFiring, rule: AlertRule): TimeMark {
    return {
      id: alertMarkId(firing),
      kind: "alert",
      feed: firing.feed,
      tsNs: firing.tsNs,
      endNs: firing.endNs,
      severity: firing.severity,
      label: rule.name,
      labelKey: rule.nameKey,
    };
  }
}
