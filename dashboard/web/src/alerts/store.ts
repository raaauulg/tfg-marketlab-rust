// What the interface reads about alerts: the firings of the session (history and bell) and the rules.

import { create } from "zustand";
import { defaultRules } from "./defaults";
import { loadRules, resetRules, saveRules } from "./storage";
import type { AlertFiring, AlertRule } from "./types";

/** Firings kept for the history panel. */
export const ALERT_LOG_LIMIT = 500;

interface AlertLogState {
  /** Newest last. */
  firings: readonly AlertFiring[];
  /** Firings of rules that notify, not yet seen in the bell. */
  unread: number;
  add(firing: AlertFiring, notify: boolean): void;
  /** Replaces a firing (its end arrived). */
  update(firing: AlertFiring): void;
  markRead(): void;
  clear(): void;
}

export const useAlertLog = create<AlertLogState>((set) => ({
  firings: [],
  unread: 0,
  add(firing, notify) {
    set((state) => ({
      firings: [...state.firings, firing].slice(-ALERT_LOG_LIMIT),
      unread: state.unread + (notify ? 1 : 0),
    }));
  },
  update(firing) {
    set((state) => {
      const at = state.firings.findLastIndex((other) => other.id === firing.id);
      if (at < 0) return {};
      const firings = state.firings.slice();
      firings[at] = firing;
      return { firings };
    });
  },
  markRead() {
    set({ unread: 0 });
  },
  clear() {
    set({ firings: [], unread: 0 });
  },
}));

interface AlertRulesState {
  rules: readonly AlertRule[];
  /** Replaces one rule (matched by id) or adds it. */
  put(rule: AlertRule): void;
  remove(id: string): void;
  setAll(rules: readonly AlertRule[]): void;
  /** Back to the defaults; forgets what was stored. */
  reset(): void;
}

function initialRules(): AlertRule[] {
  try {
    return loadRules();
  } catch {
    return defaultRules();
  }
}

export const useAlertRules = create<AlertRulesState>((set, get) => ({
  rules: initialRules(),
  put(rule) {
    const rules = get().rules.slice();
    const at = rules.findIndex((other) => other.id === rule.id);
    if (at >= 0) rules[at] = rule;
    else rules.push(rule);
    saveRules(rules);
    set({ rules });
  },
  remove(id) {
    const rules = get().rules.filter((rule) => rule.id !== id || rule.builtin);
    saveRules(rules);
    set({ rules });
  },
  setAll(rules) {
    saveRules(rules);
    set({ rules: rules.slice() });
  },
  reset() {
    set({ rules: resetRules() });
  },
}));

/** A fresh identifier for a rule the user creates. */
export function newRuleId(): string {
  return `user-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}
