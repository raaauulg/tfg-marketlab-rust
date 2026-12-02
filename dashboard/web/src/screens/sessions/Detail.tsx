// The detail of the row chosen: what it is (source, window, seed, horizon, desk, warm-up, parameters), its injections,
// its hashes and its verification, what can be done with it (play it, open it again in the Laboratorio, duplicate it,
// rename and describe it, remove it) and its exports. What needs the simulator or the server is disabled, with the
// reason, where the page runs without them.

import { Popover } from "radix-ui";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { canManageLibrary, canSimulate, useDeployment, type DeploymentMode } from "../../app/deployment";
import { modelShort, sessionInfoName, sessionName } from "../../app/sessionModel";
import { useApp } from "../../app/appState";
import type { RecordingInjection, RecordingRow } from "../../core/api";
import { useI18n, type Formatters, type MessageKey, type Translate } from "../../i18n";
import { usePanelHelpContent } from "../../panels/shared/PanelFrame";
import { modelName } from "../lab/models";
import { useLive } from "../../studies/live";
import { STUDIES } from "../../studies/registry";
import { Button, EditIcon, HelpButton, PlayIcon, readTheme, TrashIcon } from "../../ui";
import { estimateExports, type StudyChoice } from "./exports";
import { absoluteUrl, decodeExport, downloadRecording, saveFile, specFile, type ExportChoice, EXPORT_CHOICES } from "./exportRunner";
import {
  canVerify,
  hasDesk,
  horizonNs,
  injectionsOf,
  liveDeskInboundNs,
  liveInjectionsOf,
  MAX_DESCRIPTION,
  paramsChanged,
  quantumNs,
  RECORDING_NAME,
  recordedNs,
  seedOf,
  sourceOf,
  verificationOf,
  windowOf,
  type LiveRow,
} from "./library";
import { openLive, playRecording, refusalOf, useLibrary, type Refusal } from "./libraryState";
import { horizonText, injectionText, longHash, recordedWhen, refusalText, rowName, sizeText, verificationSentence, windowShort } from "./present";
import { VerificationIcon } from "./Table";

/** Why an action that needs the simulator (or the server) is not offered here; null when it is. */
export function disabledReason(mode: DeploymentMode, needs: "simulator" | "server", t: Translate): string | null {
  if (needs === "simulator" ? canSimulate(mode) : canManageLibrary(mode)) return null;
  if (mode === "static") return t("deploy.disabled.static");
  if (mode === "offline") return t("deploy.disabled.offline");
  return t("deploy.disabled.none");
}

function Section({ title, children, testId }: { title: string; children: ReactNode; testId?: string }): ReactElement {
  return (
    <section className="ml-sess-detail__section" data-testid={testId}>
      <h3 className="ml-sess-caps">{title}</h3>
      {children}
    </section>
  );
}

function Pairs({ items }: { items: Array<[string, string]> }): ReactElement {
  return (
    <dl className="ml-sess-pairs">
      {items.map(([label, value]) => (
        <div className="ml-sess-pairs__row" key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The studies open in the page (their runs), or none. */
function openStudies(): StudyChoice[] {
  const runs = useLive.getState().live?.engine.runs ?? [];
  return runs.map((run) => ({ id: run.def.id, params: run.params }));
}

function useOpenStudies(): StudyChoice[] {
  const live = useLive((state) => state.live);
  const [, bump] = useState(0);
  useEffect(() => {
    const id = setInterval(() => bump((n) => n + 1), 2000);
    return () => clearInterval(id);
  }, []);
  void live;
  return openStudies();
}

function msOf(ns: number, fmt: Formatters): string {
  const ms = ns / 1e6;
  return Number.isInteger(ms) ? fmt.integer(ms) : fmt.fixed(ms, 1);
}

/** The injections of a recording or of a live session, in order; `inboundNs` the latency of its desk, if it has one. */
function InjectionList({ injections, inboundNs }: { injections: readonly RecordingInjection[]; inboundNs: number | null }): ReactElement {
  const { t, fmt } = useI18n();
  return (
    <Section title={t("sessions.detail.injections", { n: fmt.integer(injections.length) })} testId="detail-injections">
      {injections.length === 0 ? (
        <p className="ml-sess-note">{t("sessions.detail.noInjections")}</p>
      ) : (
        <ul className="ml-sess-injections">
          {injections.map((injection, i) => (
            <li key={`${injection.t_ns}-${i}`} className="ml-sess-injection">
              <span className="ml-sess-injection__time">{fmt.clock(injection.t_ns, 1)}</span>
              <span className="ml-sess-injection__text">{injectionText(injection, fmt, t)}</span>
              {injection.kind === "large_order" && inboundNs !== null && <span className="ml-sess-injection__latency">{t("sessions.injection.latency", { ms: msOf(inboundNs, fmt) })}</span>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function pairsOf(row: RecordingRow, fmt: Formatters, t: Translate): Array<[string, string]> {
  const source = sourceOf(row);
  const modelId = typeof row.model === "string" ? row.model : "c99h1";
  const model = modelShort(modelId, null, t);
  const named = `${modelName(modelId, null, t)} (${modelId.toUpperCase()})`;
  const window = windowOf(row);
  const items: Array<[string, string]> = [];
  items.push([
    t("sessions.detail.source"),
    source === "real" ? t("sessions.detail.sourceReal") : source === "compare" ? t("sessions.detail.sourceCompare", { model: named }) : t("sessions.detail.sourceSim", { model: named }),
  ]);
  items.push([
    t("sessions.detail.window"),
    window === "synthetic" ? t("sessions.detail.windowSynthetic") : window ? (row.reference_tape === "real" ? t("sessions.detail.windowReal", { window: windowShort(window, t) }) : windowShort(window, t)) : t("sessions.none"),
  ]);
  const span = row.span ?? row.compare;
  if (span) items.push([t("sessions.detail.horizon"), t("sessions.detail.span", { from: fmt.axisTime(span.from_ns / 1e9), to: fmt.axisTime(span.to_ns / 1e9) })]);
  const seed = seedOf(row);
  if (source !== "real") items.push([t("sessions.detail.seed"), seed === null ? t("sessions.none") : fmt.integer(seed)]);
  const horizon = horizonNs(row);
  const recorded = recordedNs(row);
  if (!span && horizon !== null) {
    items.push([
      t("sessions.detail.horizon"),
      recorded !== null && Math.abs(recorded - horizon) > quantumNs(row) / 2 ? t("sessions.detail.horizonRecorded", { horizon: horizonText(horizon, fmt, t), recorded: horizonText(recorded, fmt, t) }) : horizonText(horizon, fmt, t),
    ]);
  }
  if (source !== "real") {
    const desk = row.desk;
    items.push([
      t("sessions.detail.desk"),
      hasDesk(row) && desk
        ? desk.seats > 1
          ? t("sessions.detail.deskSeats", { n: fmt.integer(desk.seats), ms: msOf(desk.inbound_ns, fmt) })
          : t("sessions.detail.deskYes", { ms: msOf(desk.inbound_ns, fmt) })
        : t("sessions.detail.deskNo"),
    ]);
    const warmup = typeof row.warmup_ns === "number" ? row.warmup_ns : 0;
    items.push([t("sessions.detail.warmup"), warmup > 0 ? t("sessions.detail.warmupFast", { s: fmt.integer(warmup / 1e9) }) : t("sessions.detail.warmupNone")]);
    const params = paramsChanged(row);
    items.push([
      t("sessions.detail.params"),
      params.length === 0 ? t("sessions.detail.paramsNone", { model }) : params.length === 1 ? `${t("sessions.detail.paramsOne")} · ${params[0].id}` : `${t("sessions.detail.paramsSome", { n: fmt.integer(params.length) })} · ${params.map((p) => p.id).join(", ")}`,
    ]);
  }
  items.push([t("sessions.detail.file"), row.name]);
  return items;
}

/** The rename and description form. */
function EditForm({ row, onDone }: { row: RecordingRow; onDone(): void }): ReactElement {
  const { t, fmt } = useI18n();
  const [name, setName] = useState(row.name);
  const [description, setDescription] = useState(typeof row.description === "string" ? row.description : "");
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);
  const nameOk = RECORDING_NAME.test(name);
  const descriptionOk = description.length <= MAX_DESCRIPTION;
  const save = async (): Promise<void> => {
    if (!nameOk || !descriptionOk) return;
    setBusy(true);
    const change: { name?: string; description?: string | null } = {};
    if (name !== row.name) change.name = name;
    if (description !== (row.description ?? "")) change.description = description.trim() === "" ? null : description;
    const answer = Object.keys(change).length === 0 ? null : await useLibrary.getState().update(row.name, change);
    setBusy(false);
    if (answer) setRefusal(answer);
    else onDone();
  };
  return (
    <form
      className="ml-sess-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      data-testid="edit-form"
    >
      <label className="ml-sess-form__field">
        <span>{t("sessions.edit.name")}</span>
        <input className="ml-input ml-sess-form__input" value={name} spellCheck={false} onChange={(event) => setName(event.target.value)} aria-invalid={!nameOk || undefined} data-testid="edit-name" />
      </label>
      {!nameOk && <p className="ml-sess-form__error" role="alert">{t("sessions.edit.badName")}</p>}
      <label className="ml-sess-form__field">
        <span>{t("sessions.edit.description")}</span>
        <textarea className="ml-input ml-sess-form__area" value={description} rows={3} onChange={(event) => setDescription(event.target.value)} aria-invalid={!descriptionOk || undefined} data-testid="edit-description" />
      </label>
      {!descriptionOk && <p className="ml-sess-form__error" role="alert">{t("sessions.edit.tooLong", { n: fmt.integer(MAX_DESCRIPTION) })}</p>}
      {refusal && (
        <p className="ml-sess-form__error" role="alert" data-testid="edit-error">
          {refusalText(refusal, fmt, t, row.name)}
        </p>
      )}
      <div className="ml-sess-form__actions">
        <button type="submit" className="ml-btn ml-btn--bar ml-btn--primary" disabled={busy || !nameOk || !descriptionOk} data-testid="edit-save">
          {t("sessions.edit.save")}
        </button>
        <Button label={t("sessions.edit.cancel")} size="bar" onClick={onDone} testId="edit-cancel">
          {t("sessions.edit.cancel")}
        </Button>
      </div>
    </form>
  );
}

function DeleteConfirm({ row, onDone }: { row: RecordingRow; onDone(): void }): ReactElement {
  const t = useI18n((state) => state.t);
  return (
    <div className="ml-sess-confirm" role="alertdialog" aria-label={t("sessions.detail.deleteTitle")} data-testid="delete-confirm">
      <p className="ml-sess-confirm__text">{t("sessions.delete.confirm", { name: row.name })}</p>
      <div className="ml-sess-form__actions">
        <Button
          label={t("sessions.delete.yes")}
          size="bar"
          variant="primary"
          onClick={() => {
            void useLibrary.getState().remove(row.name).then(onDone);
          }}
          testId="delete-yes"
        >
          {t("sessions.delete.yes")}
        </Button>
        <Button label={t("sessions.delete.no")} size="bar" onClick={onDone} testId="delete-no">
          {t("sessions.delete.no")}
        </Button>
      </div>
    </div>
  );
}

function Duplicate({ row, reason }: { row: RecordingRow; reason: string | null }): ReactElement {
  const t = useI18n((state) => state.t);
  const injections = injectionsOf(row).length;
  const label = t("sessions.detail.duplicate");
  if (reason || injections === 0) {
    return (
      <Button label={label} title={reason ?? label} size="bar" disabled={reason !== null} onClick={() => void useLibrary.getState().reopen(row.name, false, "mercado")} testId="detail-duplicate">
        {label}
      </Button>
    );
  }
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="ml-btn ml-btn--bar" aria-label={label} title={label} data-testid="detail-duplicate">
          {label}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover ml-sess-menu" side="bottom" align="start" sideOffset={readTheme().space2} data-testid="duplicate-menu">
          <Popover.Close asChild>
            <button type="button" className="ml-sess-menu__item" onClick={() => void useLibrary.getState().reopen(row.name, true, "mercado")} data-testid="duplicate-with">
              {t("sessions.detail.duplicateWith")}
            </button>
          </Popover.Close>
          <Popover.Close asChild>
            <button type="button" className="ml-sess-menu__item" onClick={() => void useLibrary.getState().reopen(row.name, false, "mercado")} data-testid="duplicate-without">
              {t("sessions.detail.duplicateWithout")}
            </button>
          </Popover.Close>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Files each export writes. */
const FILES: Record<ExportChoice, number> = { mlrec: 1, spec: 1, tapeBook: 2, studies: 1 };

function Exports({ row }: { row: RecordingRow }): ReactElement {
  const { t, fmt } = useI18n();
  const studies = useOpenStudies();
  const chosenStudies = studies.length > 0 ? studies : [...STUDIES.keys()].map((id) => ({ id }));
  const studyColumns = chosenStudies.reduce((sum, choice) => sum + (STUDIES.get(choice.id)?.outputs.length ?? 0), 0);
  const [picked, setPicked] = useState<Record<ExportChoice, boolean>>({ mlrec: true, spec: false, tapeBook: true, studies: false });
  const [state, setState] = useState<{ phase: "idle" } | { phase: "running"; fraction: number } | { phase: "done"; files: string[] } | { phase: "failed"; reason: string }>({ phase: "idle" });
  useEffect(() => setState({ phase: "idle" }), [row.name]);
  const url = typeof row.url === "string" && row.url ? row.url : useLibrary.getState().api.recordingUrl(row.name);
  const readable = !row.error;
  const recorded = recordedNs(row) ?? 0;
  const estimate = estimateExports(row.bytes ?? 0, recorded, quantumNs(row), studyColumns, 900 + JSON.stringify(row.injections ?? []).length + JSON.stringify(row.params ?? []).length);
  const sizes: Record<ExportChoice, number> = { mlrec: estimate.mlrec, spec: estimate.spec, tapeBook: estimate.tapeBook, studies: estimate.studies };
  const choices = EXPORT_CHOICES.filter((choice) => picked[choice]);
  const files = choices.reduce((sum, choice) => sum + FILES[choice], 0);
  const total = choices.reduce((sum, choice) => sum + sizes[choice], 0);
  const running = state.phase === "running";
  const run = async (): Promise<void> => {
    const written: string[] = [];
    try {
      setState({ phase: "running", fraction: 0 });
      const steps = choices.length;
      let step = 0;
      for (const choice of choices) {
        const report = (fraction: number) => setState({ phase: "running", fraction: (step + fraction) / steps });
        if (choice === "mlrec") {
          downloadRecording(row, url);
          written.push(row.name);
        } else if (choice === "spec") {
          const file = await specFile(row, url);
          saveFile(file.blob, file.name);
          written.push(file.name);
        } else {
          const out = await decodeExport(choice, row, absoluteUrl(url), chosenStudies, report);
          for (const file of out) {
            saveFile(file.blob, file.name);
            written.push(file.name);
          }
        }
        step++;
        report(0);
      }
      setState({ phase: "done", files: written });
    } catch (error) {
      setState({ phase: "failed", reason: error instanceof Error ? error.message : String(error) });
    }
  };
  const label = (choice: ExportChoice): MessageKey => `sessions.export.${choice}` as MessageKey;
  const note = (choice: ExportChoice): string =>
    choice === "studies"
      ? t(studies.length > 0 ? "sessions.export.studiesNote" : "sessions.export.studiesNoneOpen", { n: fmt.integer(chosenStudies.length) })
      : t(`sessions.export.${choice}Note` as MessageKey);
  return (
    <Section title={t("sessions.detail.export")} testId="detail-export">
      <div className="ml-sess-exports">
        {EXPORT_CHOICES.map((choice) => (
          <label key={choice} className="ml-sess-export" data-checked={picked[choice] || undefined} data-testid={`export-${choice}`}>
            <input type="checkbox" checked={picked[choice]} disabled={!readable || running} onChange={(event) => setPicked({ ...picked, [choice]: event.target.checked })} />
            <span className="ml-sess-export__text">
              <span className="ml-sess-export__name">{t(label(choice))}</span>
              <span className="ml-sess-export__note">{note(choice)}</span>
            </span>
            <span className="ml-sess-export__size" data-testid={`export-${choice}-size`}>
              {choice === "mlrec" ? sizeText(sizes[choice], fmt, t) : t("sessions.export.approx", { size: sizeText(sizes[choice], fmt, t) })}
            </span>
          </label>
        ))}
      </div>
      <button type="button" className="ml-sess-export-go" disabled={!readable || running || files === 0} onClick={() => void run()} data-testid="export-go">
        {running
          ? t("sessions.detail.exporting", { pct: fmt.integer(Math.floor(state.fraction * 100)) })
          : files === 0
            ? t("sessions.detail.exportNone")
            : t(files === 1 ? "sessions.detail.exportButtonOne" : "sessions.detail.exportButton", { n: fmt.integer(files), size: sizeText(total, fmt, t) })}
      </button>
      {state.phase === "done" && (
        <p className="ml-sess-note" role="status" data-testid="export-done">
          {t("sessions.detail.exported", { files: state.files.join(", ") })}
        </p>
      )}
      {state.phase === "failed" && (
        <p className="ml-sess-note ml-sess-note--alert" role="alert" data-testid="export-failed">
          {t("sessions.detail.exportFailed", { reason: state.reason })}
        </p>
      )}
    </Section>
  );
}

function Hashes({ row, mode }: { row: RecordingRow; mode: DeploymentMode }): ReactElement {
  const { t, fmt } = useI18n();
  const view = verificationOf(row);
  const hashes = row.hashes;
  const simReason = disabledReason(mode, "simulator", t);
  const running = view.kind === "running";
  const checked = row.verification?.checked_s;
  const when = recordedWhen(checked, new Date(), t);
  return (
    <Section title={t("sessions.detail.hashes")} testId="detail-hashes">
      {hashes ? (
        <dl className="ml-sess-pairs ml-sess-pairs--hash">
          <div className="ml-sess-pairs__row">
            <dt>{t("sessions.detail.logHash")}</dt>
            <dd className="ml-sess-mono" title={hashes.log_hash}>
              {longHash(hashes.log_hash)}
            </dd>
          </div>
          {hashes.econ_hash && (
            <div className="ml-sess-pairs__row">
              <dt>{t("sessions.detail.econHash")}</dt>
              <dd className="ml-sess-mono" title={hashes.econ_hash}>
                {longHash(hashes.econ_hash)}
              </dd>
            </div>
          )}
        </dl>
      ) : (
        <p className="ml-sess-note">{t("sessions.detail.noHashes")}</p>
      )}
      {hashes && hashes.final === false && typeof hashes.at_ns === "number" && <p className="ml-sess-note">{t("sessions.detail.hashNotFinal", { at: fmt.clock(hashes.at_ns, 1) })}</p>}
      {sourceOf(row) === "sim" && (
        <div className={`ml-sess-verdict ml-sess-verdict--${view.kind}`} data-testid="detail-verdict" data-state={view.kind}>
          <VerificationIcon view={view} />
          <p className="ml-sess-verdict__text">
            {verificationSentence(row, fmt, t)}
            {when && typeof row.verification?.wall_s === "number" && (view.kind === "identical" || view.kind === "reproducible" || view.kind === "mismatch")
              ? ` ${t("sessions.detail.verifyChecked", { when, s: fmt.fixed(row.verification.wall_s, row.verification.wall_s < 10 ? 1 : 0) })}`
              : ""}
          </p>
        </div>
      )}
      {running && (
        <div className="ml-sess-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor((view.progress ?? 0) * 100)} data-testid="verify-progress">
          <span className="ml-sess-progress__bar" style={{ width: `${Math.floor((view.progress ?? 0) * 100)}%` }} />
        </div>
      )}
      {canVerify(row) && (
        <div className="ml-sess-form__actions">
          <Button
            label={view.kind === "unverified" ? t("sessions.detail.verify") : t("sessions.detail.verifyAgain")}
            title={simReason ?? t("sessions.detail.verifyTitle")}
            size="bar"
            disabled={simReason !== null || running}
            onClick={() => void useLibrary.getState().verify(row.name)}
            testId="detail-verify"
          >
            {view.kind === "unverified" ? t("sessions.detail.verify") : t("sessions.detail.verifyAgain")}
          </Button>
        </div>
      )}
    </Section>
  );
}

function RecordingDetail({ row, mode }: { row: RecordingRow; mode: DeploymentMode }): ReactElement {
  const { t, fmt } = useI18n();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  useEffect(() => {
    setEditing(false);
    setDeleting(false);
  }, [row.name]);
  const source = sourceOf(row);
  const window = windowOf(row);
  const seed = seedOf(row);
  const when = recordedWhen(row.modified_s, new Date(), t);
  const subtitle = [
    t(source === null ? "sessions.source.unreadable" : source === "real" ? "sessions.detail.sourceReal" : `sessions.source.${source}`).replace(/^./, (c) => c.toUpperCase()).split(" · ")[0],
    window ? windowShort(window, t) : null,
    seed !== null ? t("source.seed", { seed: fmt.integer(seed) }) : null,
    hasDesk(row) ? t("sessions.detail.withDesk") : null,
    when ? t("sessions.detail.recorded", { when }) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const simReason = source !== "sim" ? t("sessions.reopen.notSim") : disabledReason(mode, "simulator", t);
  const manageReason = disabledReason(mode, "server", t);
  const injections = injectionsOf(row);
  return (
    <div className="ml-sess-detail__body" data-testid="detail" data-name={row.name}>
      <div className="ml-sess-detail__head">
        <h2 className="ml-sess-detail__title">{rowName(row, t)}</h2>
        <p className="ml-sess-detail__subtitle">{subtitle}</p>
        {typeof row.description === "string" && row.description.trim() !== "" && <p className="ml-sess-detail__description">{row.description}</p>}
        {row.error && <p className="ml-sess-note ml-sess-note--alert">{t("sessions.error.unreadable", { reason: row.error })}</p>}
      </div>
      <div className="ml-sess-actions">
        <button type="button" className="ml-btn ml-btn--bar ml-btn--primary" disabled={!!row.error} onClick={() => void playRecording(row)} data-testid="detail-play">
          <PlayIcon size={10} />
          {t("sessions.detail.play")}
        </button>
        <Button label={t("sessions.detail.openLab")} title={simReason ?? t("sessions.detail.openLab")} size="bar" disabled={simReason !== null} onClick={() => void useLibrary.getState().reopen(row.name, true, "laboratorio")} testId="detail-open-lab">
          {t("sessions.detail.openLab")}
        </Button>
        <Duplicate row={row} reason={simReason} />
        <span className="ml-sess-actions__spacer" />
        <Button label={t("sessions.detail.editTitle")} title={manageReason ?? t("sessions.detail.editTitle")} size="bar" icon={<EditIcon size={13} />} pressed={editing} disabled={manageReason !== null} onClick={() => setEditing(!editing)} testId="detail-edit" />
        <Button label={t("sessions.detail.deleteTitle")} title={manageReason ?? t("sessions.detail.deleteTitle")} size="bar" icon={<TrashIcon size={13} />} pressed={deleting} disabled={manageReason !== null} onClick={() => setDeleting(!deleting)} testId="detail-delete" />
      </div>
      {editing && <EditForm row={row} onDone={() => setEditing(false)} />}
      {deleting && <DeleteConfirm row={row} onDone={() => setDeleting(false)} />}
      {!row.error && <Pairs items={pairsOf(row, fmt, t)} />}
      {source !== "real" && !row.error && <InjectionList injections={injections} inboundNs={row.desk ? row.desk.inbound_ns : null} />}
      {!row.error && <Hashes row={row} mode={mode} />}
      <Exports row={row} />
    </div>
  );
}

function LiveDetail({ live }: { live: LiveRow }): ReactElement {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => (live.onView ? state.hello : null));
  const info = live.info;
  const items: Array<[string, string]> = [
    [
      t("sessions.detail.source"),
      t(live.source === "compare" ? "sessions.detail.sourceCompare" : "sessions.detail.sourceSim", { model: modelShort(typeof (info.spec as { model?: unknown } | undefined)?.model === "string" ? String((info.spec as { model: string }).model) : "c99h1", null, t) }),
    ],
    [t("sessions.detail.window"), info.window === "synthetic" ? t("sessions.detail.windowSynthetic") : windowShort(info.window ?? null, t)],
    [t("sessions.detail.seed"), typeof info.seed === "number" ? fmt.integer(info.seed) : t("sessions.none")],
    [t("sessions.detail.horizon"), typeof info.horizon_ns === "number" ? horizonText(info.horizon_ns, fmt, t) : t("sessions.none")],
    [t("sessions.detail.desk"), (info.seats ?? 0) > 0 ? t("sessions.detail.deskSeats", { n: fmt.integer(info.seats ?? 0), ms: fmt.integer(2) }).replace(/ · .*ms.*$/, "") : t("sessions.detail.deskNo")],
  ];
  return (
    <div className="ml-sess-detail__body" data-testid="detail-live" data-id={live.id}>
      <div className="ml-sess-detail__head">
        <h2 className="ml-sess-detail__title">{t(live.onView ? "sessions.live.current" : "sessions.live.other")}</h2>
        <p className="ml-sess-detail__subtitle">{(live.onView ? sessionName(hello, t) : undefined) ?? sessionInfoName(info, t) ?? info.id}</p>
      </div>
      <div className="ml-sess-actions">
        <button type="button" className="ml-btn ml-btn--bar ml-btn--primary" onClick={() => void openLive(live)} data-testid="detail-play">
          <PlayIcon size={10} />
          {t("sessions.detail.play")}
        </button>
      </div>
      <Pairs items={items} />
      {live.source !== "compare" && <InjectionList injections={liveInjectionsOf(info)} inboundNs={liveDeskInboundNs(info)} />}
      <p className="ml-sess-note ml-sess-detail__none">{t("sessions.export.notSaved")}</p>
    </div>
  );
}

export function DetailPane(): ReactElement {
  const t = useI18n((state) => state.t);
  const mode = useDeployment((state) => state.mode);
  const selection = useLibrary((state) => state.selection);
  const rows = useLibrary((state) => state.rows);
  const sessions = useLibrary((state) => state.sessions);
  const onViewId = useApp((state) => (state.kind === "live" ? (state.hello?.session.id ?? null) : null));
  const help = usePanelHelpContent("sessions-detail", t("sessions.detail.title"));
  const row = selection?.kind === "recording" ? rows.find((candidate) => candidate.name === selection.name) : undefined;
  const info = selection?.kind === "live" ? sessions.find((candidate) => candidate.id === selection.id) : undefined;
  return (
    <aside className="ml-sess-detail" aria-label={t("sessions.detail.title")} data-testid="sessions-detail">
      <header className="ml-sess-bar">
        <h2 className="ml-sess-caps">{t("sessions.detail.title")}</h2>
        <span className="ml-sess-grow" />
        <HelpButton label={t("sessions.detail.help")} content={help} />
      </header>
      <div className="ml-sess-detail__scroll">
        {row ? (
          <RecordingDetail row={row} mode={mode} />
        ) : info ? (
          <LiveDetail live={{ id: info.id, info, onView: info.id === onViewId, source: info.compare ? "compare" : "sim" }} />
        ) : (
          <p className="ml-sess-note ml-sess-detail__none" data-testid="detail-none">
            {t(mode === "static" ? "sessions.status.noneStatic" : "sessions.status.none")}
          </p>
        )}
      </div>
    </aside>
  );
}

/** For the tests: a refusal of an action, as the screen words it. */
export function refusalOfResult(result: Parameters<typeof refusalOf>[0]): Refusal {
  return refusalOf(result);
}
