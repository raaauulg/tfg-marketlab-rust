// «Nueva sesión», at the foot of the Sesiones screen: preset (model), window, seed, horizon, own desk and fast
// warm-up, made on the local server with the Laboratorio's `startSession` (the same checks, the same confirmation to
// close the open session) and shown in Mercado once it is on view.

import { useEffect, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { canSimulate, useDeployment } from "../../app/deployment";
import { modelShort, presetLabel } from "../../app/sessionModel";
import { useUi } from "../../app/uiState";
import { DEFAULT_MODEL, modelOfPreset, modelsOf, type CreateSessionRequest, type PresetInfo } from "../../core/api";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { usePanelHelpContent } from "../../panels/shared/PanelFrame";
import { NumberField } from "../lab/controls";
import { sessionWindows, useLab } from "../lab/labState";
import { Button, HelpButton, InfoIcon, Select } from "../../ui";
import { disabledReason } from "./Detail";
import { horizonText, windowShort } from "./present";

/** The largest seed the form takes. */
export const MAX_SEED = 4_294_967_295;
/** Horizons offered (s), besides the window's own; only those within its longest are kept. */
const HORIZONS_S = [600, 1800, 3600, 7200, 21_600];

/** The horizons a window offers, in order, with its own default among them. */
export function horizonsOf(window: PresetInfo): number[] {
  const longest = window.max_duration_s ?? window.duration_s ?? 3600;
  const set = new Set(HORIZONS_S.filter((s) => s <= longest));
  if (window.duration_s) set.add(window.duration_s);
  return [...set].sort((a, b) => a - b);
}

/** The request of the form, as `POST /api/sessions` takes it. */
export function newSessionRequest(window: PresetInfo, seed: number, horizonS: number, desk: boolean, warmup: boolean): CreateSessionRequest {
  return { preset: window.id, seed, duration_s: horizonS, warmup_s: warmup ? (window.warmup_s ?? 0) : 0, seats: desk ? 1 : 0 };
}

/** A two-state switch with its label at its right, as the design draws «Mesa propia». */
export function Switch({ label, checked, onChange, disabled, testId }: { label: string; checked: boolean; onChange(checked: boolean): void; disabled?: boolean; testId?: string }): ReactElement {
  return (
    <button type="button" role="switch" aria-checked={checked} className="ml-switch" disabled={disabled} onClick={() => onChange(!checked)} data-testid={testId}>
      <span className="ml-switch__track" aria-hidden="true">
        <span className="ml-switch__knob" />
      </span>
      <span className="ml-switch__label">{label}</span>
    </button>
  );
}

/** A window as the list names it: «21-sep 12Z», the reference run marked as such, the synthetic perpetual by name. */
export function windowOption(window: PresetInfo, t: Translate): string {
  if (!window.window || window.window === "synthetic") return presetLabel(window.id, window.label, t);
  const label = windowShort(window.window, t);
  return window.id.startsWith("referencia") ? t("sessions.new.windowReference", { label }) : label;
}

function modelOption(id: string, experimental: boolean, t: Translate): string {
  return t(experimental ? "sessions.new.experimental" : "sessions.new.reference", { model: modelShort(id, null, t) });
}

function noteOf(desk: boolean, warmup: boolean, window: PresetInfo, fmt: Formatters, t: Translate): string {
  const first = t(desk ? "sessions.new.noteDesk" : "sessions.new.notePure");
  const warm = window.warmup_s ?? 0;
  const second = warmup && warm > 0 ? t("sessions.new.noteWarmup", { s: fmt.integer(warm) }) : t("sessions.new.noteNoWarmup");
  return `${first} ${second}`;
}

export function NewSessionFooter(): ReactElement {
  const { t, fmt } = useI18n();
  const mode = useDeployment((state) => state.mode);
  const meta = useLab((state) => state.meta);
  const status = useLab((state) => state.newSession);
  const help = usePanelHelpContent("sessions-new", t("sessions.new.title"));
  const simulate = canSimulate(mode);
  useEffect(() => {
    if (simulate) void useLab.getState().loadMeta();
  }, [simulate]);
  const windows = sessionWindows(meta);
  const models = modelsOf(meta).filter((model) => windows.some((candidate) => modelOfPreset(candidate) === model.id));
  const [model, setModel] = useState<string | null>(null);
  const chosenModel = models.find((candidate) => candidate.id === model) ?? models[0];
  const modelWindows = windows.filter((candidate) => modelOfPreset(candidate) === (chosenModel?.id ?? DEFAULT_MODEL));
  const fallback = modelWindows.find((candidate) => candidate.default) ?? modelWindows[0];
  const [presetId, setPresetId] = useState<string | null>(null);
  const window = modelWindows.find((candidate) => candidate.id === presetId) ?? fallback;
  const [seed, setSeed] = useState<number | null>(null);
  const [horizon, setHorizon] = useState<number | null>(null);
  const [desk, setDesk] = useState(false);
  const [warmup, setWarmup] = useState(true);
  const reason = disabledReason(mode, "simulator", t);
  const busy = status.state === "sending";

  const seedValue = seed ?? window?.seed ?? 1;
  const seedOk = Number.isInteger(seedValue) && seedValue >= 0 && seedValue <= MAX_SEED;
  const horizons = window ? horizonsOf(window) : [];
  const horizonValue = horizon !== null && horizons.includes(horizon) ? horizon : (window?.duration_s ?? horizons[0] ?? 3600);
  const request = window ? newSessionRequest(window, seedValue, horizonValue, desk, warmup) : null;

  const create = async (closeCurrent: boolean): Promise<void> => {
    if (!request) return;
    const before = useApp.getState().hello?.session.id;
    await useLab.getState().startSession(request, closeCurrent);
    const after = useApp.getState();
    if (useLab.getState().newSession.state === "idle" && after.kind === "live" && after.hello?.session.id !== before) useUi.getState().setScreen("mercado");
  };
  const reset = () => {
    if (useLab.getState().newSession.state !== "idle") useLab.getState().cancelNewSession();
  };

  const statusText =
    status.state === "sending"
      ? t("sessions.new.creating")
      : status.state === "invalid"
        ? t("lab.newSession.invalid")
        : status.state === "failed"
          ? t("lab.newSession.failed", { reason: status.reason })
          : status.state === "lost"
            ? t(status.previous ? "lab.newSession.lost" : "lab.newSession.lostBare", { reason: status.reason })
            : status.state === "confirm"
              ? t("lab.newSession.confirm")
              : null;
  const alert = status.state === "invalid" || status.state === "failed" || status.state === "lost";
  const off = reason !== null || !window;

  return (
    <section className="ml-sess-new" aria-label={t("sessions.new.title")} data-testid="sessions-new">
      <header className="ml-sess-bar">
        <h2 className="ml-sess-caps">{t("sessions.new.title")}</h2>
        <span className="ml-sess-muted">{t("sessions.new.subtitle")}</span>
        <span className="ml-sess-grow" />
        <HelpButton label={t("sessions.new.help")} content={help} />
      </header>
      {reason !== null ? (
        <p className="ml-sess-new__off" data-testid="new-disabled">
          <InfoIcon size={12} />
          <span>{reason}</span>
        </p>
      ) : !window ? (
        <p className="ml-sess-new__off" data-testid="new-disabled">
          <InfoIcon size={12} />
          <span>{meta ? t("sessions.new.unavailable") : t("sessions.loading")}</span>
        </p>
      ) : (
        <>
          <div className="ml-sess-new__row">
            <label className="ml-sess-new__field ml-sess-new__field--preset">
              <span className="ml-sess-label">{t("sessions.new.preset")}</span>
              <Select<string>
                label={t("sessions.new.preset")}
                size="bar"
                value={chosenModel?.id ?? DEFAULT_MODEL}
                options={(models.length > 0 ? models : [{ id: DEFAULT_MODEL, experimental: false }]).map((candidate) => ({ value: candidate.id, label: modelOption(candidate.id, candidate.experimental === true, t) }))}
                onChange={(id) => {
                  setModel(id);
                  setPresetId(null);
                  setSeed(null);
                  setHorizon(null);
                  reset();
                }}
                testId="new-model"
              />
            </label>
            <label className="ml-sess-new__field ml-sess-new__field--window">
              <span className="ml-sess-label">{t("sessions.new.window")}</span>
              <Select<string>
                label={t("sessions.new.window")}
                size="bar"
                value={window.id}
                options={modelWindows.map((candidate) => ({ value: candidate.id, label: windowOption(candidate, t) }))}
                onChange={(id) => {
                  setPresetId(id);
                  setSeed(null);
                  setHorizon(null);
                  reset();
                }}
                testId="new-window"
              />
            </label>
            <label className="ml-sess-new__field ml-sess-new__field--seed">
              <span className="ml-sess-label">{t("sessions.new.seed")}</span>
              <NumberField
                label={t("sessions.new.seed")}
                value={seedValue}
                decimals={0}
                invalid={!seedOk}
                onChange={(next) => {
                  setSeed(next);
                  reset();
                }}
                testId="new-seed"
              />
            </label>
            <label className="ml-sess-new__field ml-sess-new__field--horizon">
              <span className="ml-sess-label">{t("sessions.new.horizon")}</span>
              <Select<number>
                label={t("sessions.new.horizon")}
                size="bar"
                value={horizonValue}
                options={horizons.map((s) => ({ value: s, label: horizonText(s * 1e9, fmt, t) }))}
                onChange={(s) => {
                  setHorizon(s);
                  reset();
                }}
                testId="new-horizon"
              />
            </label>
            <Switch
              label={t("sessions.new.desk")}
              checked={desk}
              onChange={(next) => {
                setDesk(next);
                reset();
              }}
              testId="new-desk"
            />
            <Switch
              label={t("sessions.new.warmup")}
              checked={warmup}
              disabled={(window.warmup_s ?? 0) <= 0}
              onChange={(next) => {
                setWarmup(next);
                reset();
              }}
              testId="new-warmup"
            />
            <span className="ml-sess-grow" />
            {status.state === "confirm" ? (
              <>
                <Button label={t("lab.newSession.cancel")} size="bar" onClick={() => useLab.getState().cancelNewSession()} testId="new-cancel">
                  {t("lab.newSession.cancel")}
                </Button>
                <Button label={t("lab.newSession.closeAndCreate")} size="bar" variant="primary" disabled={busy || !seedOk} onClick={() => void create(true)} testId="new-confirm">
                  {t("lab.newSession.closeAndCreate")}
                </Button>
              </>
            ) : status.state === "lost" && status.previous ? (
              <Button label={t("lab.newSession.reopen")} size="bar" variant="primary" onClick={() => void useLab.getState().reopenPrevious()} testId="new-reopen">
                {t("lab.newSession.reopen")}
              </Button>
            ) : (
              <button type="button" className="ml-sess-create" disabled={off || busy || !seedOk} onClick={() => void create(false)} data-testid="new-create">
                {t("sessions.new.create")}
              </button>
            )}
          </div>
          <p className={`ml-sess-new__note${alert ? " ml-sess-new__note--alert" : ""}`} role={alert ? "alert" : "status"} data-testid="new-status">
            <InfoIcon size={12} />
            <span>{!seedOk ? t("sessions.new.seedRange", { max: fmt.integer(MAX_SEED) }) : (statusText ?? noteOf(desk, warmup, window, fmt, t))}</span>
          </p>
        </>
      )}
    </section>
  );
}
