// The table of the library: the live sessions of the server first («Sesión actual · grabando»), then the recordings
// that pass the filter and the search. A row is chosen with a click or the keyboard; its ▶ plays it in Mercado and
// its arrow downloads the recording.

import type { KeyboardEvent, ReactElement } from "react";
import { sessionInfoName, sessionName } from "../../app/sessionModel";
import { useApp } from "../../app/appState";
import { modelShort } from "../../app/sessionModel";
import { shortHash } from "../../app/TopBar";
import type { RecordingRow } from "../../core/api";
import { useI18n, type Formatters, type Translate } from "../../i18n";
import { ClockIcon, CriticalIcon, DownloadIcon, GoodIcon, InfoIcon, PlayIcon, WarningIcon } from "../../ui";
import { descriptionSummary, hasDesk, injectionsOf, liveInjectionsOf, logHashOf, recordedNs, seedOf, sourceOf, verificationOf, windowOf, type LiveRow, type VerificationView } from "./library";
import { openLive, playRecording, useLibrary, type Selection } from "./libraryState";
import { durationText, rowName, sizeText, verificationReason, verificationWord, windowShort } from "./present";
import { downloadRecording } from "./exportRunner";

/** The icon of a verification: the reserved status colours, always next to their word. */
export function VerificationIcon({ view }: { view: VerificationView }): ReactElement | null {
  switch (view.kind) {
    case "identical":
    case "reproducible":
      return <GoodIcon size={12} className="ml-sess-verify__icon ml-sess-verify__icon--good" />;
    case "running":
    case "unverified":
      return <ClockIcon size={12} className="ml-sess-verify__icon" />;
    case "mismatch":
      return <CriticalIcon size={12} className="ml-sess-verify__icon ml-sess-verify__icon--critical" />;
    case "error":
    case "unreadable":
      return <WarningIcon size={12} className="ml-sess-verify__icon ml-sess-verify__icon--warning" />;
    case "none":
      return null;
  }
}

function Verification({ row }: { row: RecordingRow }): ReactElement {
  const { t, fmt } = useI18n();
  const view = verificationOf(row);
  return (
    <span className={`ml-sess-verify ml-sess-verify--${view.kind}`} title={verificationReason(view, t)} data-testid="row-verification" data-state={view.kind}>
      <VerificationIcon view={view} />
      <span>{verificationWord(view, fmt, t)}</span>
    </span>
  );
}

function SourceBadges({ row }: { row: RecordingRow }): ReactElement {
  const t = useI18n((state) => state.t);
  const source = sourceOf(row);
  return (
    <span className="ml-sess-badges">
      <span className={`ml-sess-badge${source === null ? " ml-sess-badge--warning" : ""}`}>{t(source === null ? "sessions.source.unreadable" : `sessions.source.${source}`)}</span>
      {hasDesk(row) && <span className="ml-sess-badge ml-sess-badge--accent">{t("sessions.source.desk")}</span>}
    </span>
  );
}

function onRowKey(event: KeyboardEvent<HTMLTableRowElement>, select: () => void): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    select();
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const row = event.currentTarget;
    const next = (event.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling) as HTMLTableRowElement | null;
    if (next?.dataset.row !== undefined) {
      next.focus();
      next.click();
    }
  }
}

function RecordingLine({ row, selected }: { row: RecordingRow; selected: boolean }): ReactElement {
  const { t, fmt } = useI18n();
  const name = rowName(row, t);
  const described = typeof row.description === "string" && row.description.trim() !== "";
  const description = described ? descriptionSummary(row.description as string) : row.name;
  const hash = logHashOf(row);
  const injections = injectionsOf(row).length;
  const seed = seedOf(row);
  const select = () => useLibrary.getState().select({ kind: "recording", name: row.name });
  const readable = !row.error;
  return (
    <tr
      className="ml-sess-row"
      data-row=""
      aria-selected={selected}
      tabIndex={0}
      onClick={select}
      onKeyDown={(event) => onRowKey(event, select)}
      data-testid="library-row"
      data-name={row.name}
    >
      <td className="ml-sess-cell ml-sess-cell--play">
        <button
          type="button"
          className="ml-sess-play"
          aria-label={t("sessions.play", { name })}
          title={t("sessions.play", { name })}
          disabled={!readable}
          onClick={(event) => {
            event.stopPropagation();
            void playRecording(row);
          }}
          data-testid="row-play"
        >
          <PlayIcon size={10} />
        </button>
      </td>
      <td className="ml-sess-cell ml-sess-cell--name" data-multiline="">
        <span className="ml-sess-name">{name}</span>
        <span className="ml-sess-sub" title={described && description !== row.description ? (row.description as string) : undefined}>
          {description}
        </span>
      </td>
      <td className="ml-sess-cell">
        <SourceBadges row={row} />
      </td>
      <td className="ml-sess-cell">{readable ? windowShort(windowOf(row), t) : t("sessions.none")}</td>
      <td className="ml-sess-cell ml-sess-cell--num">{seed === null ? t("sessions.none") : fmt.integer(seed)}</td>
      <td className="ml-sess-cell ml-sess-cell--num">{durationText(readable ? recordedNs(row) : null, fmt, t)}</td>
      <td className="ml-sess-cell ml-sess-cell--num">{injections > 0 ? fmt.integer(injections) : t("sessions.none")}</td>
      <td className="ml-sess-cell ml-sess-cell--hash">
        <span className="ml-sess-hash" title={hash ?? undefined}>
          {hash ? shortHash(hash) : t("sessions.none")}
        </span>
        <Verification row={row} />
      </td>
      <td className="ml-sess-cell ml-sess-cell--num">{sizeText(row.bytes ?? 0, fmt, t)}</td>
      <td className="ml-sess-cell ml-sess-cell--download">
        <button
          type="button"
          className="ml-sess-download"
          aria-label={t("sessions.download", { name: row.name })}
          title={t("sessions.download", { name: row.name })}
          onClick={(event) => {
            event.stopPropagation();
            downloadRecording(row, typeof row.url === "string" && row.url ? row.url : useLibrary.getState().api.recordingUrl(row.name));
          }}
          data-testid="row-download"
        >
          <DownloadIcon size={13} />
        </button>
      </td>
    </tr>
  );
}

/** The subtitle of a live session: its model, live («v1.0 de referencia, en directo»). */
function liveSubtitle(live: LiveRow, t: Translate): string {
  if (live.source === "compare") return t("sessions.live.subtitleCompare");
  const model = typeof live.info.spec === "object" && live.info.spec && typeof (live.info.spec as { model?: unknown }).model === "string" ? String((live.info.spec as { model: string }).model) : "c99h1";
  return t("sessions.live.subtitle", { model: t("sessions.new.reference", { model: modelShort(model, null, t) }) });
}

function LiveLine({ live, selected, fmt, t }: { live: LiveRow; selected: boolean; fmt: Formatters; t: Translate }): ReactElement {
  const hello = useApp((state) => (live.onView ? state.hello : null));
  const store = useApp((state) => (live.onView ? state.store : null));
  const info = live.info;
  const name = t(live.onView ? "sessions.live.current" : "sessions.live.other");
  const label = (live.onView ? sessionName(hello, t) : undefined) ?? sessionInfoName(info, t) ?? info.id;
  // The injections the server lists (protocol §5); else the records of the action log of its specification.
  const listed = liveInjectionsOf(info).length;
  const actions = listed > 0 ? listed : Array.isArray((info.spec as { actions?: unknown } | null | undefined)?.actions) ? (info.spec as { actions: unknown[] }).actions.length : 0;
  const hash = store?.slow?.hash?.log ?? null;
  const recording = info.recording?.state === "recording";
  const select = () => useLibrary.getState().select({ kind: "live", id: live.id });
  return (
    <tr className="ml-sess-row ml-sess-row--live" data-row="" aria-selected={selected} tabIndex={0} onClick={select} onKeyDown={(event) => onRowKey(event, select)} data-testid="live-row" data-id={live.id}>
      <td className="ml-sess-cell ml-sess-cell--play">
        <button
          type="button"
          className="ml-sess-play"
          aria-label={t("sessions.live.open", { name: label })}
          title={t("sessions.live.open", { name: label })}
          onClick={(event) => {
            event.stopPropagation();
            void openLive(live);
          }}
          data-testid="live-open"
        >
          <PlayIcon size={10} />
        </button>
      </td>
      <td className="ml-sess-cell ml-sess-cell--name" data-multiline="">
        <span className="ml-sess-name">{name}</span>
        <span className="ml-sess-sub">{`${label} · ${liveSubtitle(live, t)}`}</span>
      </td>
      <td className="ml-sess-cell">
        <span className="ml-sess-badges">
          <span className="ml-sess-badge">{t(`sessions.source.${live.source}`)}</span>
          {(info.seats ?? 0) > 0 && <span className="ml-sess-badge ml-sess-badge--accent">{t("sessions.source.desk")}</span>}
        </span>
      </td>
      <td className="ml-sess-cell">{windowShort(info.window ?? null, t)}</td>
      <td className="ml-sess-cell ml-sess-cell--num">{typeof info.seed === "number" ? fmt.integer(info.seed) : t("sessions.none")}</td>
      <td className="ml-sess-cell ml-sess-cell--num">{durationText(typeof info.now_ns === "number" ? info.now_ns : null, fmt, t)}</td>
      <td className="ml-sess-cell ml-sess-cell--num">{actions > 0 ? fmt.integer(actions) : t("sessions.none")}</td>
      <td className="ml-sess-cell ml-sess-cell--hash">
        <span className="ml-sess-hash" title={hash ?? undefined}>
          {hash ? shortHash(hash) : t("sessions.none")}
        </span>
        <span className={`ml-sess-verify ml-sess-verify--${recording ? "recording" : "none"}`}>
          {recording ? <span className="ml-sess-rec-dot" aria-hidden="true" /> : <InfoIcon size={12} className="ml-sess-verify__icon" />}
          <span>{t(recording ? "sessions.live.recording" : "sessions.live.finished")}</span>
        </span>
      </td>
      <td className="ml-sess-cell ml-sess-cell--num">{(info.recording?.bytes ?? 0) > 0 ? sizeText(info.recording?.bytes ?? 0, fmt, t) : t("sessions.none")}</td>
      <td className="ml-sess-cell ml-sess-cell--download" />
    </tr>
  );
}

export function LibraryTable({ lives, rows, selection, emptyText }: { lives: readonly LiveRow[]; rows: readonly RecordingRow[]; selection: Selection; emptyText: string | null }): ReactElement {
  const { t, fmt } = useI18n();
  const columns: Array<{ key: string; label: string; className?: string }> = [
    { key: "play", label: "", className: "ml-sess-col--play" },
    { key: "name", label: t("sessions.col.name"), className: "ml-sess-col--name" },
    { key: "source", label: t("sessions.col.source"), className: "ml-sess-col--source" },
    { key: "window", label: t("sessions.col.window"), className: "ml-sess-col--window" },
    { key: "seed", label: t("sessions.col.seed"), className: "ml-sess-col--num ml-sess-col--seed" },
    { key: "duration", label: t("sessions.col.duration"), className: "ml-sess-col--num ml-sess-col--duration" },
    { key: "injections", label: t("sessions.col.injections"), className: "ml-sess-col--num ml-sess-col--injections" },
    { key: "hash", label: t("sessions.col.hash"), className: "ml-sess-col--hash" },
    { key: "size", label: t("sessions.col.size"), className: "ml-sess-col--num ml-sess-col--size" },
    { key: "download", label: "", className: "ml-sess-col--download" },
  ];
  return (
    <div className="ml-sess-table-wrap" data-testid="library-table">
      <table className="ml-sess-table">
        <colgroup>
          {columns.map((column) => (
            <col key={column.key} className={column.className} />
          ))}
        </colgroup>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={`ml-sess-th${column.className?.includes("--num") ? " ml-sess-th--num" : ""}`}>
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lives.map((live) => (
            <LiveLine key={`live-${live.id}`} live={live} selected={selection?.kind === "live" && selection.id === live.id} fmt={fmt} t={t} />
          ))}
          {rows.map((row) => (
            <RecordingLine key={row.name} row={row} selected={selection?.kind === "recording" && selection.name === row.name} />
          ))}
        </tbody>
      </table>
      {emptyText && (
        <p className="ml-sess-empty" data-testid="library-empty">
          {emptyText}
        </p>
      )}
    </div>
  );
}
