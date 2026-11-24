// «Semilla, ventana y mesa»: the window and the horizon of a session are fixed when it is created (a `respec`
// keeps them), so changing them is a new session with the values of the list: `POST /api/sessions` with the
// preset of the window, the horizon, the changes of the list and the session's probes and seats. Only windows
// whose inputs are on or before the last open day are offered.

import { useEffect, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { useI18n } from "../../i18n";
import { FormRow, NumberField } from "../../screens/lab/controls";
import { catalog, LAST_OPEN_DAY, sessionWindows, useLab } from "../../screens/lab/labState";
import { overridesOf } from "../../screens/lab/params";
import { Button, Select } from "../../ui";

export function NewSessionBlock({ disabled }: { disabled: boolean }): ReactElement | null {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => state.hello);
  const meta = useLab((state) => state.meta);
  const draft = useLab((state) => state.draft);
  const status = useLab((state) => state.newSession);
  const windows = sessionWindows(meta);
  const currentPreset = hello?.session.spec.preset ?? "";
  const currentMinutes = hello ? Math.round(hello.session.horizon_ns / 60e9) : Number.NaN;
  const [preset, setPreset] = useState(currentPreset);
  const [minutes, setMinutes] = useState(currentMinutes);
  // A new session on view: the choice starts again from it.
  useEffect(() => {
    setPreset(currentPreset);
    setMinutes(currentMinutes);
  }, [currentPreset, currentMinutes]);
  if (windows.length === 0 || !hello) return null;

  const chosen = windows.find((candidate) => candidate.id === preset) ?? windows[0];
  const maxMinutes = Math.max(1, Math.floor((chosen.max_duration_s ?? chosen.duration_s ?? 3600) / 60));
  const horizonOk = Number.isFinite(minutes) && Number.isInteger(minutes) && minutes >= 1 && minutes <= maxMinutes;
  const overrides = overridesOf(catalog(), draft);
  const changes = Object.keys(overrides).length;
  const busy = status.state === "sending";
  const request = {
    preset: chosen.id,
    duration_s: minutes * 60,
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
          : status.state === "confirm"
            ? t("lab.newSession.confirm")
            : null;
  return (
    <div className="ml-lab-newsession" data-testid="lab-new-session-block">
      <FormRow label={t("lab.newSession.window")}>
        <Select<string>
          label={t("lab.newSession.window")}
          value={chosen.id}
          size="bar"
          options={windows.map((candidate) => ({
            value: candidate.id,
            label: candidate.id === currentPreset ? t("lab.newSession.currentOption", { label: candidate.label ?? candidate.id }) : (candidate.label ?? candidate.id),
          }))}
          onChange={(id) => {
            setPreset(id);
            const next = windows.find((candidate) => candidate.id === id);
            setMinutes(id === currentPreset ? currentMinutes : Math.round((next?.duration_s ?? 3600) / 60));
            useLab.getState().cancelNewSession();
          }}
          testId="lab-new-window"
        />
      </FormRow>
      <FormRow label={t("lab.newSession.horizon")} error={horizonOk ? null : t("lab.newSession.horizonRange", { lo: fmt.integer(1), hi: fmt.integer(maxMinutes) })}>
        <NumberField label={t("lab.newSession.horizon")} value={minutes} decimals={0} unit={t("lab.newSession.minutes")} invalid={!horizonOk} onChange={setMinutes} testId="lab-new-horizon" />
      </FormRow>
      <p className="ml-lab-param__note">{t("lab.newSession.note", { day: LAST_OPEN_DAY })}</p>
      <div className="ml-lab-newsession__actions">
        {status.state === "confirm" ? (
          <>
            <Button label={t("lab.newSession.closeAndCreate")} variant="primary" size="bar" disabled={busy} onClick={() => void useLab.getState().startSession(request, true)} testId="lab-new-confirm">
              {t("lab.newSession.closeAndCreate")}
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
          className={`ml-lab-param__note${status.state === "invalid" || status.state === "failed" ? " ml-lab-params__note--alert" : ""}`}
          role={status.state === "invalid" || status.state === "failed" ? "alert" : "status"}
          title={status.state === "invalid" ? status.errors.join(" · ") : undefined}
          data-testid="lab-new-status"
        >
          {statusText}
        </p>
      )}
    </div>
  );
}
