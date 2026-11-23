// How the interface writes the values of studies: decimals from the output, unit from the dictionary.

import type { Formatters, MessageKey, Translate } from "../../i18n";
import type { AlertSeverity, StudyOutputDef, StudyUnit } from "../types";

const UNIT_KEYS: Record<StudyUnit, MessageKey | null> = {
  ratio: null,
  z: "study.unit.z",
  bp: "study.unit.bp",
  bpSqrtS: "study.unit.bpSqrtS",
  quote: "study.unit.quote",
  base: "study.unit.base",
  seconds: "study.unit.seconds",
  perTrade: "study.unit.perTrade",
};

/** Unit label of an output; undefined for dimensionless outputs. */
export function unitLabel(t: Translate, unit: StudyUnit): string | undefined {
  const key = UNIT_KEYS[unit];
  return key ? t(key) : undefined;
}

/** A value with the decimals of its output; large notionals are written compactly. */
export function valueText(fmt: Formatters, output: StudyOutputDef, value: number): string {
  if (!Number.isFinite(value)) return "–";
  if (output.unit === "quote" && Math.abs(value) >= 1e6) return fmt.compact(value, 3);
  return fmt.fixed(value, output.decimals);
}

/** A signed change, with a plus sign for rises. */
export function deltaText(fmt: Formatters, output: StudyOutputDef, value: number): string {
  if (!Number.isFinite(value)) return "–";
  const text = valueText(fmt, output, value);
  return value > 0 && text !== valueText(fmt, output, 0) ? `+${text}` : text;
}

/** The label of an output, with its unit in brackets when it has one. */
export function outputLabel(t: Translate, output: StudyOutputDef): string {
  const unit = unitLabel(t, output.unit);
  return unit ? `${t(output.label)} (${unit})` : t(output.label);
}

export const SEVERITY_KEYS: Record<AlertSeverity, MessageKey> = {
  warning: "alert.severity.warning",
  serious: "alert.severity.serious",
  critical: "alert.severity.critical",
};
