// Parameters of the Laboratorio: the catalog of `/api/meta` by section, a slider and a field per
// parameter with its unit, the v1.0 value, a reset per control and for all, the calibrated domain, the errors
// of the server next to each control, and «Apply and restart» (a `respec`, with the twin as an option) with the
// progress of the rebuild.

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useSessionModel, windowText } from "../../app/sessionModel";
import { useUi } from "../../app/uiState";
import type { ParamSpec } from "../../core/api";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { durationText, optionalText, useLabSession, useRebuild, useRefusalText } from "../../screens/lab/hooks";
import { appliedOverrides, catalog, localErrors, useLab } from "../../screens/lab/labState";
import { noAnswerText } from "../../screens/lab/refusals";
import { presetChip } from "../../screens/lab/models";
import { NewSessionBlock } from "./NewSession";
import {
  decimalsOf,
  differences,
  isOutside,
  overridesOf,
  positionOf,
  sectionsOf,
  stepOf,
  valueAt,
  valuesOf,
  type LocalError,
  type SectionId,
} from "../../screens/lab/params";
import "../../screens/lab/lab.css";
import { Button, ChevronIcon, WarningIcon } from "../../ui";
import { feeKey, useFeeChoice } from "../inventory-pnl/feeChoice";
import { PanelFrame } from "../shared/PanelFrame";
import type { PanelPlugin } from "../types";

/** Units of the catalog as the interface writes them; counts have none. */
export function unitText(t: Translate, unit: string | undefined): string {
  switch (unit) {
    case undefined:
    case "":
    case "agents":
    case "count":
    case "n":
    case "seed":
    case "p":
      return "";
    case "bp":
      return t("lab.unit.bp");
    case "x":
    case "×":
    case "factor":
      return t("lab.unit.times");
    case "/s":
    case "1/s":
    case "per_s":
      return t("lab.unit.perSecond");
    case "us":
      return "µs";
    case "%":
    case "pct":
      return t("lab.unit.pct");
    case "ticks":
      return t("lab.unit.ticks");
    default:
      return unit;
  }
}

/** A value of a parameter with the decimals of its control. */
export function valueText(fmt: Formatters, spec: ParamSpec, value: number): string {
  return fmt.fixed(value, decimalsOf(spec));
}

/** Name and description of a parameter, from the dictionary by id; the last part of the id otherwise. */
export function paramName(t: Translate, spec: ParamSpec): { name: string; desc: string } {
  const name = optionalText(t, `lab.param.${spec.id}`) ?? spec.id.split(".").slice(-1)[0];
  return { name, desc: optionalText(t, `lab.param.${spec.id}.desc`) ?? "" };
}

function errorText(t: Translate, fmt: Formatters, spec: ParamSpec, error: LocalError): string {
  switch (error.key) {
    case "range":
      return t("lab.error.range", { lo: valueText(fmt, spec, error.lo), hi: valueText(fmt, spec, error.hi) });
    case "integer":
      return t("lab.error.integer");
    case "fixed":
      return t("lab.error.fixed");
    default:
      return t("lab.error.notNumber");
  }
}

/** Reads a number typed with either decimal separator (and grouping spaces). */
function parseNumber(text: string): number {
  const clean = text.replace(/[\s ]/g, "").replace(/,/g, ".");
  return clean === "" || clean === "-" || clean === "−" ? Number.NaN : Number(clean.replace("−", "-"));
}

interface SliderProps {
  spec: ParamSpec;
  value: number;
  label: string;
  disabled: boolean;
  onChange(value: number): void;
}

/** The track of a parameter: safe range, the v1.0 mark, the change from v1.0 and the thumb. */
function Slider({ spec, value, label, disabled, onChange }: SliderProps): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const position = positionOf(spec, value) * 100;
  const base = positionOf(spec, spec.default) * 100;
  const changed = value !== spec.default;
  const outside = isOutside(spec, value);
  // A domain of a single point (validated only at the preset's value) marks nothing on the track: hatching all
  // of it would say nothing the v1.0 mark does not. Moving off v1.0 is flagged as outside all the same.
  const calibrated = spec.calibrated && spec.calibrated[1] > spec.calibrated[0] ? spec.calibrated : null;
  const safeLo = calibrated ? positionOf(spec, calibrated[0]) * 100 : 0;
  const safeHi = calibrated ? positionOf(spec, calibrated[1]) * 100 : 100;
  const pick = (event: PointerEvent<HTMLDivElement>): void => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    onChange(valueAt(spec, (event.clientX - box.left) / box.width));
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = stepOf(spec);
    const moves: Record<string, number> = { ArrowRight: step, ArrowUp: step, ArrowLeft: -step, ArrowDown: -step, PageUp: 10 * step, PageDown: -10 * step };
    let next: number | null = null;
    if (event.key in moves) next = value + moves[event.key];
    else if (event.key === "Home") next = spec.ui[0];
    else if (event.key === "End") next = spec.ui[1];
    if (next === null) return;
    event.preventDefault();
    onChange(valueAt(spec, positionOf(spec, Math.min(spec.ui[1], Math.max(spec.ui[0], next)))));
  };
  return (
    <div
      ref={ref}
      className="ml-lab-slider"
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={spec.ui[0]}
      aria-valuemax={spec.ui[1]}
      aria-valuenow={value}
      aria-disabled={disabled}
      data-disabled={disabled || undefined}
      onPointerDown={(event) => {
        if (disabled) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pick(event);
      }}
      onPointerMove={(event) => {
        if (!disabled && event.currentTarget.hasPointerCapture(event.pointerId)) pick(event);
      }}
      onKeyDown={disabled ? undefined : keys}
    >
      {calibrated && <span className="ml-lab-slider__hatch" style={{ left: 0, width: `${safeLo}%` }} />}
      {calibrated && <span className="ml-lab-slider__hatch" style={{ left: `${safeHi}%`, right: 0 }} />}
      {calibrated && <span className="ml-lab-slider__safe" style={{ left: `${safeLo}%`, width: `${safeHi - safeLo}%` }} />}
      {changed && <span className={`ml-lab-slider__fill${outside ? " ml-lab-slider__fill--outside" : ""}`} style={{ left: `${Math.min(position, base)}%`, width: `${Math.abs(position - base)}%` }} />}
      <span className="ml-lab-slider__base" style={{ left: `${base}%` }} />
      <span className={`ml-lab-slider__thumb${changed ? (outside ? " ml-lab-slider__thumb--outside" : " ml-lab-slider__thumb--changed") : ""}`} style={{ left: `${position}%` }} />
    </div>
  );
}

/** The value of a parameter as a field: shown formatted, read with either decimal separator. */
function ValueField({ spec, value, label, disabled, onChange }: SliderProps): ReactElement {
  const { fmt } = useI18n();
  const shown = valueText(fmt, spec, value);
  const [text, setText] = useState(shown);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(shown);
  }, [shown, editing]);
  const commit = (): void => {
    setEditing(false);
    const parsed = parseNumber(text);
    if (Number.isFinite(parsed)) onChange(spec.kind === "int" ? parsed : parsed);
    else setText(shown);
  };
  return (
    <input
      className="ml-lab-value"
      aria-label={label}
      title={label}
      value={editing ? text : shown}
      disabled={disabled}
      spellCheck={false}
      inputMode="decimal"
      size={Math.max(3, shown.length)}
      onFocus={() => {
        setEditing(true);
        setText(shown);
      }}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") (event.target as HTMLInputElement).blur();
        if (event.key === "Escape") {
          setText(shown);
          setEditing(false);
          (event.target as HTMLInputElement).blur();
        }
      }}
      data-testid={`param-value-${spec.id}`}
    />
  );
}

interface RowProps {
  spec: ParamSpec;
  value: number;
  error: string | null;
  /** The server's text behind the error, for its title. */
  detail?: string;
  outside: boolean;
  disabled: boolean;
}

function ParamRow({ spec, value, error, detail, outside, disabled }: RowProps): ReactElement {
  const { t, fmt } = useI18n();
  const model = useSessionModel().short;
  const setValue = useLab((state) => state.setValue);
  const resetValue = useLab((state) => state.resetValue);
  const { name, desc } = paramName(t, spec);
  const unit = unitText(t, spec.unit);
  const changed = value !== spec.default;
  const base = valueText(fmt, spec, spec.default);
  const range = `${t("lab.params.range", { lo: valueText(fmt, spec, spec.ui[0]), hi: valueText(fmt, spec, spec.ui[1]) })}${unit ? ` ${unit}` : ""}`;
  const family = spec.id.startsWith("population.") ? familyOf(spec.id.slice("population.".length)) : null;
  return (
    <div className={`ml-lab-param${outside ? " ml-lab-param--outside" : ""}${error ? " ml-lab-param--error" : ""}`} data-testid={`param-${spec.id}`}>
      <div className="ml-lab-param__line">
        <span className={`ml-lab-param__family${family ? ` ml-lab-fam--${family}` : ""}`} aria-hidden />
        <span className="ml-lab-param__name">{name}</span>
        {desc && <span className="ml-lab-param__desc">{desc}</span>}
        <span className="ml-lab-grow" />
        {changed && !spec.fixed && (
          <button type="button" className="ml-lab-param__was" title={t("lab.params.resetOne", { name, v: base, model })} aria-label={t("lab.params.resetOne", { name, v: base, model })} onClick={() => resetValue(spec.id)} disabled={disabled}>
            {t("lab.params.was", { v: base, model })}
          </button>
        )}
        {spec.fixed ? (
          <span className="ml-lab-param__fixed-value">{valueText(fmt, spec, spec.default)}</span>
        ) : (
          <ValueField spec={spec} value={value} label={t("lab.params.input", { name })} disabled={disabled} onChange={(next) => setValue(spec.id, next)} />
        )}
        {unit && !spec.fixed && <span className="ml-lab-param__unit">{unit}</span>}
      </div>
      {spec.fixed ? (
        <p className="ml-lab-param__note">{fixedNote(t, spec)}</p>
      ) : (
        <div className="ml-lab-param__track">
          <Slider spec={spec} value={value} label={name} disabled={disabled} onChange={(next) => setValue(spec.id, next)} />
          <span className="ml-lab-param__range">{range}</span>
        </div>
      )}
      {outside && !error && (
        <span className="ml-lab-param__flag">
          <WarningIcon size={10} />
          {t("lab.params.outside")}
          <span className="ml-lab-param__flag-note">{t("lab.params.outsideNote")}</span>
        </span>
      )}
      {error && (
        <span className="ml-lab-param__error" role="alert" title={detail} data-testid={`param-error-${spec.id}`}>
          {error}
        </span>
      )}
    </div>
  );
}

/** Why a parameter is fixed: the page's own words for the ids it knows, the server's note otherwise. */
function fixedNote(t: Translate, spec: ParamSpec): string {
  const note = optionalText(t, `lab.param.${spec.id}.fixed`) ?? (spec.note ? String(spec.note) : null);
  return note ? t("lab.params.fixed", { note }) : t("lab.params.fixedNoNote");
}

/** Colour family of a population group (the identity colours of the agent families). */
function familyOf(group: string): string | null {
  switch (group) {
    case "zi":
    case "qj":
      return "1";
    case "mm":
    case "mmq":
      return "2";
    case "noise":
    case "tf":
      return "3";
    case "fund":
    case "rs":
    case "arb":
      return "4";
    default:
      return null;
  }
}

function sectionSub(t: Translate, fmt: Formatters, id: SectionId, count: number, extra: { table: string; general: string }): string {
  const counted = count === 1 ? t("lab.section.count.one") : t("lab.section.count.other", { n: fmt.integer(count) });
  switch (id) {
    case "population":
      return t("lab.section.population.sub");
    case "latency":
      return t("lab.section.latency.sub");
    case "fees":
      return t("lab.section.fees.sub", { table: extra.table });
    case "general":
      return extra.general;
    default:
      return counted;
  }
}

function ParametersPanel(): ReactElement {
  const { t, fmt } = useI18n();
  const model = useSessionModel().short;
  const refusal = useRefusalText();
  const hello = useApp((state) => state.hello);
  const meta = useLab((state) => state.meta);
  const metaState = useLab((state) => state.metaState);
  const draft = useLab((state) => state.draft);
  const validation = useLab((state) => state.validation);
  const twinOption = useLab((state) => state.twin);
  const apply = useLab((state) => state.apply);
  const feeSchedule = useFeeChoice((state) => state.schedule);
  const { interactive, twin } = useLabSession();
  const rebuild = useRebuild();
  const [open, setOpen] = useState<Record<string, boolean>>({ population: true });

  useEffect(() => {
    void useLab.getState().loadMeta();
  }, []);
  void meta;

  const specs = catalog();
  const values = Object.keys(draft).length > 0 ? draft : valuesOf(specs, appliedOverrides(hello));
  const applied = valuesOf(specs, appliedOverrides(hello));
  const local = localErrors(specs, values);
  const outsideOf = (spec: ParamSpec): boolean => (validation.outside && !validation.pending ? validation.outside.includes(spec.id) : isOutside(spec, values[spec.id]));
  // The server's own words (in English) for what the page's checks do not see go in the title of a text of the page.
  const errorOf = (spec: ParamSpec): string | null => (local[spec.id] ? errorText(t, fmt, spec, local[spec.id]) : validation.errors[spec.id] ? t("lab.error.server") : null);
  const changes = Object.keys(overridesOf(specs, values)).length;
  const outsideCount = specs.filter((spec) => !spec.fixed && outsideOf(spec)).length;
  const pending = differences(specs, values, applied);
  const errors = specs.filter((spec) => errorOf(spec) !== null).length + validation.general.length;
  const canApply = interactive && pending > 0 && errors === 0 && !validation.pending && rebuild === null && apply.state !== "sending";
  // The window in the language of the page (the synthetic perpetual by the dictionary, a real window by its date).
  const windowLabel = windowText(hello, t);
  const horizon = hello ? durationText(t, fmt, hello.session.horizon_ns / 1e9) : "";
  // The window by its day in the head of the section (the hour, when there is one, is in its title). The head has
  // room for little more than the name of the section: with a horizon that is not a whole number of hours, written
  // longer («2 min», «1 min 30 s»), the synthetic perpetual goes by one word.
  const shortWindow = hello?.session.spec.window === "synthetic" && hello.session.horizon_ns % 3_600_000_000_000 !== 0;
  const windowDay = shortWindow ? t("window.synthetic.short") : (/^\d{4}-\d{2}-\d{2}\b/.exec(windowLabel)?.[0] ?? windowLabel);
  const generalSub = [hello ? fmt.integer(hello.session.spec.seed) : null, windowDay || null, horizon || null].filter(Boolean).join(" · ");
  const generalTitle = [hello ? fmt.integer(hello.session.spec.seed) : null, windowLabel || null, horizon || null].filter(Boolean).join(" · ");
  const presetLabel = presetChip(hello?.session.spec.model, changes, meta, t);

  let listMessage: string | null = null;
  if (specs.length === 0) listMessage = metaState === "loading" || metaState === "idle" ? t("lab.params.loading") : metaState === "error" ? t("lab.params.noServer") : t("lab.params.noCatalog");

  const status =
    rebuild !== null
      ? null
      : apply.state === "refused"
        ? t("lab.params.refused", { reason: refusal(apply.refusal) })
        : apply.state === "unanswered"
          ? noAnswerText(apply.why, t)
        : apply.state === "sent"
          ? t("lab.params.sent")
          : validation.failed
            ? t("lab.params.validateFailed", { reason: validation.failed })
            : validation.general.length > 0
              ? t("lab.params.serverInvalid")
              : errors > 0
                ? t("lab.params.invalid")
                : validation.pending
                  ? t("lab.params.validating")
                  : null;

  return (
    <PanelFrame panelId={plugin.id} title={plugin.title}>
      <div className="ml-lab-params" data-testid="lab-parameters">
        <div className="ml-lab-params__preset">
          <span className="ml-lab-muted">{t("lab.params.preset")}</span>
          <span className="ml-lab-chip" data-testid="lab-preset">
            {presetLabel}
          </span>
          <span className="ml-lab-grow" />
          <Button label={t("lab.params.resetAll", { model })} onClick={() => useLab.getState().resetAll()} disabled={changes === 0 || specs.length === 0} testId="lab-reset-all">
            {t("lab.params.resetAll", { model })}
          </Button>
        </div>
        <div className="ml-lab-params__key" aria-hidden>
          <span className="ml-lab-key">
            <span className="ml-lab-key__safe" />
            {t("lab.params.key.safe")}
          </span>
          <span className="ml-lab-key">
            <span className="ml-lab-key__base" />
            {t("lab.params.key.base", { model })}
          </span>
          <span className="ml-lab-key">
            <span className="ml-lab-key__hatch" />
            {t("lab.params.key.outside")}
          </span>
        </div>
        <div className="ml-lab-params__list">
          {listMessage && <p className="ml-lab-params__message">{listMessage}</p>}
          {sectionsOf(specs).map((section) => {
            const isOpen = open[section.id] === true;
            const sectionChanges = section.params.filter((spec) => values[spec.id] !== spec.default).length;
            const sectionOutside = section.params.some((spec) => !spec.fixed && outsideOf(spec));
            const sectionErrors = section.params.some((spec) => errorOf(spec) !== null);
            return (
              <div key={section.id} className="ml-lab-section" data-testid={`lab-section-${section.id}`}>
                <button type="button" className="ml-lab-section__head" aria-expanded={isOpen} onClick={() => setOpen({ ...open, [section.id]: !isOpen })}>
                  <span className="ml-lab-section__chevron" data-open={isOpen || undefined}>
                    <ChevronIcon size={10} />
                  </span>
                  <span className="ml-lab-section__name">{t(`lab.section.${section.id}`)}</span>
                  <span className="ml-lab-section__sub" title={section.id === "general" ? generalTitle : undefined}>
                    {sectionSub(t, fmt, section.id, section.params.length, { table: t(feeKey(feeSchedule)), general: generalSub })}
                  </span>
                  <span className="ml-lab-grow" />
                  {(sectionOutside || sectionErrors) && (
                    <span className="ml-lab-section__outside">
                      <WarningIcon size={10} />
                      {t("lab.section.outside")}
                    </span>
                  )}
                  {sectionChanges > 0 && (
                    <span className="ml-lab-section__badge">{sectionChanges === 1 ? t("lab.section.badge.one") : t("lab.section.badge.other", { n: fmt.integer(sectionChanges) })}</span>
                  )}
                </button>
                {isOpen && (
                  <div className="ml-lab-section__rows">
                    {section.params.map((spec) => (
                      <ParamRow key={spec.id} spec={spec} value={values[spec.id] ?? spec.default} error={errorOf(spec)} detail={local[spec.id] ? undefined : validation.errors[spec.id]} outside={!spec.fixed && outsideOf(spec)} disabled={false} />
                    ))}
                    {section.id === "general" && <NewSessionBlock disabled={!interactive} />}
                    {section.id === "fees" && (
                      <div className="ml-lab-fees">
                        <span className="ml-lab-fees__line">
                          <span className="ml-lab-param__name">{t("lab.fees.table")}</span>
                          <span className="ml-lab-chip">{t(feeKey(feeSchedule))}</span>
                        </span>
                        <span className="ml-lab-param__note">{t("lab.fees.tableNote")}</span>
                        <button type="button" className="ml-link" onClick={() => useUi.getState().showPanel("inventory-pnl")} data-testid="lab-fees-open">
                          {t("lab.fees.open")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div className="ml-lab-params__foot" data-testid="lab-params-foot">
          <div className="ml-lab-params__summary">
            <span className="ml-lab-strong" data-testid="lab-changes">
              {changes === 0 ? t("lab.params.none", { model }) : changes === 1 ? t("lab.params.changes.one") : t("lab.params.changes.other", { n: fmt.integer(changes) })}
            </span>
            {outsideCount > 0 && (
              <>
                <span className="ml-lab-muted">·</span>
                <WarningIcon size={11} />
                <span data-testid="lab-outside-count">{t("lab.params.outsideCount", { n: fmt.integer(outsideCount) })}</span>
              </>
            )}
          </div>
          <div className="ml-lab-params__actions">
            <Button label={t("lab.params.discard")} onClick={() => useLab.getState().discard()} disabled={pending === 0} testId="lab-discard" size="bar">
              {t("lab.params.discard")}
            </Button>
            <button
              type="button"
              className="ml-btn ml-btn--bar ml-btn--primary ml-lab-apply"
              disabled={!canApply}
              onClick={() => void useLab.getState().applyDraft()}
              title={interactive ? undefined : t("lab.needsLive")}
              data-testid="lab-apply"
            >
              {twin || twinOption ? t("lab.params.apply") : t("lab.params.applyPlain")}
              {pending > 0 && <span className="ml-lab-count">{fmt.integer(pending)}</span>}
            </button>
          </div>
          {interactive && (
            <label className="ml-lab-check">
              <input type="checkbox" checked={twinOption} onChange={(event) => useLab.getState().setTwin(event.target.checked)} data-testid="lab-twin" />
              {t("lab.params.twin")}
            </label>
          )}
          {rebuild !== null ? (
            <RebuildBar fraction={rebuild.fraction} etaS={rebuild.etaS} />
          ) : (
            <p
              className={`ml-lab-params__note${status && (apply.state === "refused" || errors > 0 || validation.failed) ? " ml-lab-params__note--alert" : ""}`}
              title={status !== null && validation.general.length > 0 ? validation.general.join(" · ") : undefined}
              data-testid="lab-params-status"
            >
              {status ?? (twinOption ? t("lab.params.noteTwin") : t("lab.params.notePlain"))}
            </p>
          )}
        </div>
      </div>
    </PanelFrame>
  );
}

/** The progress of a rebuild: a bar with the percentage and the time left. */
export function RebuildBar({ fraction, etaS }: { fraction: number; etaS: number }): ReactElement {
  const { t, fmt } = useI18n();
  const pct = fmt.integer(Math.floor(fraction * 100));
  return (
    <div className="ml-lab-rebuild" role="progressbar" aria-label={t("lab.rebuild.title")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(fraction * 100)} data-testid="lab-rebuild">
      <span className="ml-lab-rebuild__track">
        <span className="ml-lab-rebuild__fill" style={{ width: `${fraction * 100}%` }} />
      </span>
      <span className="ml-lab-rebuild__text">
        {t("lab.rebuild.progress", { pct })}
        {Number.isFinite(etaS) && <span className="ml-lab-muted"> · {t("lab.rebuild.eta", { t: durationText(t, fmt, etaS) })}</span>}
      </span>
    </div>
  );
}

const plugin: PanelPlugin = {
  id: "parameters",
  title: "lab.parameters.title",
  Component: ParametersPanel,
};

export default plugin;
