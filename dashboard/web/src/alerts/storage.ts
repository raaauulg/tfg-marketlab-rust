// The user's rules, kept in the browser's local storage.
//
// What is stored is the whole list: the built-in rules as the user left them (enabled or not, thresholds
// edited) and the rules the user created. On load the list is merged with the current defaults: a built-in
// rule the application no longer has is dropped, a new one is added. Storage may be missing or full (private
// mode, a quota) and what is stored may be damaged: every access is guarded, anything that does not parse is
// ignored, and the defaults are used.

import { defaultRules } from "./defaults";
import { ALERT_OPS, type AlertCondition, type AlertRule, type AlertSeverity, type AlertThreshold } from "./types";

export const RULES_STORAGE_KEY = "marketlab.alerts.rules.v1";

/** The subset of `Storage` the module uses. */
export interface RuleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): RuleStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

const SEVERITIES: readonly AlertSeverity[] = ["warning", "serious", "critical"];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function parseThreshold(value: unknown): AlertThreshold | null {
  if (!isObject(value)) return null;
  if (value.kind === "absolute" && isFiniteNumber(value.value)) return { kind: "absolute", value: value.value };
  if (value.kind === "percentile" && isFiniteNumber(value.p) && value.p >= 0 && value.p <= 100) {
    return { kind: "percentile", p: value.p };
  }
  return null;
}

function parseCondition(value: unknown): AlertCondition | null {
  if (!isObject(value)) return null;
  const threshold = parseThreshold(value.threshold);
  if (typeof value.study !== "string" || typeof value.output !== "string" || !threshold) return null;
  if (typeof value.op !== "string" || !(ALERT_OPS as readonly string[]).includes(value.op)) return null;
  const condition: AlertCondition = {
    study: value.study,
    output: value.output,
    abs: value.abs === true,
    op: value.op as AlertCondition["op"],
    threshold,
  };
  if (typeof value.preset === "string") condition.preset = value.preset;
  if (isObject(value.params)) {
    const params: Record<string, number> = {};
    for (const [name, x] of Object.entries(value.params)) if (isFiniteNumber(x)) params[name] = x;
    condition.params = params;
  }
  return condition;
}

/** A rule read back from storage, or null when it is not one. */
export function parseRule(value: unknown): AlertRule | null {
  if (!isObject(value) || typeof value.id !== "string" || value.id === "") return null;
  if (value.mode !== "all" && value.mode !== "any") return null;
  if (!Array.isArray(value.conditions)) return null;
  const conditions = value.conditions.map(parseCondition);
  if (conditions.length === 0 || conditions.some((condition) => condition === null)) return null;
  if (!isFiniteNumber(value.sustainS) || value.sustainS < 0 || !isFiniteNumber(value.cooldownS) || value.cooldownS < 0) return null;
  if (typeof value.severity !== "string" || !(SEVERITIES as readonly string[]).includes(value.severity)) return null;
  const actions = isObject(value.actions) ? value.actions : {};
  const rule: AlertRule = {
    id: value.id,
    mode: value.mode,
    conditions: conditions as AlertCondition[],
    sustainS: value.sustainS,
    cooldownS: value.cooldownS,
    severity: value.severity as AlertSeverity,
    actions: { notify: actions.notify !== false, mark: actions.mark !== false, pause: actions.pause === true },
    enabled: value.enabled === true,
    builtin: value.builtin === true,
    published: value.published === true,
  };
  if (typeof value.name === "string" && value.name.trim() !== "") rule.name = value.name;
  if (typeof value.nameKey === "string") rule.nameKey = value.nameKey as AlertRule["nameKey"];
  return rule;
}

/** Merges stored rules with the defaults (see the comment at the top). */
export function mergeWithDefaults(stored: readonly AlertRule[], defaults: readonly AlertRule[] = defaultRules()): AlertRule[] {
  const builtin = new Map(defaults.map((rule) => [rule.id, rule]));
  const seen = new Set<string>();
  const out: AlertRule[] = [];
  for (const rule of stored) {
    if (seen.has(rule.id)) continue;
    const original = builtin.get(rule.id);
    if (rule.builtin && !original) continue;
    seen.add(rule.id);
    // A built-in rule keeps its name key and its published flag from the application.
    out.push(original ? { ...rule, builtin: true, nameKey: original.nameKey, published: rule.published && original.published } : rule);
  }
  for (const rule of defaults) if (!seen.has(rule.id)) out.push(rule);
  return out;
}

export function loadRules(storage: RuleStorage | null = browserStorage(), defaults: readonly AlertRule[] = defaultRules()): AlertRule[] {
  let stored: AlertRule[] = [];
  try {
    const text = storage?.getItem(RULES_STORAGE_KEY);
    if (text) {
      const parsed: unknown = JSON.parse(text);
      const list = isObject(parsed) && Array.isArray(parsed.rules) ? parsed.rules : [];
      stored = list.map(parseRule).filter((rule): rule is AlertRule => rule !== null);
    }
  } catch {
    stored = [];
  }
  return mergeWithDefaults(stored, defaults);
}

/** Saves the rules; false when storage is not available. */
export function saveRules(rules: readonly AlertRule[], storage: RuleStorage | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(RULES_STORAGE_KEY, JSON.stringify({ rules }));
    return true;
  } catch {
    return false;
  }
}

/** Forgets the stored rules: the defaults are used again. */
export function resetRules(storage: RuleStorage | null = browserStorage()): AlertRule[] {
  try {
    storage?.removeItem(RULES_STORAGE_KEY);
  } catch {
    // Nothing to do: the defaults are returned anyway.
  }
  return defaultRules();
}
