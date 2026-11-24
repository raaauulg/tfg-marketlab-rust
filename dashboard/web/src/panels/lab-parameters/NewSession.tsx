// «Semilla, ventana y mesa»: the window and the horizon of a session are fixed when it is created (a `respec`
// keeps them), so changing them is a new session with the values of the list: `POST /api/sessions` with the
// preset of the window, the horizon, the changes of the list and the session's probes and seats. Only windows
// whose inputs are on or before the last open day are offered. When the server offers more than one model of the
// market (`/api/meta` `models`), the choice is «model · window»: a «Model» list comes first and the windows are
// those of the model chosen; with one model nothing of this shows. The horizon is written in minutes, or in seconds
// when the horizon of the window chosen (or of the session on view, for its own window) is not a whole number of
// minutes (the reference run of model 1.1 is 90 s).

import { useEffect, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { presetLabel } from "../../app/sessionModel";
import { DEFAULT_MODEL, modelOfPreset, modelsOf } from "../../core/api";
import { useI18n } from "../../i18n";
import { modelName } from "../../screens/lab/models";
import { FormRow, NumberField } from "../../screens/lab/controls";
import { catalog, LAST_OPEN_DAY, sessionWindows, useLab } from "../../screens/lab/labState";
import { overridesOf } from "../../screens/lab/params";
import { Button, Select } from "../../ui";

/** Seconds per unit of the horizon field: 60 (minutes) unless one of these horizons is not a whole number of minutes. */
export function horizonUnitOf(...horizonsS: number[]): 60 | 1 {
  return horizonsS.every((seconds) => !Number.isFinite(seconds) || seconds % 60 === 0) ? 60 : 1;
}

export function NewSessionBlock({ disabled }: { disabled: boolean }): ReactElement | null {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => state.hello);
  const meta = useLab((state) => state.meta);
  const draft = useLab((state) => state.draft);
  const status = useLab((state) => state.newSession);
  const allWindows = sessionWindows(meta);
  const models = modelsOf(meta).filter((model) => allWindows.some((candidate) => modelOfPreset(candidate) === model.id));
  const currentPreset = hello?.session.spec.preset ?? "";
  const currentModel = hello?.session.spec.model ?? modelOfPreset(allWindows.find((candidate) => candidate.id === currentPreset));
  const currentSeconds = hello ? Math.round(hello.session.horizon_ns / 1e9) : Number.NaN;
  const [model, setModel] = useState(currentModel);
  const [preset, setPreset] = useState(currentPreset);
  const [seconds, setSeconds] = useState(currentSeconds);
  // A new session on view: the choice starts again from it.
  useEffect(() => {
    setModel(currentModel);
    setPreset(currentPreset);
    setSeconds(currentSeconds);
  }, [currentModel, currentPreset, currentSeconds]);
  const chosenModel = models.find((candidate) => candidate.id === model) ?? models[0];
  const windows = models.length > 1 ? allWindows.filter((candidate) => modelOfPreset(candidate) === chosenModel?.id) : allWindows;
  if (windows.length === 0 || !hello) return null;

  const chosen = windows.find((candidate) => candidate.id === preset) ?? windows[0];
  const unit = horizonUnitOf(chosen.duration_s ?? 3600, chosen.id === currentPreset ? currentSeconds : Number.NaN);
  const value = seconds / unit;
  const maxValue = Math.max(1, Math.floor((chosen.max_duration_s ?? chosen.duration_s ?? 3600) / unit));
  const horizonOk = Number.isFinite(value) && Number.isInteger(value) && value >= 1 && value <= maxValue;
  // The changes of the list are parameters of the model on view: a session of another model starts from its preset.
  const overrides = (chosenModel?.id ?? DEFAULT_MODEL) === currentModel ? overridesOf(catalog(), draft) : {};
  const changes = Object.keys(overrides).length;
  const busy = status.state === "sending";
  const request = {
    preset: chosen.id,
    duration_s: seconds,
    overrides,
    probes: hello.session.spec.probes ?? true,
    seats: hello.session.spec.seats.length,
  };
  const statusText =
    status.state === "sending"
      ? t("lab.newSession.creating")
      : status.state === "invalid"
        ? t("lab.newSession.invalid")
        : status.state === "failed"
          ? t("lab.newSession.failed", { reason: status.reason })
          : status.state === "lost"
            ? t(status.previous ? "lab.newSession.lost" : "lab.newSession.lostBare", { reason: status.reason })
          : status.state === "confirm"
            ? t("lab.newSession.confirm")
            : null;
  return (
    <div className="ml-lab-newsession" data-testid="lab-new-session-block">
      {models.length > 1 && (
        <FormRow label={t("model.label")}>
          <Select<string>
            label={t("model.label")}
            value={chosenModel?.id ?? DEFAULT_MODEL}
            size="bar"
            options={models.map((candidate) => ({ value: candidate.id, label: modelName(candidate.id, meta, t) }))}
            onChange={(id) => {
              setModel(id);
              const first = allWindows.find((candidate) => modelOfPreset(candidate) === id);
              if (first) {
                setPreset(first.id);
                setSeconds(first.duration_s ?? 3600);
              }
              useLab.getState().cancelNewSession();
            }}
            testId="lab-new-model"
          />
        </FormRow>
      )}
      <FormRow label={t("lab.newSession.window")}>
        <Select<string>
          label={t("lab.newSession.window")}
          value={chosen.id}
          size="bar"
          options={windows.map((candidate) => ({
            value: candidate.id,
            label: candidate.id === currentPreset ? t("lab.newSession.currentOption", { label: presetLabel(candidate.id, candidate.label, t) }) : presetLabel(candidate.id, candidate.label, t),
          }))}
          onChange={(id) => {
            setPreset(id);
            const next = windows.find((candidate) => candidate.id === id);
            setSeconds(id === currentPreset ? currentSeconds : (next?.duration_s ?? 3600));
            useLab.getState().cancelNewSession();
          }}
          testId="lab-new-window"
        />
      </FormRow>
      <FormRow
        label={t("lab.newSession.horizon")}
        error={horizonOk ? null : t(unit === 60 ? "lab.newSession.horizonRange" : "lab.newSession.horizonRangeSeconds", { lo: fmt.integer(1), hi: fmt.integer(maxValue) })}
      >
        <NumberField
          label={t("lab.newSession.horizon")}
          value={value}
          decimals={0}
          unit={t(unit === 60 ? "lab.newSession.minutes" : "lab.newSession.seconds")}
          invalid={!horizonOk}
          onChange={(next) => {
            setSeconds(next * unit);
            // What was asked to be confirmed is no longer what would be created.
            if (useLab.getState().newSession.state === "confirm") useLab.getState().cancelNewSession();
          }}
          testId="lab-new-horizon"
        />
      </FormRow>
      <p className="ml-lab-param__note">{t("lab.newSession.note", { day: LAST_OPEN_DAY })}</p>
      <div className="ml-lab-newsession__actions">
        {status.state === "confirm" ? (
          <>
            <Button label={t("lab.newSession.closeAndCreate")} variant="primary" size="bar" disabled={disabled || busy || !horizonOk} onClick={() => void useLab.getState().startSession(request, true)} testId="lab-new-confirm">
              {t("lab.newSession.closeAndCreate")}
            </Button>
            <Button label={t("lab.newSession.cancel")} size="bar" onClick={() => useLab.getState().cancelNewSession()} testId="lab-new-cancel">
              {t("lab.newSession.cancel")}
            </Button>
          </>
        ) : status.state === "lost" && status.previous ? (
          <>
            <Button label={t("lab.newSession.reopen")} variant="primary" size="bar" onClick={() => void useLab.getState().reopenPrevious()} testId="lab-new-reopen">
              {t("lab.newSession.reopen")}
            </Button>
            <Button label={t("lab.newSession.cancel")} size="bar" onClick={() => useLab.getState().cancelNewSession()} testId="lab-new-cancel">
              {t("lab.newSession.cancel")}
            </Button>
          </>
        ) : (
          <Button label={t("lab.newSession.create")} size="bar" disabled={disabled || busy || !horizonOk} onClick={() => void useLab.getState().startSession(request)} testId="lab-new-create">
            {t("lab.newSession.create")}
            {changes > 0 && <span className="ml-lab-count">{fmt.integer(changes)}</span>}
          </Button>
        )}
      </div>
      {statusText && (
        <p
          className={`ml-lab-param__note${status.state === "invalid" || status.state === "failed" || status.state === "lost" ? " ml-lab-params__note--alert" : ""}`}
          role={status.state === "invalid" || status.state === "failed" || status.state === "lost" ? "alert" : "status"}
          title={status.state === "invalid" ? status.errors.join(" · ") : undefined}
          data-testid="lab-new-status"
        >
          {statusText}
        </p>
      )}
    </div>
  );
}
