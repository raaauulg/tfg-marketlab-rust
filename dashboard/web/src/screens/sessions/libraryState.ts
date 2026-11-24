// State of the Sesiones screen: the rows of the library and the live sessions of the server, the search, the
// filter and the row chosen, and what each action on the library answered (protocol §7). Where the rows come from
// depends on where the page runs (`app/deployment.ts`): the server (`GET /api/recordings`, online or offline), the
// index of a static site (`recordings/index.json`), or nowhere.

import { create } from "zustand";
import { useApp } from "../../app/appState";
import { useDeployment, type DeploymentMode } from "../../app/deployment";
import { createSource, rememberChoice, type SourceChoice } from "../../app/sources";
import { useUi } from "../../app/uiState";
import { api as defaultApi, type ApiClient, type ApiResult, type RecordingRow, type SessionInfo } from "../../core/api";
import { isLibraryRow, liveRows, sourceOf, type LibraryFilter, type LiveRow } from "./library";

/** How often a running verification is asked about, in ms. */
export const VERIFY_POLL_MS = 500;

/** A refusal of the server, as the page words it: by its code, with the server's text for a code it does not know. */
export interface Refusal {
  code: string | null;
  error: string;
  status?: number;
  data?: Record<string, unknown>;
}

export function refusalOf(result: ApiResult<unknown>): Refusal {
  if (result.ok) return { code: null, error: "" };
  return { code: result.code ?? null, error: result.error, ...(result.status !== undefined ? { status: result.status } : {}), ...(result.data ? { data: result.data } : {}) };
}

/** What the last action said, shown above the table until it is closed or another action speaks. */
export type Notice =
  | { kind: "info"; key: "import" | "save" | "exported"; name: string }
  | { kind: "busy"; key: "import" | "save" | "reopen"; name?: string }
  | { kind: "refused"; action: "import" | "save" | "rename" | "delete" | "verify" | "reopen" | "load"; refusal: Refusal; name?: string }
  | { kind: "exists"; name: string; file: File }
  | { kind: "confirmReopen"; name: string; withActions: boolean; target: "mercado" | "laboratorio" };

/** The id of a selection: a recording by its file name, or a live session (`live:<id>`). */
export type Selection = { kind: "recording"; name: string } | { kind: "live"; id: string } | null;

interface LibraryState {
  api: ApiClient;
  rows: RecordingRow[];
  sessions: SessionInfo[];
  load: "idle" | "loading" | "ok" | "error";
  loadError: string | null;
  filter: LibraryFilter;
  query: string;
  selection: Selection;
  notice: Notice | null;
  /** Names being verified by this page (polled). */
  polling: string[];

  setApi(api: ApiClient): void;
  refresh(): Promise<void>;
  setFilter(filter: LibraryFilter): void;
  setQuery(query: string): void;
  select(selection: Selection): void;
  clearNotice(): void;
  importFile(file: File, overwrite?: boolean): Promise<boolean>;
  saveCurrent(name: string, description: string): Promise<boolean>;
  update(name: string, change: { name?: string; description?: string | null }): Promise<Refusal | null>;
  remove(name: string): Promise<boolean>;
  verify(name: string): Promise<void>;
  /** Opens a simulated recording again as a live session (`from_recording`), in Mercado or in the Laboratorio. */
  reopen(name: string, withActions: boolean, target: "mercado" | "laboratorio", closeOpen?: boolean): Promise<void>;
}

let pollTimer: ReturnType<typeof setTimeout> | null = null;

/** Rows of a static site: its index, with the `url` of each recording relative to the site. */
async function staticRows(path: string): Promise<RecordingRow[]> {
  const response = await fetch(path, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  const data: unknown = await response.json();
  const rows = Array.isArray(data) ? data : [];
  return rows.filter((row): row is RecordingRow => !!row && typeof row === "object" && typeof (row as RecordingRow).name === "string");
}

function replaceRow(rows: readonly RecordingRow[], name: string, row: RecordingRow): RecordingRow[] {
  const at = rows.findIndex((candidate) => candidate.name === name);
  if (at < 0) return [...rows, row].sort((a, b) => a.name.localeCompare(b.name));
  const next = [...rows];
  next[at] = row;
  return next;
}

export const useLibrary = create<LibraryState>((set, get) => ({
  api: defaultApi,
  rows: [],
  sessions: [],
  load: "idle",
  loadError: null,
  filter: "all",
  query: "",
  selection: null,
  notice: null,
  polling: [],

  setApi(api) {
    set({ api, rows: [], sessions: [], load: "idle" });
  },

  async refresh() {
    const { api } = get();
    set({ load: get().load === "ok" ? "ok" : "loading", loadError: null });
    const mode: DeploymentMode = await useDeployment.getState().detect();
    try {
      if (mode === "static") {
        const site = useDeployment.getState().site;
        const rows = await staticRows(site?.recordings ?? "recordings/index.json");
        set({ rows, sessions: [], load: "ok" });
      } else if (mode === "server" || mode === "offline") {
        const [rows, sessions] = await Promise.all([api.listRecordings(), mode === "server" ? api.listSessions() : Promise.resolve({ ok: true as const, data: [] as SessionInfo[] })]);
        if (!rows.ok) {
          set({ load: "error", loadError: rows.error });
          return;
        }
        set({ rows: rows.data, sessions: sessions.ok ? sessions.data : [], load: "ok" });
        // A verification started elsewhere (another page) is followed too.
        for (const row of rows.data) if (row.verification?.state === "running") follow(row.name);
      } else {
        set({ rows: [], sessions: [], load: "ok" });
      }
    } catch (error) {
      set({ load: "error", loadError: error instanceof Error ? error.message : String(error) });
      return;
    }
    // The selection follows the rows: a row that went away leaves no selection.
    const selection = get().selection;
    if (selection?.kind === "recording" && !get().rows.some((row) => row.name === selection.name)) set({ selection: null });
  },

  setFilter(filter) {
    set({ filter });
  },
  setQuery(query) {
    set({ query });
  },
  select(selection) {
    set({ selection });
  },
  clearNotice() {
    set({ notice: null });
  },

  async importFile(file, overwrite = false) {
    const name = file.name;
    set({ notice: { kind: "busy", key: "import", name } });
    const result = await get().api.importRecording(name, file, { overwrite });
    if (!result.ok) {
      if (result.code === "offline") useDeployment.getState().markOffline();
      set({ notice: result.code === "exists" && !overwrite ? { kind: "exists", name, file } : { kind: "refused", action: "import", refusal: refusalOf(result), name } });
      return false;
    }
    set({ rows: replaceRow(get().rows, result.data.name, result.data), selection: { kind: "recording", name: result.data.name }, notice: { kind: "info", key: "import", name: result.data.name } });
    return true;
  },

  async saveCurrent(name, description) {
    const app = useApp.getState();
    const id = app.kind === "live" ? app.hello?.session.id : undefined;
    if (!id) return false;
    set({ notice: { kind: "busy", key: "save", name } });
    const saved = await get().api.saveSession(id, name, false, description.trim() || undefined);
    if (!saved.ok) {
      if (saved.code === "offline") useDeployment.getState().markOffline();
      set({ notice: { kind: "refused", action: "save", refusal: refusalOf(saved), name } });
      return false;
    }
    // The server answers the row of the recording (protocol §7.2); an older one, its name only: the list is read again.
    if (isLibraryRow(saved.data)) set({ rows: replaceRow(get().rows, saved.data.name, saved.data) });
    else await get().refresh();
    set({ selection: { kind: "recording", name: saved.data.name }, notice: { kind: "info", key: "save", name: saved.data.name } });
    return true;
  },

  async update(name, change) {
    const result = await get().api.updateRecording(name, change);
    if (!result.ok) return refusalOf(result);
    const rows = get().rows.filter((row) => row.name !== name);
    set({ rows: replaceRow(rows, result.data.name, result.data), selection: { kind: "recording", name: result.data.name } });
    return null;
  },

  async remove(name) {
    const result = await get().api.deleteRecording(name);
    if (!result.ok && result.code !== "not_found") {
      set({ notice: { kind: "refused", action: "delete", refusal: refusalOf(result), name } });
      return false;
    }
    set({ rows: get().rows.filter((row) => row.name !== name), selection: null });
    return true;
  },

  async verify(name) {
    const result = await get().api.verifyRecording(name);
    if (!result.ok) {
      if (result.code === "offline") useDeployment.getState().markOffline();
      set({ notice: { kind: "refused", action: "verify", refusal: refusalOf(result), name } });
      return;
    }
    set({ rows: replaceRow(get().rows, name, result.data), notice: null });
    follow(name);
  },

  async reopen(name, withActions, target, closeOpen = false) {
    const { api } = get();
    const row = get().rows.find((candidate) => candidate.name === name);
    if (row && sourceOf(row) !== "sim") return;
    set({ notice: { kind: "busy", key: "reopen", name } });
    if (!closeOpen) {
      // The server keeps `limits.max_live` live sessions: at the limit, ask before closing one (a 409 says the same).
      const limit = useDeployment.getState().meta?.limits?.max_live;
      const listed = typeof limit === "number" ? await api.listSessions() : null;
      const open = listed?.ok ? listed.data.filter((session) => session.state !== "finished" && session.state !== "failed").length : 0;
      if (typeof limit === "number" && open >= limit) {
        set({ notice: { kind: "confirmReopen", name, withActions, target } });
        return;
      }
    }
    if (closeOpen) {
      // The server keeps one live session at a time (`limits.max_live`): the open ones are closed first.
      const listed = await api.listSessions();
      for (const session of listed.ok ? listed.data : []) {
        if (session.state === "finished" || session.state === "failed") continue;
        const closed = await api.deleteSession(session.id);
        if (!closed.ok && closed.status !== 404) {
          set({ notice: { kind: "refused", action: "reopen", refusal: refusalOf(closed), name } });
          return;
        }
      }
    }
    const created = await api.createSessionFromRecording({ from_recording: name, with_actions: withActions });
    if (!created.ok) {
      if (created.code === "offline") useDeployment.getState().markOffline();
      // A full server answers 409 with the code `max_live` (an older one, without a code): offer to close the session that is open.
      if (created.status === 409 && (created.code === "max_live" || !created.code) && !closeOpen) set({ notice: { kind: "confirmReopen", name, withActions, target } });
      else set({ notice: { kind: "refused", action: "reopen", refusal: refusalOf(created), name } });
      return;
    }
    set({ notice: null });
    await openChoice({ kind: "live", sessionId: created.data.id });
    useUi.getState().setScreen(target);
  },
}));

/** Puts a source on view (and in the address) and goes to the market screen. */
export async function openChoice(choice: SourceChoice): Promise<void> {
  rememberChoice(choice);
  useApp.getState().start(await createSource(choice));
}

/** Plays a recording of the library in Mercado. */
export async function playRecording(row: RecordingRow): Promise<void> {
  const url = typeof row.url === "string" && row.url !== "" ? row.url : useLibrary.getState().api.recordingUrl(row.name);
  await openChoice({ kind: "recording", url, speed: 1, startPaused: false });
  useUi.getState().setScreen("mercado");
}

/** Shows a live session of the server in Mercado (the one on view stays as it is). */
export async function openLive(live: LiveRow): Promise<void> {
  if (!live.onView) await openChoice({ kind: "live", sessionId: live.id });
  useUi.getState().setScreen("mercado");
}

/** Follows the verification of a recording until it is no longer running. */
function follow(name: string): void {
  const state = useLibrary.getState();
  if (!state.polling.includes(name)) useLibrary.setState({ polling: [...state.polling, name] });
  if (pollTimer === null) pollTimer = setTimeout(poll, VERIFY_POLL_MS);
}

async function poll(): Promise<void> {
  pollTimer = null;
  const { polling, api } = useLibrary.getState();
  const still: string[] = [];
  for (const name of polling) {
    const info = await api.recordingInfo(name);
    if (!info.ok) continue;
    useLibrary.setState({ rows: replaceRow(useLibrary.getState().rows, name, info.data) });
    if (info.data.verification?.state === "running") still.push(name);
  }
  useLibrary.setState({ polling: still });
  if (still.length > 0) pollTimer = setTimeout(poll, VERIFY_POLL_MS);
}

/** The live sessions to show above the rows, with the one on view first. */
export function useLiveRows(): LiveRow[] {
  const sessions = useLibrary((state) => state.sessions);
  const hello = useApp((state) => state.hello);
  const kind = useApp((state) => state.kind);
  return liveRows(sessions, kind === "live" ? (hello?.session.id ?? null) : null);
}
