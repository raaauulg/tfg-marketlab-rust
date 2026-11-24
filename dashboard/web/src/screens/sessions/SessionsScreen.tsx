// The Sesiones screen: the library of recordings with the live sessions of the server above them, search and filters,
// import and «Guardar la sesión actual»; the detail of the row chosen on the right; «Nueva sesión» at the foot. Where
// the page runs without the simulator (offline server, static site, no server) what needs it is disabled and says why.

import { Popover } from "radix-ui";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useApp } from "../../app/appState";
import { canManageLibrary, canSimulate, useDeployment } from "../../app/deployment";
import { sessionName } from "../../app/sessionModel";
import { useUi } from "../../app/uiState";
import { useI18n, type MessageKey } from "../../i18n";
import { usePanelHelpContent } from "../../panels/shared/PanelFrame";
import { Button, CloseIcon, HelpButton, InfoIcon, readTheme, SaveIcon, SearchIcon, Segmented, UploadIcon, WarningIcon } from "../../ui";
import { DetailPane, disabledReason } from "./Detail";
import { filterCounts, filterRows, MAX_DESCRIPTION, RECORDING_NAME, recordingFileName, totalBytes, visibleFilters, type LibraryFilter } from "./library";
import { openChoice, useLibrary, useLiveRows } from "./libraryState";
import { NewSessionFooter } from "./NewSession";
import { refusalText, sizeText, windowShort } from "./present";
import { LibraryTable } from "./Table";
import "./sessions.css";

/** How often the live sessions and a running verification are read again while the screen is open, in ms. */
const REFRESH_MS = 3000;

function SaveCurrent({ reason }: { reason: string | null }): ReactElement {
  const { t, fmt } = useI18n();
  const hello = useApp((state) => state.hello);
  const kind = useApp((state) => state.kind);
  const live = kind === "live" && hello !== null;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setName(recordingFileName(sessionName(hello, t) ?? "session"));
      setDescription("");
    }
  }, [open, hello, t]);
  const disabledWhy = reason ?? (live ? null : t("sessions.saveCurrent.none"));
  const nameOk = RECORDING_NAME.test(name);
  const save = async (): Promise<void> => {
    if (!nameOk || description.length > MAX_DESCRIPTION) return;
    setBusy(true);
    const ok = await useLibrary.getState().saveCurrent(name, description);
    setBusy(false);
    if (ok) setOpen(false);
  };
  return (
    <Popover.Root open={open && disabledWhy === null} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" className="ml-btn ml-btn--bar ml-btn--primary" disabled={disabledWhy !== null} title={disabledWhy ?? t("sessions.saveCurrent.title")} data-testid="save-current">
          <SaveIcon size={13} />
          {t("sessions.saveCurrent")}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover ml-sess-save" side="bottom" align="end" sideOffset={readTheme().space2} collisionPadding={readTheme().space4} data-testid="save-popover">
          <form
            className="ml-sess-form"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <p className="ml-popover__title">{t("sessions.save.title")}</p>
            <label className="ml-sess-form__field">
              <span>{t("sessions.save.name")}</span>
              <input className="ml-input ml-sess-form__input" value={name} spellCheck={false} onChange={(event) => setName(event.target.value)} aria-invalid={!nameOk || undefined} data-testid="save-name" />
            </label>
            {!nameOk && <p className="ml-sess-form__error" role="alert">{t("sessions.edit.badName")}</p>}
            <label className="ml-sess-form__field">
              <span>{t("sessions.save.description")}</span>
              <textarea className="ml-input ml-sess-form__area" rows={3} value={description} onChange={(event) => setDescription(event.target.value)} data-testid="save-description" />
            </label>
            {description.length > MAX_DESCRIPTION && <p className="ml-sess-form__error" role="alert">{t("sessions.edit.tooLong", { n: fmt.integer(MAX_DESCRIPTION) })}</p>}
            <div className="ml-sess-form__actions">
              <button type="submit" className="ml-btn ml-btn--bar ml-btn--primary" disabled={busy || !nameOk || description.length > MAX_DESCRIPTION} data-testid="save-go">
                {busy ? t("sessions.save.saving") : t("sessions.save.go")}
              </button>
            </div>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The line under the toolbar that says what the last action answered. */
function NoticeLine(): ReactElement | null {
  const { t, fmt } = useI18n();
  const notice = useLibrary((state) => state.notice);
  if (!notice) return null;
  let text: string;
  let tone: "info" | "alert" = "info";
  let actions: ReactElement | null = null;
  switch (notice.kind) {
    case "info":
      text = t(notice.key === "import" ? "sessions.import.done" : notice.key === "save" ? "sessions.save.done" : "sessions.detail.exported", notice.key === "exported" ? { files: notice.name } : { name: notice.name });
      break;
    case "busy":
      text = notice.key === "import" ? t("sessions.import.reading", { name: notice.name ?? "" }) : notice.key === "save" ? t("sessions.save.saving") : t("sessions.reopen.creating");
      break;
    case "refused":
      tone = "alert";
      text = refusalText(notice.refusal, fmt, t, notice.name);
      break;
    case "exists":
      tone = "alert";
      text = t("sessions.import.exists", { name: notice.name });
      actions = (
        <>
          <Button label={t("sessions.import.replace")} size="bar" variant="primary" onClick={() => void useLibrary.getState().importFile(notice.file, true)} testId="import-replace">
            {t("sessions.import.replace")}
          </Button>
          <Button label={t("sessions.import.cancel")} size="bar" onClick={() => useLibrary.getState().clearNotice()} testId="import-cancel">
            {t("sessions.import.cancel")}
          </Button>
        </>
      );
      break;
    case "confirmReopen":
      tone = "alert";
      text = t("sessions.reopen.confirm");
      actions = (
        <>
          <Button label={t("sessions.reopen.closeAndOpen")} size="bar" variant="primary" onClick={() => void useLibrary.getState().reopen(notice.name, notice.withActions, notice.target, true)} testId="reopen-confirm">
            {t("sessions.reopen.closeAndOpen")}
          </Button>
          <Button label={t("sessions.reopen.cancel")} size="bar" onClick={() => useLibrary.getState().clearNotice()} testId="reopen-cancel">
            {t("sessions.reopen.cancel")}
          </Button>
        </>
      );
      break;
  }
  return (
    <div className={`ml-sess-notice ml-sess-notice--${tone}`} role={tone === "alert" ? "alert" : "status"} data-testid="sessions-notice" data-kind={notice.kind}>
      {tone === "alert" ? <WarningIcon size={12} /> : <InfoIcon size={12} />}
      <span className="ml-sess-notice__text">{text}</span>
      {actions}
      {notice.kind !== "busy" && (
        <button type="button" className="ml-icon-btn" aria-label={t("sessions.notice.close")} title={t("sessions.notice.close")} onClick={() => useLibrary.getState().clearNotice()} data-testid="notice-close">
          <CloseIcon size={11} />
        </button>
      )}
    </div>
  );
}

/** What the page can do where it runs, above the table, when it is not the full server. */
function DeploymentBanner({ count }: { count: number }): ReactElement | null {
  const { t, fmt } = useI18n();
  const mode = useDeployment((state) => state.mode);
  const fileRef = useRef<HTMLInputElement>(null);
  if (mode === "server" || mode === "unknown") return null;
  const text = mode === "static" ? t("deploy.static.library", { n: fmt.integer(count) }) : mode === "offline" ? t("deploy.offline.library") : t("deploy.none.library");
  return (
    <div className="ml-sess-banner" data-testid="deploy-banner" data-mode={mode}>
      <span className="ml-sess-banner__badge">{t(mode === "static" ? "deploy.static.badge" : mode === "offline" ? "deploy.offline.badge" : "deploy.disabled.none")}</span>
      <p className="ml-sess-banner__text">{text}</p>
      {mode === "none" && (
        <>
          <Button label={t("deploy.none.open")} size="bar" onClick={() => fileRef.current?.click()} testId="open-local">
            {t("deploy.none.open")}
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".mlrec"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void openChoice({ kind: "recording", file, speed: 1, startPaused: false }).then(() => useUi.getState().setScreen("mercado"));
            }}
          />
        </>
      )}
    </div>
  );
}

function ImportButton({ reason }: { reason: string | null }): ReactElement {
  const t = useI18n((state) => state.t);
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="ml-btn ml-btn--bar" disabled={reason !== null} title={reason ?? t("sessions.import.title")} onClick={() => fileRef.current?.click()} data-testid="import">
        <UploadIcon size={13} />
        {t("sessions.import")}
      </button>
      <input
        ref={fileRef}
        type="file"
        accept=".mlrec"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void useLibrary.getState().importFile(file);
        }}
        data-testid="import-input"
      />
    </>
  );
}

export function SessionsScreen(): ReactElement {
  const { t, fmt } = useI18n();
  const mode = useDeployment((state) => state.mode);
  const rows = useLibrary((state) => state.rows);
  const load = useLibrary((state) => state.load);
  const loadError = useLibrary((state) => state.loadError);
  const filter = useLibrary((state) => state.filter);
  const query = useLibrary((state) => state.query);
  const selection = useLibrary((state) => state.selection);
  const lives = useLiveRows();
  const help = usePanelHelpContent("sessions", t("sessions.library.title"));

  useEffect(() => {
    void useLibrary.getState().refresh();
  }, []);
  // The live sessions (their clock, size and state) are read again while the screen is open, on the full server.
  useEffect(() => {
    if (mode !== "server") return;
    const id = setInterval(() => void useLibrary.getState().refresh(), REFRESH_MS);
    return () => clearInterval(id);
  }, [mode]);

  const label = (token: string | null) => windowShort(token, t);
  const counts = useMemo(() => filterCounts(rows), [rows]);
  const filters = visibleFilters(counts);
  const activeFilter: LibraryFilter = filters.includes(filter) ? filter : "all";
  const shown = filterRows(rows, activeFilter, query, label);
  const shownLives = activeFilter === "all" || activeFilter === "sim" ? (query.trim() === "" ? lives : []) : [];
  const bytes = totalBytes(rows);
  const summary = t(
    mode === "static" ? (rows.length === 1 ? "sessions.library.summaryStaticOne" : "sessions.library.summaryStatic") : rows.length === 1 ? "sessions.library.summaryOne" : "sessions.library.summary",
    { n: fmt.integer(rows.length), size: sizeText(bytes, fmt, t) },
  );
  const manageReason = disabledReason(mode, "server", t);
  const simReason = canSimulate(mode) ? null : disabledReason(mode, "simulator", t);
  const emptyText =
    load === "loading" && rows.length === 0
      ? t("sessions.loading")
      : load === "error"
        ? t("sessions.loadFailed", { reason: loadError ?? "" })
        : shown.length === 0 && shownLives.length === 0
          ? rows.length === 0
            ? t(mode === "static" ? "sessions.emptyStatic" : "sessions.empty")
            : t("sessions.emptySearch")
          : null;

  return (
    <main className="ml-sess" data-testid="screen-sesiones" data-mode={mode}>
      <section className="ml-sess-library" aria-label={t("sessions.library.title")}>
        <header className="ml-sess-bar">
          <h1 className="ml-sess-caps">{t("sessions.library.title")}</h1>
          <span className="ml-sess-muted" data-testid="library-summary">
            {summary}
          </span>
          <span className="ml-sess-grow" />
          <HelpButton label={t("sessions.library.help")} content={help} />
        </header>
        <div className="ml-sess-toolbar">
          <label className="ml-sess-search">
            <SearchIcon size={12} />
            <input
              className="ml-sess-search__input"
              type="search"
              aria-label={t("sessions.search.label")}
              placeholder={t("sessions.search.placeholder")}
              value={query}
              spellCheck={false}
              onChange={(event) => useLibrary.getState().setQuery(event.target.value)}
              data-testid="library-search"
            />
          </label>
          <Segmented<LibraryFilter>
            label={t("sessions.filter.label")}
            size="bar"
            value={activeFilter}
            options={filters.map((id) => ({ value: id, label: t(`sessions.filter.${id}` as MessageKey, { n: fmt.integer(counts[id]) }) }))}
            onChange={(next) => useLibrary.getState().setFilter(next)}
            testId="library-filter"
          />
          <span className="ml-sess-grow" />
          {canManageLibrary(mode) && <ImportButton reason={manageReason} />}
          {mode !== "static" && mode !== "none" && <SaveCurrent reason={simReason} />}
        </div>
        <DeploymentBanner count={rows.length} />
        <NoticeLine />
        <LibraryTable lives={shownLives} rows={shown} selection={selection} emptyText={emptyText} />
        {load === "error" && (
          <div className="ml-sess-retry">
            <Button label={t("sessions.retry")} size="bar" onClick={() => void useLibrary.getState().refresh()} testId="library-retry">
              {t("sessions.retry")}
            </Button>
          </div>
        )}
        <p className="ml-sess-foot">
          <InfoIcon size={12} />
          <span>{t("sessions.foot")}</span>
        </p>
        <NewSessionFooter />
      </section>
      <DetailPane />
    </main>
  );
}
