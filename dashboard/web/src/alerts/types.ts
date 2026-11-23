// Alert rules: conditions on the outputs of studies, how long they must hold, what happens when they fire.

import type { MessageKey } from "../i18n";
import type { AlertSeverity, StudyParams } from "../studies/types";

export type { AlertSeverity } from "../studies/types";

/**
 * Comparison of a condition.
 *   gt, lt          the value is above (below) the threshold;
 *   crossUp         the value went from at or below the threshold to above it, and is still above: the
 *                   condition starts at the crossing and lasts while the value stays above, so a value that is
 *                   already above when the study becomes defined does not count until it has come back down;
 *   crossDown       the mirror image.
 */
export type AlertOp = "gt" | "lt" | "crossUp" | "crossDown";

export const ALERT_OPS: readonly AlertOp[] = ["gt", "lt", "crossUp", "crossDown"];

/** Absolute threshold, or a percentile (0 to 100) of the session's own values of the output. */
export type AlertThreshold = { kind: "absolute"; value: number } | { kind: "percentile"; p: number };

export interface AlertCondition {
  study: string;
  /** Preset of the study; its default preset when absent. Ignored when `params` is given. */
  preset?: string;
  params?: StudyParams;
  output: string;
  /** Compare the absolute value of the output. */
  abs: boolean;
  op: AlertOp;
  threshold: AlertThreshold;
}

export interface AlertActions {
  /** Add the firing to the bell. The history keeps every firing whatever this says. */
  notify: boolean;
  /** Put a mark on the time axes. */
  mark: boolean;
  /** Pause the source, once per firing. */
  pause: boolean;
}

export interface AlertRule {
  id: string;
  /** Name typed by the user; wins over `nameKey`. */
  name?: string;
  nameKey?: MessageKey;
  /** `all`: every condition must hold; `any`: one is enough. */
  mode: "all" | "any";
  conditions: AlertCondition[];
  /** Seconds of simulated time the combination must hold before the rule fires. */
  sustainS: number;
  /** Seconds of simulated time after a firing during which the rule cannot fire again. */
  cooldownS: number;
  severity: AlertSeverity;
  actions: AlertActions;
  enabled: boolean;
  /** Comes with the application (a default of a study); false for rules the user created. */
  builtin: boolean;
  /** The thresholds are published figures (false for heuristics and session percentiles). */
  published: boolean;
}

/** One firing of a rule, as the history keeps it. */
export interface AlertFiring {
  /** Unique within the session. */
  id: string;
  ruleId: string;
  name?: string;
  nameKey?: MessageKey;
  severity: AlertSeverity;
  feed: number;
  /** Session time of the firing (end of the quantum), ns. */
  tsNs: number;
  /** When the combination started to hold, ns. */
  sinceNs: number;
  /** When it stopped holding; absent while the rule is still firing. */
  endNs?: number;
  /** Value compared and threshold of each condition at the firing (NaN where a condition did not hold). */
  values: number[];
  thresholds: number[];
  paused: boolean;
}

/** Where a rule stands. */
export type RuleState = "disabled" | "unavailable" | "warming" | "idle" | "pending" | "firing" | "cooldown";

export interface RuleStatus {
  state: RuleState;
  /** Start of the pending span or of the firing, ns; NaN otherwise. */
  sinceNs: number;
  /** End of the cool-down, ns; NaN outside it. */
  untilNs: number;
  /** Current compared value and threshold of each condition (NaN while undefined). */
  values: number[];
  thresholds: number[];
}
