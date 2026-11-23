import { describe, expect, it } from "vitest";
import { StudyEngine } from "../studies/engine";
import { STUDIES } from "../studies/registry";
import { recordSession } from "../studies/testing/session";
import { presetParams } from "../studies/types";
import { defaultRules, T2_RULE } from "./defaults";
import { AlertEngine } from "./engine";
import { loadRules, mergeWithDefaults, parseRule, RULES_STORAGE_KEY, resetRules, saveRules, type RuleStorage } from "./storage";
import type { AlertRule } from "./types";

class MemoryStorage implements RuleStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

class BrokenStorage implements RuleStorage {
  getItem(): string | null {
    throw new Error("denied");
  }
  setItem(): void {
    throw new Error("quota");
  }
  removeItem(): void {
    throw new Error("denied");
  }
}

const threshold = (rule: AlertRule | undefined, i = 0) => rule?.conditions[i].threshold;

describe("default rules", () => {
  const rules = defaultRules();
  const byId = new Map(rules.map((rule) => [rule.id, rule]));

  it("use the published thresholds", () => {
    expect(byId.get("t2")?.conditions.map((c) => [c.study, c.preset, c.output, c.abs, c.op, c.threshold])).toEqual([
      ["vpin", "study", "vpin", false, "gt", { kind: "absolute", value: 0.42836 }],
      ["ti", "w5", "ti", true, "gt", { kind: "absolute", value: 0.7 }],
    ]);
    expect(threshold(byId.get("imb1"))).toEqual({ kind: "absolute", value: 0.8 });
    expect(byId.get("imb1")?.conditions[0].abs).toBe(true);
    expect(threshold(byId.get("mid-v"))).toEqual({ kind: "absolute", value: 1.2 });
    expect(threshold(byId.get("mid-v-critical"))).toEqual({ kind: "absolute", value: 5 });
    expect(threshold(byId.get("vpin-study"))).toEqual({ kind: "absolute", value: 0.42836 });
    expect(threshold(byId.get("ofi-z"))).toEqual({ kind: "absolute", value: 4 });
    for (const id of ["t2", "imb1", "mid-v", "vpin-study", "ofi-z"]) expect(byId.get(id)?.published, id).toBe(true);
    // Where there is no published figure, a percentile of the session.
    expect(threshold(byId.get("otr-proxy"))).toEqual({ kind: "percentile", p: 95 });
    expect(byId.get("otr-proxy")?.published).toBe(false);
  });

  it("have unique ids and read outputs and presets that exist", () => {
    expect(new Set(rules.map((rule) => rule.id)).size).toBe(rules.length);
    for (const rule of rules) {
      expect(rule.builtin).toBe(true);
      for (const condition of rule.conditions) {
        const def = STUDIES.get(condition.study);
        expect(def, `${rule.id}: ${condition.study}`).toBeDefined();
        expect(def!.outputs.some((output) => output.id === condition.output), `${rule.id}: ${condition.output}`).toBe(true);
        expect(def!.presets.some((preset) => preset.id === condition.preset), `${rule.id}: ${condition.preset}`).toBe(true);
      }
    }
    expect(rules[0].id).toBe(T2_RULE.id);
  });

  it("run on a whole session of the test market without firing during warm-up", () => {
    const session = recordSession({ seed: 77, quanta: 6000, largeOrderRate: 0.02 });
    const studies = new StudyEngine(session.source, STUDIES);
    const alerts = new AlertEngine(studies);
    const rules = defaultRules().map((rule) => ({ ...rule, enabled: true }));
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    alerts.setRules(rules);
    // Listening after the alert engine: at the end of each quantum, every firing of that quantum must read
    // only defined outputs.
    let checked = 0;
    const undefinedAtFiring: string[] = [];
    studies.listen((input) => {
      if (!input) return;
      for (const firing of alerts.history) {
        if (firing.tsNs !== input.endNs) continue;
        for (const condition of byId.get(firing.ruleId)!.conditions) {
          const run = studies.find(condition.study, presetParams(STUDIES.get(condition.study)!, condition.preset))!;
          checked++;
          if (!run.defined(run.index(condition.output))) undefinedAtFiring.push(`${firing.ruleId}@${input.endNs}`);
        }
      }
    });
    for (const input of session.inputs) studies.push(input);
    expect(checked).toBeGreaterThan(5);
    expect(undefinedAtFiring).toEqual([]);
    expect(new Set(alerts.history.map((f) => f.ruleId)).size).toBeGreaterThanOrEqual(3);
    // OFI of the study preset warms up for 1800 s, longer than this session: it cannot have fired.
    expect(alerts.history.some((f) => f.ruleId === "ofi-z")).toBe(false);
    expect(alerts.status("ofi-z")?.state).toBe("warming");
    alerts.dispose();
    expect(studies.runs.length).toBe(0);
  });
});

describe("rule storage", () => {
  it("round-trips the rules, user rules and edited built-ins included", () => {
    const storage = new MemoryStorage();
    const rules = defaultRules();
    rules[1] = { ...rules[1], enabled: !rules[1].enabled, sustainS: 7 };
    const mine: AlertRule = { ...structuredClone(T2_RULE), id: "user-1", name: "Mine", nameKey: undefined, builtin: false, published: false };
    delete mine.nameKey;
    rules.push(mine);
    expect(saveRules(rules, storage)).toBe(true);
    const back = loadRules(storage);
    expect(back).toEqual(rules);
  });

  it("merges with the defaults: drops built-ins that no longer exist, adds new ones", () => {
    const defaults = defaultRules();
    const stale: AlertRule = { ...defaults[0], id: "gone", builtin: true };
    const merged = mergeWithDefaults([stale, { ...defaults[2], enabled: false }], defaults);
    expect(merged.some((rule) => rule.id === "gone")).toBe(false);
    expect(merged.length).toBe(defaults.length);
    expect(merged[0].id).toBe(defaults[2].id);
    expect(merged[0].enabled).toBe(false);
  });

  it("ignores damaged entries and damaged text", () => {
    const storage = new MemoryStorage();
    storage.setItem(RULES_STORAGE_KEY, "{not json");
    expect(loadRules(storage)).toEqual(defaultRules());
    const good = { ...structuredClone(T2_RULE), id: "user-2", builtin: false };
    storage.setItem(
      RULES_STORAGE_KEY,
      JSON.stringify({ rules: [{ id: "x" }, { ...good, severity: "nope" }, { ...good, conditions: [{ study: "vpin" }] }, good] }),
    );
    const loaded = loadRules(storage);
    expect(loaded.filter((rule) => !rule.builtin).map((rule) => rule.id)).toEqual(["user-2"]);
    expect(parseRule(null)).toBeNull();
    expect(parseRule({ ...good, sustainS: -1 })).toBeNull();
    expect(parseRule({ ...good, conditions: [{ ...good.conditions[0], threshold: { kind: "percentile", p: 120 } }] })).toBeNull();
  });

  it("works without storage or with storage that throws", () => {
    expect(loadRules(new BrokenStorage())).toEqual(defaultRules());
    expect(saveRules(defaultRules(), new BrokenStorage())).toBe(false);
    expect(saveRules(defaultRules(), null)).toBe(false);
    expect(resetRules(new BrokenStorage())).toEqual(defaultRules());
    const storage = new MemoryStorage();
    saveRules([], storage);
    resetRules(storage);
    expect(storage.items.size).toBe(0);
  });
});
