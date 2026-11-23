// Editor of one alert rule: when (conditions on study outputs, how they combine, how long they must hold)
// and then (bell, mark, pause), with a cool-down.

import { useState, type ReactElement } from "react";
import type { AlertCondition, AlertOp, AlertRule, AlertSeverity } from "../../alerts/types";
import { ALERT_OPS } from "../../alerts/types";
import { useI18n, type MessageKey } from "../../i18n";
import { STUDIES } from "../../studies/registry";
import { SEVERITY_KEYS } from "../../studies/ui/format";
import { Button, Field, Segmented, Select, TextField } from "../../ui";

const OP_KEYS: Record<AlertOp, MessageKey> = {
  gt: "alert.op.gt",
  lt: "alert.op.lt",
  crossUp: "alert.op.crossUp",
  crossDown: "alert.op.crossDown",
};

const SEVERITIES: readonly AlertSeverity[] = ["warning", "serious", "critical"];

/** A number typed in either language: a comma or a point as decimal separator. */
function parseNumber(text: string): number {
  const value = Number(text.replace(/\s| /g, "").replace(",", "."));
  return Number.isFinite(value) ? value : Number.NaN;
}

function numberText(value: number, lang: string): string {
  const text = String(value);
  return lang === "es" ? text.replace(".", ",") : text;
}

function ConditionRow({
  condition,
  onChange,
  onRemove,
  removable,
}: {
  condition: AlertCondition;
  onChange(condition: AlertCondition): void;
  onRemove(): void;
  removable: boolean;
}): ReactElement {
  const { t, lang } = useI18n();
  const def = STUDIES.get(condition.study) ?? [...STUDIES.values()][0];
  const [text, setText] = useState(() =>
    numberText(condition.threshold.kind === "absolute" ? condition.threshold.value : condition.threshold.p, lang),
  );
  const setThreshold = (kind: "absolute" | "percentile", raw: string) => {
    setText(raw);
    const value = parseNumber(raw);
    if (!Number.isFinite(value)) return;
    onChange({ ...condition, threshold: kind === "absolute" ? { kind, value } : { kind, p: Math.min(100, Math.max(0, value)) } });
  };
  return (
    <div className="ml-rule-editor__condition" data-testid="rule-condition">
      <Select<string>
        label={t("alert.editor.study")}
        value={def.id}
        options={[...STUDIES.values()].map((option) => ({ value: option.id, label: t(option.title) }))}
        onChange={(study) => {
          const next = STUDIES.get(study)!;
          onChange({ ...condition, study, preset: next.presets[0]?.id, output: next.outputs[0].id, params: undefined });
        }}
      />
      {def.presets.length > 1 && (
        <Select<string>
          label={t("study.panel.preset")}
          value={condition.preset ?? def.presets[0].id}
          options={def.presets.map((option) => ({ value: option.id, label: t(option.label) }))}
          onChange={(preset) => onChange({ ...condition, preset, params: undefined })}
        />
      )}
      <Select<string>
        label={t("alert.editor.output")}
        value={condition.output}
        options={def.outputs.map((option) => ({ value: option.id, label: t(option.label) }))}
        onChange={(output) => onChange({ ...condition, output })}
      />
      <label className="ml-check">
        <input type="checkbox" checked={condition.abs} onChange={(event) => onChange({ ...condition, abs: event.target.checked })} />
        <span>{t("alert.editor.abs")}</span>
      </label>
      <Select<AlertOp>
        label={t("alert.editor.op")}
        value={condition.op}
        options={ALERT_OPS.map((op) => ({ value: op, label: t(OP_KEYS[op]) }))}
        onChange={(op) => onChange({ ...condition, op })}
      />
      <Segmented<"absolute" | "percentile">
        label={t("alert.editor.thresholdKind")}
        value={condition.threshold.kind}
        options={[
          { value: "absolute", label: t("alert.editor.absolute") },
          { value: "percentile", label: t("alert.editor.percentile") },
        ]}
        onChange={(kind) => setThreshold(kind, kind === "percentile" ? "95" : text)}
      />
      <TextField
        label={condition.threshold.kind === "absolute" ? t("alert.editor.value") : t("alert.editor.p")}
        value={text}
        onChange={(raw) => setThreshold(condition.threshold.kind, raw)}
        width="sm"
        testId="rule-threshold"
      />
      {removable && <Button label={t("alert.editor.removeCondition")} onClick={onRemove}>{t("alert.editor.remove")}</Button>}
    </div>
  );
}

export function RuleEditor({ initial, onSave, onCancel }: { initial: AlertRule; onSave(rule: AlertRule): void; onCancel(): void }): ReactElement {
  const { t, lang } = useI18n();
  const [rule, setRule] = useState<AlertRule>(() => structuredClone(initial));
  const [sustain, setSustain] = useState(() => numberText(initial.sustainS, lang));
  const [cooldown, setCooldown] = useState(() => numberText(initial.cooldownS, lang));
  const sustainS = parseNumber(sustain);
  const cooldownS = parseNumber(cooldown);
  const thresholdsOk = rule.conditions.every((condition) =>
    condition.threshold.kind === "absolute" ? Number.isFinite(condition.threshold.value) : Number.isFinite(condition.threshold.p),
  );
  const valid = sustainS >= 0 && cooldownS >= 0 && rule.conditions.length > 0 && thresholdsOk;
  const name = rule.name ?? (rule.nameKey ? t(rule.nameKey) : "");
  const first = [...STUDIES.values()][0];

  return (
    <div className="ml-rule-editor" data-testid="rule-editor">
      <div className="ml-rule-editor__row">
        <Field label={t("alert.editor.name")}>
          <TextField label={t("alert.editor.name")} value={name} onChange={(value) => setRule({ ...rule, name: value, nameKey: undefined })} width="lg" />
        </Field>
        <Field label={t("alert.editor.mode")}>
          <Segmented<"all" | "any">
            label={t("alert.editor.mode")}
            value={rule.mode}
            options={[
              { value: "all", label: t("alert.editor.all") },
              { value: "any", label: t("alert.editor.any") },
            ]}
            onChange={(mode) => setRule({ ...rule, mode })}
          />
        </Field>
      </div>
      {rule.conditions.map((condition, i) => (
        <ConditionRow
          key={i}
          condition={condition}
          removable={rule.conditions.length > 1}
          onChange={(next) => setRule({ ...rule, conditions: rule.conditions.map((other, j) => (j === i ? next : other)) })}
          onRemove={() => setRule({ ...rule, conditions: rule.conditions.filter((_, j) => j !== i) })}
        />
      ))}
      <div className="ml-rule-editor__row">
        <Button
          label={t("alert.editor.addCondition")}
          onClick={() =>
            setRule({
              ...rule,
              conditions: [
                ...rule.conditions,
                { study: first.id, preset: first.presets[0]?.id, output: first.outputs[0].id, abs: false, op: "gt", threshold: { kind: "absolute", value: 0 } },
              ],
            })
          }
        >
          {t("alert.editor.addCondition")}
        </Button>
      </div>
      <div className="ml-rule-editor__row">
        <Field label={t("alert.editor.sustain")}>
          <TextField label={t("alert.editor.sustain")} value={sustain} onChange={setSustain} width="sm" />
        </Field>
        <Field label={t("alert.editor.cooldown")}>
          <TextField label={t("alert.editor.cooldown")} value={cooldown} onChange={setCooldown} width="sm" />
        </Field>
        <Field label={t("alert.editor.severity")}>
          <Select<AlertSeverity>
            label={t("alert.editor.severity")}
            value={rule.severity}
            options={SEVERITIES.map((severity) => ({ value: severity, label: t(SEVERITY_KEYS[severity]) }))}
            onChange={(severity) => setRule({ ...rule, severity })}
          />
        </Field>
        {(["notify", "mark", "pause"] as const).map((action) => (
          <label className="ml-check" key={action}>
            <input
              type="checkbox"
              checked={rule.actions[action]}
              onChange={(event) => setRule({ ...rule, actions: { ...rule.actions, [action]: event.target.checked } })}
            />
            <span>{t(`alert.action.${action}`)}</span>
          </label>
        ))}
      </div>
      <div className="ml-rule-editor__row">
        <Button label={t("alert.editor.save")} disabled={!valid} onClick={() =>
            onSave({
              ...rule,
              sustainS,
              cooldownS,
              // Edited thresholds are the user's: they are no longer the published figures.
              published: initial.published && JSON.stringify(rule.conditions) === JSON.stringify(initial.conditions),
            })
          } testId="rule-save">
          {t("alert.editor.save")}
        </Button>
        <Button label={t("alert.editor.cancel")} onClick={onCancel}>
          {t("alert.editor.cancel")}
        </Button>
        {!valid && <span className="ml-rule-editor__error">{t("alert.editor.invalid")}</span>}
      </div>
    </div>
  );
}
