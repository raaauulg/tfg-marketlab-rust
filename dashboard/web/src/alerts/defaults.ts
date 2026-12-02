// The rules that come with the application: the default alerts declared by each study, plus the composite
// condition of strategy T2.
//
// Published thresholds where they exist (VPIN 0.42836 and |TI 5 s| 0.7 of T2, |imb1| 0.8 of T5, |z OFI 1 s| 4
// of T3, |mid − V| 1.2 bp of criterion A8 and the 5 bp no window may reach); a percentile of the session's own
// values where they do not. The figures behind each choice are in the comments of the studies.

import { STUDIES } from "../studies/registry";
import type { StudyDefinition } from "../studies/types";
import { VPIN_T2_THRESHOLD } from "../studies/vpin";
import type { AlertRule } from "./types";

/** |TI 5 s| above which, together with VPIN above its threshold, strategy T2 enters. */
export const TI_T2_THRESHOLD = 0.7;

/** The composite rule of T2. It needs the study preset of VPIN, so it cannot fire before that is defined. */
export const T2_RULE: AlertRule = {
  id: "t2",
  nameKey: "alert.rule.t2",
  mode: "all",
  conditions: [
    { study: "vpin", preset: "study", output: "vpin", abs: false, op: "gt", threshold: { kind: "absolute", value: VPIN_T2_THRESHOLD } },
    { study: "ti", preset: "w5", output: "ti", abs: true, op: "gt", threshold: { kind: "absolute", value: TI_T2_THRESHOLD } },
  ],
  sustainS: 0,
  cooldownS: 30,
  severity: "serious",
  actions: { notify: true, mark: true, pause: false },
  enabled: true,
  builtin: true,
  published: true,
};

/** The default rules of one study, as rules of the alert engine. */
export function studyRules(def: StudyDefinition): AlertRule[] {
  return def.alerts.map((alert) => ({
    id: alert.id,
    nameKey: alert.name,
    mode: alert.mode,
    conditions: alert.conditions.map((condition) => ({
      study: def.id,
      preset: condition.preset ?? def.presets[0]?.id,
      output: condition.output,
      abs: condition.abs,
      op: condition.op,
      threshold: { ...condition.threshold },
    })),
    sustainS: alert.sustainS,
    cooldownS: alert.cooldownS,
    severity: alert.severity,
    actions: { notify: true, mark: true, pause: false },
    enabled: alert.enabled,
    builtin: true,
    published: alert.published,
  }));
}

/** Every built-in rule, in the order of the studies, the composite T2 rule first. */
export function defaultRules(studies: ReadonlyMap<string, StudyDefinition> = STUDIES): AlertRule[] {
  const rules: AlertRule[] = [structuredClone(T2_RULE)];
  for (const def of studies.values()) rules.push(...studyRules(def));
  return rules;
}
