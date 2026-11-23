// Inject an event (plan §2.2 and §6): an own order, a shock in the perpetual or a withdrawal of liquidity,
// now or at an instant of the session, within the ranges of `limits.inject`. The refusal of the server is shown
// in the language of the page; what waits for its instant counts down to it (a shock while A is rebuilt for it)
// and can be withdrawn (`unschedule`), except a shock already built into the world.

import { useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useI18n } from "../../i18n";
import { buildShock, buildWithdrawal, describeAction, INJECTION_KINDS, parseClock, type FormError, type InjectionKind } from "../../screens/lab/actions";
import { FormRow, NumberField } from "../../screens/lab/controls";
import { durationText, useLabSession, useRebuild } from "../../screens/lab/hooks";
import { injectLimits, scheduledItems, useLab } from "../../screens/lab/labState";
import "../../screens/lab/lab.css";
import { Button, CloseIcon, FlagIcon, Segmented } from "../../ui";
import { OrderFields, Outcome, PureNote, rangeParams, sendOrder, deskSeat } from "../desk/OrderTicket";
import { usePolled } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";

/** Default lead of a scheduled event over the present instant, in seconds. */
const DEFAULT_LEAD_S = 60;

function InjectionsPanel(): ReactElement {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => state.hello);
  const lab = useLab();
  const { interactive, twin, storeA } = useLabSession();
  const rebuild = useRebuild();
  const [errors, setErrors] = useState<FormError[]>([]);
  const nowNs = usePolled(() => storeA?.timeNs ?? 0, 250);
  void lab.actionEvents;
  const limits = injectLimits();
  const lot = storeA?.feed.lot_size ?? 1e-5;

  const errorText = (field: string): string | null => {
    const error = errors.find((candidate) => candidate.field === field);
    return error ? t(error.key, rangeParams(fmt, error.params)) : null;
  };
  const atNs = lab.when === "schedule" ? parseClock(lab.atText) : null;
  const atLabel = atNs !== null && Number.isFinite(atNs) ? fmt.clock(atNs, 0) : "–";
  const summary = (kind: InjectionKind): string => {
    if (kind === "large_order") {
      const order = lab.order;
      const what = describeAction({ kind, side: order.side, qty: Math.round(order.qty / lot), ...(order.type === "limit" ? { limit_price: 0 } : {}) }, lot);
      return t(what.key, rangeParams(fmt, what.params));
    }
    if (kind === "perp_shock") {
      const shock = lab.shock;
      return `${fmt.signed(shock.bp, 0)} ${t("lab.unit.bp")} · ${shock.permanent ? t("lab.inject.permanent").toLowerCase() : durationText(t, fmt, shock.durationS)} · ${t(shock.shape === "ramp" ? "lab.inject.ramp" : "lab.inject.step").toLowerCase()}`;
    }
    return `${fmt.integer(lab.withdrawal.percent)} % · ${durationText(t, fmt, lab.withdrawal.durationS)}`;
  };

  const groupsOffered = (hello?.session.feeds[0]?.groups ?? []).map((group) => group.name).filter((name) => limits.liquidity_withdrawal.groups.includes(name) || name === "mm" || name === "mmq");
  const probes = (hello?.session.spec as { probes?: unknown } | undefined)?.probes;

  const inject = (now: boolean): void => {
    if (!storeA) return;
    setErrors([]);
    const at = now ? null : atNs;
    if (!now && (at === null || !Number.isFinite(at))) {
      setErrors([{ field: "at", key: "lab.error.at" }]);
      return;
    }
    if (lab.kind === "large_order") {
      setErrors(sendOrder(storeA, t, fmt, at));
      return;
    }
    const built = lab.kind === "perp_shock" ? buildShock(lab.shock, at, limits) : buildWithdrawal(lab.withdrawal, at, limits);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    const what = describeAction(built.action, lot);
    void lab.send(built.action, t("lab.inject.sent", { what: t(what.key, rangeParams(fmt, what.params)) }));
  };

  const setWhen = (when: "now" | "schedule"): void => {
    lab.setWhen(when);
    if (when === "schedule" && !Number.isFinite(parseClock(lab.atText))) lab.setAtText(fmt.clock(Math.ceil(nowNs / 1e9 + DEFAULT_LEAD_S) * 1e9, 0));
  };

  const scheduled = scheduledItems(nowNs);
  void lab.held;

  return (
    <PanelFrame panelId={plugin.id} title={plugin.title}>
      <div className="ml-lab-inject" data-testid="lab-injections">
        <div role="radiogroup" aria-label={t("lab.inject.kinds")} className="ml-lab-kinds">
          {INJECTION_KINDS.map((kind) => {
            const on = lab.kind === kind;
            return (
              <div key={kind} className={`ml-lab-kind${on ? " ml-lab-kind--on" : ""}`}>
                <button type="button" role="radio" aria-checked={on} className="ml-lab-kind__head" onClick={() => lab.setKind(kind)} data-testid={`kind-${kind}`}>
                  <span className="ml-lab-radio" aria-hidden />
                  <span className="ml-lab-kind__name">{t(`lab.inject.kind.${kind}`)}</span>
                  <span className="ml-lab-grow" />
                  {!on && <span className="ml-lab-kind__sum">{summary(kind)}</span>}
                </button>
                {on && (
                  <div className="ml-lab-kind__fields">
                    {kind === "large_order" && storeA && <OrderFields store={storeA} errors={errors} disabled={!interactive} />}
                    {kind === "perp_shock" && (
                      <>
                        <FormRow label={t("lab.inject.magnitude")} error={errorText("bp")}>
                          <NumberField label={t("lab.inject.magnitude")} value={lab.shock.bp} decimals={0} signed unit={t("lab.unit.bp")} onChange={(bp) => lab.setShock({ bp })} invalid={errorText("bp") !== null} testId="shock-bp" />
                          <span className="ml-lab-range">{t("lab.inject.range.bp", { lo: fmt.integer(limits.perp_shock.bp_abs[0]), hi: fmt.integer(limits.perp_shock.bp_abs[1]) })}</span>
                        </FormRow>
                        <FormRow label={t("lab.inject.duration")} error={errorText("duration")}>
                          {!lab.shock.permanent && <NumberField label={t("lab.inject.duration")} value={lab.shock.durationS} decimals={0} unit="s" onChange={(durationS) => lab.setShock({ durationS })} invalid={errorText("duration") !== null} testId="shock-duration" />}
                          <label className="ml-lab-check">
                            <input type="checkbox" checked={lab.shock.permanent} onChange={(event) => lab.setShock({ permanent: event.target.checked })} data-testid="shock-permanent" />
                            {t("lab.inject.permanent")}
                          </label>
                        </FormRow>
                        <FormRow label={t("lab.inject.shape")} error={errorText("ramp")}>
                          <Segmented<string>
                            label={t("lab.inject.shape")}
                            size="bar"
                            value={lab.shock.shape}
                            options={[
                              { value: "step", label: t("lab.inject.step") },
                              { value: "ramp", label: t("lab.inject.ramp") },
                            ]}
                            onChange={(shape) => lab.setShock({ shape: shape === "ramp" ? "ramp" : "step" })}
                            testId="shock-shape"
                          />
                          {lab.shock.shape === "ramp" && <NumberField label={t("lab.inject.rampTime")} value={lab.shock.rampS} decimals={0} unit="s" onChange={(rampS) => lab.setShock({ rampS })} invalid={errorText("ramp") !== null} testId="shock-ramp" />}
                        </FormRow>
                        <p className="ml-lab-note">{t("lab.inject.range.duration", { lo: fmt.integer(limits.perp_shock.duration_ns[0] / 1e9), hi: fmt.integer(limits.perp_shock.duration_ns[1] / 60e9) })}</p>
                      </>
                    )}
                    {kind === "liquidity_withdrawal" && (
                      <>
                        <FormRow label={t("lab.inject.creators")} error={errorText("percent")}>
                          <NumberField label={t("lab.inject.creators")} value={lab.withdrawal.percent} decimals={0} unit="%" onChange={(percent) => lab.setWithdrawal({ percent })} invalid={errorText("percent") !== null} testId="withdrawal-percent" />
                          <span className="ml-lab-range">{t("lab.inject.range.pct", { lo: fmt.integer(limits.liquidity_withdrawal.fraction[0] * 100), hi: fmt.integer(limits.liquidity_withdrawal.fraction[1] * 100) })}</span>
                        </FormRow>
                        <FormRow label={t("lab.inject.duration")} error={errorText("duration")}>
                          <NumberField label={t("lab.inject.duration")} value={lab.withdrawal.durationS} decimals={0} unit="s" onChange={(durationS) => lab.setWithdrawal({ durationS })} invalid={errorText("duration") !== null} testId="withdrawal-duration" />
                          <span className="ml-lab-range">{t("lab.inject.range.durationS", { lo: fmt.integer(limits.liquidity_withdrawal.duration_ns[0] / 1e9), hi: fmt.integer(limits.liquidity_withdrawal.duration_ns[1] / 1e9) })}</span>
                        </FormRow>
                        <FormRow label={t("lab.inject.groups")} error={errorText("groups")}>
                          {(groupsOffered.length > 0 ? groupsOffered : limits.liquidity_withdrawal.groups).map((name) => {
                            const on = lab.withdrawal.groups.includes(name);
                            return (
                              <button
                                key={name}
                                type="button"
                                className="ml-lab-toggle"
                                aria-pressed={on}
                                onClick={() => lab.setWithdrawal({ groups: on ? lab.withdrawal.groups.filter((g) => g !== name) : [...lab.withdrawal.groups, name] })}
                                data-testid={`withdrawal-group-${name}`}
                              >
                                {name}
                              </button>
                            );
                          })}
                        </FormRow>
                        {probes === false && <p className="ml-lab-note ml-lab-note--alert">{t("lab.inject.noWithdrawal")}</p>}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="ml-lab-inject__when">
          <FormRow label={t("lab.inject.when")} error={errorText("at")}>
            <Segmented<string>
              label={t("lab.inject.when")}
              size="bar"
              value={lab.when}
              options={[
                { value: "now", label: t("lab.inject.now") },
                { value: "schedule", label: t("lab.inject.schedule") },
              ]}
              onChange={(when) => setWhen(when === "schedule" ? "schedule" : "now")}
              testId="inject-when"
            />
            {lab.when === "schedule" && (
              <span className="ml-lab-number">
                <span className="ml-lab-number__unit">t</span>
                <input className="ml-lab-number__input" aria-label={t("lab.inject.at")} title={t("lab.inject.at")} value={lab.atText} size={9} spellCheck={false} onChange={(event) => lab.setAtText(event.target.value)} data-testid="inject-at" />
              </span>
            )}
          </FormRow>
          <p className="ml-lab-note">
            {lab.kind === "perp_shock" && lab.when === "now" ? t("lab.inject.shockNow") : twin ? t("lab.inject.noteTwin") : t("lab.inject.notePlain")}
          </p>
          {lab.kind === "large_order" && deskSeat().pure && storeA && interactive && <PureNote store={storeA} />}
          <div className="ml-lab-inject__buttons">
            {lab.when === "schedule" && (
              <Button label={t("lab.inject.scheduleAt", { t: atLabel })} size="bar" disabled={!interactive || lab.inject.state === "sending"} onClick={() => inject(false)} testId="inject-schedule">
                {t("lab.inject.scheduleAt", { t: atLabel })}
              </Button>
            )}
            <Button label={t("lab.inject.injectNow")} size="bar" variant="primary" disabled={!interactive || lab.inject.state === "sending"} onClick={() => inject(true)} testId="inject-now">
              {t("lab.inject.injectNow")}
            </Button>
          </div>
          {!interactive && <p className="ml-lab-note">{t("lab.inject.readOnly")}</p>}
          <Outcome />
          {scheduled.map((item, i) => {
            const what = describeAction(item.action, lot);
            const text = t(what.key, rangeParams(fmt, what.params));
            const known = Number.isFinite(item.atNs);
            const swapping = item.kind === "perp_shock" && (rebuild !== null || !known);
            // Until the server names the instant of a shock being built, what is left is the rebuild.
            const left = known ? Math.max(0, item.atNs - nowNs) / 1e9 : (rebuild?.etaS ?? Number.NaN);
            return (
              <div key={`${item.kind}-${item.atNs}-${i}`} className="ml-lab-scheduled" data-testid="inject-scheduled">
                <FlagIcon size={11} />
                <span className="ml-lab-scheduled__what" title={text}>
                  {text}
                </span>
                <span className="ml-lab-grow" />
                {/* The countdown is written out while a shock waits for its swap; otherwise it is the hint of the instant. */}
                {swapping ? (
                  <span className="ml-lab-muted" data-testid="inject-countdown">
                    {t("lab.inject.swap", { pct: fmt.integer(Math.floor((rebuild?.fraction ?? 0) * 100)) })}
                    {Number.isFinite(left) ? ` · ${t("lab.inject.left", { t: durationText(t, fmt, left) })}` : ""}
                  </span>
                ) : (
                  <span className="ml-lab-muted" title={t("lab.inject.left", { t: durationText(t, fmt, left) })} data-testid="inject-countdown">
                    t {fmt.clock(item.atNs, 0)}
                  </span>
                )}
                <button
                  type="button"
                  className="ml-lab-scheduled__remove"
                  aria-label={t("lab.inject.unschedule")}
                  title={t("lab.inject.unschedule")}
                  disabled={!interactive || lab.inject.state === "sending"}
                  onClick={() => void lab.unschedule(item, t("lab.inject.unscheduled", { what: text }))}
                  data-testid="inject-unschedule"
                >
                  <CloseIcon size={10} />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </PanelFrame>
  );
}

const plugin: PanelPlugin = {
  id: "injections",
  title: "lab.injections.title",
  Component: InjectionsPanel,
};

export default plugin;
