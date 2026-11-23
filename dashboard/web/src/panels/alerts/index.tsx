// Alerts: the history of the firings of the session and the rules, with their state and an editor.

import { useRef, useState, type ReactElement } from "react";
import { useAlertLog, useAlertRules, newRuleId } from "../../alerts/store";
import type { AlertFiring, AlertRule, RuleState } from "../../alerts/types";
import { useI18n, type Formatters, type MessageKey } from "../../i18n";
import { STUDIES } from "../../studies/registry";
import { SEVERITY_KEYS, valueText } from "../../studies/ui/format";
import { startFollowing, useLiveStudies, useTick } from "../../studies/ui/hooks";
import { StatusIcon } from "../../studies/ui/icons";
import "../../studies/ui/studies.css";
import { Button, Segmented } from "../../ui";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";
import { RuleEditor } from "./RuleEditor";

const STATE_KEYS: Record<RuleState, MessageKey> = {
  disabled: "alert.state.disabled",
  unavailable: "alert.state.unavailable",
  warming: "alert.state.warming",
  idle: "alert.state.idle",
  pending: "alert.state.pending",
  firing: "alert.state.firing",
  cooldown: "alert.state.cooldown",
};

function ruleName(t: (key: MessageKey) => string, rule: { name?: string; nameKey?: MessageKey; id: string }): string {
  return rule.name ?? (rule.nameKey ? t(rule.nameKey) : rule.id);
}

/** "VPIN 0,452 > 0,428 · |TI| 0,91 > 0,70": what each condition compared at the firing. */
function comparison(t: (key: MessageKey) => string, fmt: Formatters, rule: AlertRule | undefined, firing: AlertFiring): string {
  if (!rule) return "";
  return rule.conditions
    .map((condition, i) => {
      const def = STUDIES.get(condition.study);
      const output = def?.outputs.find((candidate) => candidate.id === condition.output);
      if (!def || !output) return "";
      const value = firing.values[i];
      const threshold = firing.thresholds[i];
      const op = condition.op === "lt" || condition.op === "crossDown" ? "<" : ">";
      const name = condition.abs ? `|${t(output.label)}|` : t(output.label);
      return `${name} ${valueText(fmt, output, value)} ${op} ${valueText(fmt, output, threshold)}`;
    })
    .filter((text) => text !== "")
    .join(" · ");
}

function History(): ReactElement {
  const { t, fmt } = useI18n();
  const firings = useAlertLog((state) => state.firings);
  const rules = useAlertRules((state) => state.rules);
  const byId = new Map(rules.map((rule) => [rule.id, rule]));
  if (firings.length === 0) return <p className="ml-alerts__empty">{t("alert.history.empty")}</p>;
  return (
    <table className="ml-alerts__table ml-alerts__table--history" data-testid="alert-history">
      {/* A narrow panel may put a heading on two lines; the cells below wrap the same way. */}
      <thead data-multiline>
        <tr>
          <th>{t("alert.history.time")}</th>
          <th>{t("alert.history.severity")}</th>
          <th>{t("alert.history.rule")}</th>
          <th>{t("alert.history.values")}</th>
          <th>{t("alert.history.duration")}</th>
        </tr>
      </thead>
      <tbody>
        {[...firings].reverse().map((firing) => (
          <tr key={firing.id}>
            <td className="ml-num">{fmt.clock(firing.tsNs)}</td>
            <td>
              <span className="ml-alerts__severity">
                <StatusIcon kind={firing.severity} />
                {t(SEVERITY_KEYS[firing.severity])}
              </span>
            </td>
            <td className="ml-alerts__wrap" data-multiline="">
              {ruleName(t, firing)}
              {firing.paused && <span className="ml-alerts__tag">{t("alert.history.paused")}</span>}
            </td>
            <td className="ml-num ml-alerts__wrap" data-multiline="">{comparison(t, fmt, byId.get(firing.ruleId), firing)}</td>
            <td className="ml-num">
              {firing.endNs === undefined ? t("alert.history.ongoing") : t("time.seconds", { n: fmt.fixed((firing.endNs - firing.tsNs) / 1e9, 1) })}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Rules({ onEdit }: { onEdit(rule: AlertRule): void }): ReactElement {
  const { t } = useI18n();
  useTick(500);
  const live = useLiveStudies();
  const rules = useAlertRules((state) => state.rules);
  const put = useAlertRules((state) => state.put);
  const remove = useAlertRules((state) => state.remove);
  const reset = useAlertRules((state) => state.reset);
  return (
    <>
      <table className="ml-alerts__table ml-alerts__table--rules" data-testid="alert-rules">
        <thead>
          <tr>
            <th>{t("alert.rules.on")}</th>
            <th>{t("alert.history.rule")}</th>
            <th>{t("alert.rules.state")}</th>
            <th>{t("alert.rules.source")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rules.map((rule) => {
            const status = live?.alerts.status(rule.id);
            const state: RuleState = status?.state ?? (rule.enabled ? "idle" : "disabled");
            return (
              <tr key={rule.id}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={t("alert.rules.on")}
                    checked={rule.enabled}
                    onChange={(event) => put({ ...rule, enabled: event.target.checked })}
                  />
                </td>
                <td className="ml-alerts__wrap" data-multiline="">{ruleName(t, rule)}</td>
                <td>
                  <span className="ml-alerts__severity">
                    {state === "firing" && <StatusIcon kind={rule.severity} />}
                    {state === "pending" && <StatusIcon kind="pending" />}
                    {t(STATE_KEYS[state])}
                  </span>
                </td>
                <td className="ml-alerts__source">{t(rule.published ? "alert.rules.published" : "alert.rules.heuristic")}</td>
                <td>
                  {/* The buttons sit in a box of their own: a flex cell would leave the grid of the table. */}
                  <div className="ml-alerts__actions">
                    <Button label={t("alert.rules.edit")} onClick={() => onEdit(rule)}>
                      {t("alert.rules.edit")}
                    </Button>
                    {!rule.builtin && (
                      <Button label={t("alert.rules.delete")} onClick={() => remove(rule.id)}>
                        {t("alert.rules.delete")}
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {/* Below the rules rather than in the header, which keeps one line in a narrow panel. */}
      <div className="ml-alerts__foot">
        <Button label={t("alert.rules.reset")} onClick={reset}>
          {t("alert.rules.reset")}
        </Button>
      </div>
    </>
  );
}

function newRule(): AlertRule {
  const first = [...STUDIES.values()][0];
  return {
    id: newRuleId(),
    name: "",
    mode: "all",
    conditions: [{ study: first.id, preset: first.presets[0]?.id, output: first.outputs[0].id, abs: false, op: "gt", threshold: { kind: "absolute", value: 0 } }],
    sustainS: 0,
    cooldownS: 30,
    severity: "warning",
    actions: { notify: true, mark: true, pause: false },
    enabled: true,
    builtin: false,
    published: false,
  };
}

function AlertsPanel(): ReactElement {
  const { t, fmt } = useI18n();
  const [tab, setTab] = useState<"history" | "rules">("history");
  const [editing, setEditing] = useState<AlertRule | null>(null);
  const put = useAlertRules((state) => state.put);
  const clear = useAlertLog((state) => state.clear);
  const count = useAlertLog((state) => state.firings.length);
  const seen = (): void => {
    const log = useAlertLog.getState();
    if (log.unread > 0) log.markRead();
  };
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const toolbar = (
    <>
      <Segmented<"history" | "rules">
        label={t("alert.panel.tab")}
        value={tab}
        options={[
          { value: "history", label: t("alert.panel.history") },
          { value: "rules", label: t("alert.panel.rules") },
        ]}
        onChange={(next) => {
          setTab(next);
          setEditing(null);
        }}
        testId="alerts-tab"
      />
      {tab === "history" ? (
        <Button label={t("alert.history.clear")} onClick={clear} disabled={count === 0}>
          {t("alert.history.clear")}
        </Button>
      ) : (
        <Button label={t("alert.rules.new")} onClick={() => setEditing(newRule())} testId="rule-new">
          {t("alert.rules.new")}
        </Button>
      )}
    </>
  );

  return (
    <PanelFrame
      panelId={plugin.id}
      title={plugin.title}
      bodyRef={bodyRef}
      toolbar={toolbar}
      status={<span>{t(count === 1 ? "alert.panel.count.one" : "alert.panel.count.other", { n: fmt.integer(count) })}</span>}
    >
      {/* Firings count as seen when the bell is opened or the history is used (a click or a scroll in it), not
          when it is merely on screen: in «Terminal denso» it always is, and the bell must still count. */}
      <div
        className="ml-alerts"
        onClick={tab === "history" ? seen : undefined}
        onScroll={tab === "history" ? seen : undefined}
        onWheel={tab === "history" ? seen : undefined}
      >
        {tab === "history" && <History />}
        {tab === "rules" && editing && (
          <RuleEditor
            key={editing.id}
            initial={editing}
            onSave={(rule) => {
              put(rule);
              setEditing(null);
            }}
            onCancel={() => setEditing(null)}
          />
        )}
        {tab === "rules" && !editing && <Rules onEdit={setEditing} />}
      </div>
    </PanelFrame>
  );
}

startFollowing();

const plugin: PanelPlugin = {
  id: "alerts",
  title: "alert.panel.title",
  Component: AlertsPanel,
};

export default plugin;
