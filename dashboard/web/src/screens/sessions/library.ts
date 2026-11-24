// The library of the Sesiones screen as data: the rows of the server (`GET /api/recordings`, protocol §7.1) or of a
// static site (`recordings/index.json`, §7.4), the live sessions of the server shown above them, the search and the
// filters, the state of each verification and the sizes of the exports. Nothing here touches the page.

import type { RecordingInjection, RecordingRow, RecordingVerification, SessionInfo } from "../../core/api";

export type SourceKind = "sim" | "real" | "compare";
export type LibraryFilter = "all" | SourceKind;
export const LIBRARY_FILTERS: readonly LibraryFilter[] = ["all", "sim", "real", "compare"];

/** A file name the library takes: letters, digits, `.`, `_` and `-`, ending in `.mlrec` (protocol §7). */
export const RECORDING_NAME = /^[A-Za-z0-9._-]+\.mlrec$/;
/** The longest description the server takes (protocol §7.2). */
export const MAX_DESCRIPTION = 500;
/** The longest description the table shows, in characters; the detail shows it whole. */
export const TABLE_DESCRIPTION = 110;

/** A description as the table shows it, on one paragraph: whole up to `max` characters, else cut at the last space before and closed with «…». */
export function descriptionSummary(text: string, max = TABLE_DESCRIPTION): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = [...flat];
  if (chars.length <= max) return flat;
  const head = chars.slice(0, max).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.·-]+$/, "")}…`;
}

/** The source of a row (`sim` for the rows of draft 7, which only knew simulated sessions); null when unreadable. */
export function sourceOf(row: RecordingRow): SourceKind | null {
  if (row.error) return null;
  return row.source === "real" ? "real" : row.source === "compare" ? "compare" : "sim";
}

/** The name a row is shown with: its title (the name of its session), else its file name without the extension. */
export function displayName(row: RecordingRow): string {
  const title = typeof row.title === "string" ? row.title.trim() : "";
  if (title) return title;
  const session = typeof row.session?.name === "string" ? row.session.name.trim() : "";
  return session || row.name.replace(/\.mlrec$/, "");
}

/** The window token of a row (`20260921T12Z`, `synthetic`), or null. */
export function windowOf(row: RecordingRow): string | null {
  const window = row.window ?? row.session?.window;
  return typeof window === "string" && window !== "" ? window : null;
}

export function seedOf(row: RecordingRow): number | null {
  if (sourceOf(row) === "real") return null;
  const seed = row.seed ?? row.session?.seed;
  return typeof seed === "number" && Number.isFinite(seed) ? seed : null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** What the recorded frames cover, in ns: `recorded_ns`, else the span from `start_ns` to `end_ns`, else from `end_q`. */
export function recordedNs(row: RecordingRow): number | null {
  if (finite(row.recorded_ns)) return row.recorded_ns;
  if (finite(row.start_ns) && finite(row.end_ns)) return Math.max(0, row.end_ns - row.start_ns);
  const quantum = row.quantum_ns ?? row.session?.quantum_ns;
  if (finite(row.end_q) && finite(quantum)) return row.end_q * quantum;
  return null;
}

export function horizonNs(row: RecordingRow): number | null {
  const horizon = row.horizon_ns ?? row.session?.horizon_ns;
  return finite(horizon) ? horizon : null;
}

export function quantumNs(row: RecordingRow): number {
  const quantum = row.quantum_ns ?? row.session?.quantum_ns;
  return finite(quantum) && quantum > 0 ? quantum : 100_000_000;
}

function validInjections(list: unknown): RecordingInjection[] {
  return Array.isArray(list) ? list.filter((item): item is RecordingInjection => !!item && typeof item === "object" && typeof (item as RecordingInjection).kind === "string") : [];
}

export function injectionsOf(row: RecordingRow): RecordingInjection[] {
  return validInjections(row.injections);
}

/** The injections of a live session (`GET /api/sessions`, protocol §5), in the form of a row's; none from an older server. */
export function liveInjectionsOf(info: SessionInfo): RecordingInjection[] {
  return validInjections(info.injections);
}

/** The latency of the first seat of a live session, each way, in ns; null without a desk. */
export function liveDeskInboundNs(info: SessionInfo): number | null {
  const seats = (info.spec as { seats?: unknown } | null | undefined)?.seats;
  const first: unknown = Array.isArray(seats) ? seats[0] : undefined;
  const inbound = first && typeof first === "object" ? (first as { inbound_ns?: unknown }).inbound_ns : undefined;
  return finite(inbound) ? inbound : null;
}

/** Whether what a save answered is a whole row of the library (protocol §7.2) rather than the `name`, `bytes` and `url` of an older server. */
export function isLibraryRow(row: RecordingRow): boolean {
  return typeof row.name === "string" && typeof row.source === "string" && !!row.verification && typeof row.verification === "object" && typeof row.verification.state === "string";
}

export function paramsChanged(row: RecordingRow): Array<{ id: string; value: number; default: number | null }> {
  return Array.isArray(row.params) ? row.params.filter((item) => item && typeof item.id === "string" && finite(item.value)) : [];
}

export function hasDesk(row: RecordingRow): boolean {
  return !!row.desk && finite(row.desk.seats) && row.desk.seats > 0;
}

export function logHashOf(row: RecordingRow): string | null {
  const hash = row.hashes?.log_hash;
  return typeof hash === "string" && hash !== "" ? hash : null;
}

/** What a search matches: the file name, the title, the description, the window (token and label) and the hashes. */
export function searchText(row: RecordingRow, windowLabel: (token: string | null) => string): string {
  const window = windowOf(row);
  const parts = [
    row.name,
    displayName(row),
    typeof row.description === "string" ? row.description : "",
    window ?? "",
    windowLabel(window),
    row.hashes?.log_hash ?? "",
    row.hashes?.econ_hash ?? "",
    row.hashes?.twin?.log_hash ?? "",
    row.preset ?? row.session?.preset ?? "",
  ];
  return parts.join(" \u0000 ").toLowerCase();
}

/** Whether a row matches a search: every word of it, in any of the fields (a short hash with «…» matches its ends). */
export function matches(row: RecordingRow, query: string, windowLabel: (token: string | null) => string): boolean {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = searchText(row, windowLabel);
  return words.every((word) => {
    if (text.includes(word)) return true;
    // «5c0e…91», as the table shows a hash: its two ends.
    const ends = word.split(/…|\.\.\./);
    if (ends.length !== 2 || !ends[0] || !ends[1]) return false;
    const hashes = [row.hashes?.log_hash, row.hashes?.econ_hash].filter((hash): hash is string => typeof hash === "string").map((hash) => hash.toLowerCase());
    return hashes.some((hash) => hash.startsWith(ends[0]) && hash.endsWith(ends[1]));
  });
}

export function filterRows(rows: readonly RecordingRow[], filter: LibraryFilter, query: string, windowLabel: (token: string | null) => string): RecordingRow[] {
  return rows.filter((row) => (filter === "all" || sourceOf(row) === filter) && matches(row, query, windowLabel));
}

/** How many rows each filter keeps (before the search). */
export function filterCounts(rows: readonly RecordingRow[]): Record<LibraryFilter, number> {
  const counts: Record<LibraryFilter, number> = { all: rows.length, sim: 0, real: 0, compare: 0 };
  for (const row of rows) {
    const source = sourceOf(row);
    if (source) counts[source]++;
  }
  return counts;
}

/** The filters worth showing: «Todas», «Simuladas» and «Reales» always, «Comparaciones» when there is one. */
export function visibleFilters(counts: Record<LibraryFilter, number>): LibraryFilter[] {
  return LIBRARY_FILTERS.filter((filter) => filter !== "compare" || counts.compare > 0);
}

export function totalBytes(rows: readonly RecordingRow[]): number {
  return rows.reduce((sum, row) => sum + (finite(row.bytes) ? row.bytes : 0), 0);
}

// ---------- verification ----------

/** How a verification is shown: its icon, its word and, while it runs, its progress. */
export type VerificationKind = "identical" | "reproducible" | "running" | "unverified" | "mismatch" | "none" | "error" | "unreadable";

export interface VerificationView {
  kind: VerificationKind;
  /** 0–1 while it runs. */
  progress: number | null;
  /** `not_applicable`: why (`real`, `compare`, `no_hashes`, `unreadable`). */
  reason: string | null;
  /** The name of the reference run (`identical`). */
  reference: string | null;
  message: string | null;
}

export function verificationOf(row: RecordingRow): VerificationView {
  const v: RecordingVerification | undefined = row.verification;
  const base = { progress: null, reason: null, reference: null, message: null };
  if (row.error) return { ...base, kind: "unreadable", reason: "unreadable" };
  switch (v?.state) {
    case "identical_reference":
      // A model that is not the reference one never shows as identical to it (the server never says so either).
      if (row.experimental === true || (typeof row.model === "string" && row.model !== "c99h1")) return { ...base, kind: "reproducible" };
      return { ...base, kind: "identical", reference: typeof v.reference === "string" ? v.reference : null };
    case "reproducible":
      return { ...base, kind: "reproducible" };
    case "running":
      return { ...base, kind: "running", progress: finite(v.progress) ? Math.min(1, Math.max(0, v.progress)) : 0 };
    case "mismatch":
      return { ...base, kind: "mismatch" };
    case "not_applicable":
      return { ...base, kind: v.reason === "unreadable" ? "unreadable" : "none", reason: typeof v.reason === "string" ? v.reason : null };
    case "error":
      return { ...base, kind: "error", message: typeof v.message === "string" ? v.message : null };
    default: {
      const source = sourceOf(row);
      if (source === "real" || source === "compare") return { ...base, kind: "none", reason: source };
      return { ...base, kind: "unverified" };
    }
  }
}

/** Whether a verification can be started for a row: a simulated recording with hashes, not running. */
export function canVerify(row: RecordingRow): boolean {
  const view = verificationOf(row);
  return sourceOf(row) === "sim" && view.kind !== "running" && view.kind !== "unreadable" && !(view.kind === "none" && view.reason === "no_hashes");
}

/**
 * Why a reproducible recording is not «identical to v1.0», in the order the note says them: an experimental model
 * or another model, an own desk, injections, changed parameters; otherwise its specification is not one of the
 * reference runs (another seed, window or horizon). Each reason is a key of the dictionary.
 */
export function notIdenticalReasons(row: RecordingRow): Array<"model" | "desk" | "injections" | "params" | "spec"> {
  const reasons: Array<"model" | "desk" | "injections" | "params" | "spec"> = [];
  if (row.experimental === true || (typeof row.model === "string" && row.model !== "c99h1")) reasons.push("model");
  if (hasDesk(row)) reasons.push("desk");
  if (injectionsOf(row).length > 0) reasons.push("injections");
  if (paramsChanged(row).length > 0) reasons.push("params");
  if (reasons.length === 0) reasons.push("spec");
  return reasons;
}

// ---------- the live sessions ----------

/** A live session of the server, shown above the recordings (it is not a row of the library, protocol §7.1). */
export interface LiveRow {
  id: string;
  info: SessionInfo;
  /** It is the session on view in the page. */
  onView: boolean;
  source: SourceKind;
}

const DONE = new Set(["finished", "failed"]);

/** The live sessions of the server, the one on view first; those that ended are left out. */
export function liveRows(sessions: readonly SessionInfo[], onViewId: string | null): LiveRow[] {
  const rows = sessions
    .filter((info) => typeof info.id === "string" && (!DONE.has(String(info.state ?? "")) || info.id === onViewId))
    .map((info) => ({ id: info.id, info, onView: info.id === onViewId, source: (info.compare ? "compare" : "sim") as SourceKind }));
  return rows.sort((a, b) => Number(b.onView) - Number(a.onView));
}

// ---------- names ----------

/** A file name for the library from what a person typed: spaces and other characters become `-`, and `.mlrec` is added. */
export function recordingFileName(text: string): string {
  const stem = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .replace(/\.mlrec$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return stem ? `${stem}.mlrec` : "";
}

/** The stem of a recording's file name, for the names of its exports. */
export function exportStem(row: RecordingRow): string {
  return row.name.replace(/\.mlrec$/, "") || "recording";
}

// ---------- sizes ----------

/** Bytes as the interface writes them: «4 kB», «3,1 MB», «1,2 GB» (decimal units). */
export function sizeParts(bytes: number): { value: number; decimals: number; unit: "B" | "kB" | "MB" | "GB" } {
  if (!finite(bytes) || bytes < 1000) return { value: Math.max(0, Math.round(bytes || 0)), decimals: 0, unit: "B" };
  if (bytes < 1e6) return { value: bytes / 1e3, decimals: bytes < 1e4 ? 1 : 0, unit: "kB" };
  if (bytes < 1e9) return { value: bytes / 1e6, decimals: 1, unit: "MB" };
  return { value: bytes / 1e9, decimals: 1, unit: "GB" };
}
