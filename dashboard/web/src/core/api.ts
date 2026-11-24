// HTTP client of the dashboard server (transport in `protocol/mlf1.md`, §5).
//
// The page also runs without a server (the synthetic source, a recording opened from a file), so no call
// throws: every one resolves with `{ ok: true, data }` or with `{ ok: false, error }`, and `available()` tells
// whether there is a server at all. The shapes below are what `marketlab-dash serve` answers (checked against
// the server in `web/e2e/live/`); fields the client does not know are kept as they come.
//
// `POST /api/real` converts a span of a real tape into a recording (§6.4). Comparison sessions (§6) are created
// with `createCompareSession`; `compareWindowsOf` and `compareDefaultsOf` read the windows, seeds and spans of
// `/api/meta`. The parameters of the Laboratorio (`params`, `limits.inject`, `POST
// /api/validate`) follow §5 of the protocol; `paramsOf` and `injectLimitsOf` read them in the shapes the contract
// leaves open.

/**
 * The answer of a request: its data, or why it failed (`code`: the stable code of a refusal, when the server gave one;
 * `data`: the details the server gave with that code, protocol §7).
 */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number; code?: string; data?: Record<string, unknown> };

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiOptions {
  /** Origin of the server; empty for the page's own (the server serves the front). */
  baseUrl: string;
  fetch: FetchFn;
  /** How long a request may take, in ms. */
  timeoutMs: number;
}

export interface PresetInfo {
  id: string;
  /** Model the preset runs (draft 7, `GET /api/meta` `models`); absent from earlier servers: the reference model. */
  model?: string;
  /** Window token (`synthetic`, `20260926T00Z`, …). */
  window?: string;
  label?: string;
  /** What the preset is for. */
  role?: string;
  /** Default seed, horizon, longest horizon and warm-up (seconds). */
  seed?: number;
  duration_s?: number;
  max_duration_s?: number;
  warmup_s?: number;
  /** The preset a session gets when the request names none. */
  default?: boolean;
  /** Whether its inputs are on this machine; `missing` says what is not. */
  available?: boolean;
  missing?: string | null;
  /** Seeds of the window, the one of reference first (§6.1). */
  seeds?: SeedInfo[];
  /** Whether the real tape of the window can be played against its simulation (§6.1). */
  compare?: CompareAvailability;
  [key: string]: unknown;
}

/** A seed of a window (protocol §6.1): `reference` is the run of the study, `other` is not a reference run. */
export interface SeedInfo {
  seed: number;
  role: "reference" | "other" | (string & {});
  note?: string;
}

/** Whether a preset can be compared with its real tape, and its default span (protocol §6.1), in seconds. */
export interface CompareAvailability {
  available: boolean;
  missing?: string | null;
  from_s: number;
  to_s: number;
  grid_s: number;
  max_s: number;
}

/** `meta.compare`: the defaults of every comparison and the depth of the real book (protocol §6.1). */
export interface CompareDefaults {
  from_s: number;
  to_s: number;
  grid_s: number;
  depth?: { mode: string; band_bp?: number };
  notes?: string[];
}

/** `POST /api/sessions` with `compare: true` (protocol §6.2). */
export interface CompareSessionRequest {
  preset: string;
  from_s?: number;
  to_s?: number;
  seed?: number;
  name?: string;
  speed?: number;
  paused?: boolean;
}

/** `compare` of a comparison session as `GET /api/sessions` lists it: how far each track is written. */
export interface CompareSessionInfo {
  from_ns: number;
  to_ns: number;
  sim?: { cached?: boolean; end_ns?: number };
  real?: { cached?: boolean; end_ns?: number };
  [key: string]: unknown;
}

/**
 * How long the creation of a comparison may take, in ms: the server answers once the simulated world is built
 * (a few seconds) and the real span converted (about a second), not after the warm-up.
 */
export const COMPARE_CREATE_TIMEOUT_MS = 180_000;

/**
 * A control of the Laboratorio (protocol §5, `params`): `default` is the preset's value (v1.0 for the C99H1
 * presets), `ui` the range the control allows, `calibrated` the domain the model was calibrated on (outside it
 * the front end marks «outside the validated domain»), `fixed` shown but not editable, with the reason in `note`.
 * Texts are the front end's, keyed by `id`.
 */
export interface ParamSpec {
  id: string;
  group: string;
  kind: "int" | "float";
  unit?: string;
  default: number;
  ui: [number, number];
  calibrated?: [number, number];
  step?: number;
  fixed?: boolean;
  note?: string;
  [key: string]: unknown;
}

/**
 * Ranges of the injections (`limits.inject`): the size of an own order in units of the base asset (the action
 * carries lots: the size over the lot of the feed), the size of a shock in basis points in absolute value (either
 * sign), durations in ns.
 */
export interface InjectLimits {
  large_order: { qty_base: [number, number] };
  perp_shock: { bp_abs: [number, number]; duration_ns: [number, number]; ramp_ns: [number, number] };
  liquidity_withdrawal: { fraction: [number, number]; duration_ns: [number, number]; groups: string[] };
}

/** The ranges of §6 of the plan, used for what `limits.inject` does not give. */
export const DEFAULT_INJECT_LIMITS: InjectLimits = {
  large_order: { qty_base: [0.01, 50] },
  perp_shock: { bp_abs: [1, 200], duration_ns: [1e9, 1_800e9], ramp_ns: [0, 1_800e9] },
  liquidity_withdrawal: { fraction: [0.1, 1], duration_ns: [1e9, 300e9], groups: ["mm", "mmq"] },
};

/** Answer of `POST /api/validate`. */
export interface ValidateResult {
  ok: boolean;
  errors: Array<{ param?: string; message: string }>;
  /** Parameters outside the calibrated domain. */
  outside: string[];
}

export interface ServerLimits {
  max_live?: number;
  /** Fastest paced speed; `speeds` the factors offered (0 = as fast as possible). */
  max_speed?: number;
  speeds?: number[];
  max_step?: number;
  max_seats?: number;
  max_session_mib?: number;
  /** Simulated seconds of history a client gets when it connects. */
  history_s?: number;
  [key: string]: unknown;
}

export interface ServerMeta {
  /** Name and version of the server (`marketlab-dash 1.0.0`). */
  server?: string;
  /** Earlier name of `server`. */
  version?: string;
  proto?: number;
  /** Only recordings: no session can be created. */
  offline?: boolean;
  quantum_ns?: number;
  limits?: ServerLimits;
  presets: PresetInfo[];
  /** Models the server offers, each with its presets (draft 7); absent from earlier servers. */
  models?: ModelInfo[];
  /** Whether the server serves the front end. */
  web?: boolean;
  /** Controls of the Laboratorio: one list, or one list per preset id. */
  params?: ParamSpec[] | Record<string, ParamSpec[]>;
  [key: string]: unknown;
}

/** A model of the market the server offers (the model registry of the simulator side). */
export interface ModelInfo {
  id: string;
  label?: string;
  /** Not validated: offered only when the server is told to. */
  experimental?: boolean;
  /** Ids of its presets, in display order. */
  presets?: string[];
}

/** Id of the reference model, the model of a preset or a session that names none. */
export const DEFAULT_MODEL = "c99h1";

/** The model of a preset. */
export function modelOfPreset(preset: PresetInfo | undefined): string {
  return typeof preset?.model === "string" ? preset.model : DEFAULT_MODEL;
}

/** The models of `/api/meta`, or the reference model alone with every preset (servers before draft 7). */
export function modelsOf(meta: ServerMeta | null): ModelInfo[] {
  const listed = (meta?.models ?? []).filter((model) => typeof model?.id === "string");
  if (listed.length > 0) return listed;
  return [{ id: DEFAULT_MODEL, presets: (meta?.presets ?? []).map((preset) => preset.id) }];
}

/** State of a live session as the server names it. */
export type SessionState = "building" | "warming_up" | "running" | "paused" | "finished" | "failed" | (string & {});

export interface SessionInfo {
  id: string;
  name?: string;
  preset?: string;
  window?: string;
  seed?: number;
  /** Number of desk seats (0 = a pure session). */
  seats?: number;
  horizon_ns?: number;
  warmup_ns?: number;
  state?: SessionState;
  now_ns?: number;
  speed?: number;
  achieved_speed?: number;
  error?: string | null;
  /** The fields of the `verify` event, once the session reached its horizon. */
  verify?: Record<string, unknown> | null;
  /** Clients connected. */
  clients?: number;
  recording?: { state?: string; bytes?: number; chunks?: number };
  published?: { messages?: number; bytes?: number; frames?: number; end_q?: number };
  /** Path of the WebSocket of the session (`/ws/sessions/{id}`). */
  ws?: string;
  /** A comparison session (protocol §6.2). */
  compare?: CompareSessionInfo | null;
  /**
   * The action log so far, as the library lists the injections of a recording (protocol §5, §7.1); `spec.actions`
   * carries the records themselves. Absent from a server before the revision of draft 8 that added it.
   */
  injections?: RecordingInjection[];
  [key: string]: unknown;
}

export interface RecordingInfo {
  name: string;
  bytes?: number;
  /** Last change, in seconds since the epoch. */
  modified_s?: number;
  session?: { name?: string; preset?: string; window?: string; seed?: number; horizon_ns?: number; quantum_ns?: number };
  end_q?: number | null;
  chunks?: number;
  /** Path of the download (`/api/recordings/{name}`). */
  url?: string;
  /** Why the header could not be read, for a damaged file. */
  error?: string;
  [key: string]: unknown;
}

/** State of the verification of a recording of the library (protocol §7.1). */
export type VerificationState = "unverified" | "running" | "reproducible" | "identical_reference" | "mismatch" | "not_applicable" | "error" | (string & {});

/** A row of the verification report of `verify --recording` (`mismatch`). */
export interface VerificationRow {
  feed?: number | string;
  field?: string;
  recorded?: unknown;
  obtained?: unknown;
  ok?: boolean;
  detail?: string;
}

export interface RecordingVerification {
  state: VerificationState;
  /** `running`: how far, 0–1. */
  progress?: number;
  /** `identical_reference`: the name of the run of the reference model. */
  reference?: string;
  until_ns?: number;
  /** When it was checked (s since the epoch) and how long it took (s). */
  checked_s?: number;
  wall_s?: number;
  /** `error`: why it could not run here. */
  message?: string;
  /** `not_applicable`: `real`, `compare`, `no_hashes` or `unreadable`. */
  reason?: string;
  rows?: VerificationRow[];
}

/** An injection of the action log of a recording, structured (protocol §7.1). */
export interface RecordingInjection {
  t_ns: number;
  kind: string;
  held_ns?: number;
  inst?: number;
  [key: string]: unknown;
}

/** The hashes a recording carries (protocol §7.1). */
export interface RecordingHashes {
  log_hash: string;
  econ_hash: string | null;
  events?: number;
  at_ns?: number;
  /** The `verify` event of the session at its horizon; otherwise the last block of hashes of feed 0. */
  final?: boolean;
  twin?: { log_hash?: string; econ_hash?: string | null; events?: number } | null;
}

/** A row of the library, `GET /api/recordings` (protocol draft 8, §7.1); the fields of draft 7 are kept. */
export interface RecordingRow extends RecordingInfo {
  title?: string | null;
  description?: string | null;
  source?: "sim" | "real" | "compare" | (string & {});
  model?: string;
  experimental?: boolean;
  preset?: string | null;
  window?: string | null;
  window_t0_ns?: number | null;
  reference_tape?: "real" | "synthetic" | null;
  seed?: number | null;
  horizon_ns?: number;
  quantum_ns?: number;
  warmup_ns?: number;
  start_ns?: number;
  end_ns?: number;
  recorded_ns?: number;
  desk?: { seats: number; inbound_ns: number; outbound_ns: number } | null;
  probes?: boolean;
  twin?: boolean;
  params?: Array<{ id: string; value: number; default: number | null }>;
  injections?: RecordingInjection[];
  caveats?: string[];
  compare?: { from_ns: number; to_ns: number } | null;
  span?: { from_ns: number; to_ns: number } | null;
  hashes?: RecordingHashes | null;
  verification?: RecordingVerification;
}

/** `POST /api/sessions` with `from_recording` (protocol §7.2): only these fields are taken. */
export interface FromRecordingRequest {
  from_recording: string;
  with_actions?: boolean;
  name?: string;
  speed?: number;
  paused?: boolean;
  warmup_s?: number;
}

/** `POST /api/sessions`; every field is optional and the server refuses any other. */
export interface CreateSessionRequest {
  preset?: string;
  seed?: number;
  duration_s?: number;
  warmup_s?: number;
  /** Desk seats (0 = a pure session, the default). */
  seats?: number;
  name?: string;
  /** Pacing after the warm-up (1 by default; 0 = as fast as possible). */
  speed?: number;
  /** Stay paused after the warm-up. */
  paused?: boolean;
  /** Parameter overrides (ids of `params`). */
  overrides?: Record<string, number>;
  /** Build the world with probes (needed by `liquidity_withdrawal`). */
  probes?: boolean;
  /** An action log to replay: the session is rebuilt up to its last action before it is handed out. */
  actions?: unknown[];
}

function isPair(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length === 2 && value.every((x) => typeof x === "number" && Number.isFinite(x));
}

function isParamSpec(value: unknown): value is ParamSpec {
  if (!value || typeof value !== "object") return false;
  const spec = value as Record<string, unknown>;
  return typeof spec.id === "string" && typeof spec.default === "number" && isPair(spec.ui);
}

/**
 * The controls of a preset in `/api/meta`: `params` as one list (optionally with a `preset` field per entry),
 * as a list per preset id, or as `presets[].params`. Entries that cannot be read are left out; a missing
 * `group` becomes `other` and a missing `kind` is guessed from the default value.
 */
export function paramsOf(meta: ServerMeta | null | undefined, preset?: string | null): ParamSpec[] {
  if (!meta) return [];
  let raw: unknown = meta.params;
  if (raw && !Array.isArray(raw) && typeof raw === "object") {
    const byPreset = raw as Record<string, unknown>;
    raw = (preset && byPreset[preset]) ?? Object.values(byPreset)[0];
  }
  if (!Array.isArray(raw)) {
    const entry = meta.presets?.find((candidate) => candidate.id === preset) ?? meta.presets?.find((candidate) => Array.isArray(candidate.params));
    raw = entry?.params;
  }
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isParamSpec)
    .filter((spec) => preset == null || typeof spec.preset !== "string" || spec.preset === preset)
    .map((spec) => ({
      ...spec,
      group: typeof spec.group === "string" ? spec.group : "other",
      kind: spec.kind === "int" || spec.kind === "float" ? spec.kind : Number.isInteger(spec.default) ? "int" : "float",
      calibrated: isPair(spec.calibrated) ? spec.calibrated : undefined,
    }));
}

/** The ranges of the injections in `/api/meta` (`limits.inject`), completed with those of the plan. */
export function injectLimitsOf(meta: ServerMeta | null | undefined): InjectLimits {
  const raw = (meta?.limits as { inject?: Record<string, Record<string, unknown>> } | undefined)?.inject ?? {};
  const pair = (kind: string, field: string, fallback: [number, number]): [number, number] => {
    const value = raw[kind]?.[field];
    return isPair(value) ? value : fallback;
  };
  const d = DEFAULT_INJECT_LIMITS;
  const groups = raw.liquidity_withdrawal?.groups;
  return {
    large_order: { qty_base: pair("large_order", "qty_base", d.large_order.qty_base) },
    perp_shock: {
      bp_abs: pair("perp_shock", "bp_abs", d.perp_shock.bp_abs),
      duration_ns: pair("perp_shock", "duration_ns", d.perp_shock.duration_ns),
      ramp_ns: pair("perp_shock", "ramp_ns", d.perp_shock.ramp_ns),
    },
    liquidity_withdrawal: {
      fraction: pair("liquidity_withdrawal", "fraction", d.liquidity_withdrawal.fraction),
      duration_ns: pair("liquidity_withdrawal", "duration_ns", d.liquidity_withdrawal.duration_ns),
      groups: Array.isArray(groups) && groups.every((g) => typeof g === "string") ? (groups as string[]) : d.liquidity_withdrawal.groups,
    },
  };
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** The seeds of a preset, in the order of the server (reference first); entries that cannot be read are left out. */
export function seedsOf(preset: PresetInfo | null | undefined): SeedInfo[] {
  const raw = preset?.seeds;
  if (!Array.isArray(raw)) return isNumber(preset?.seed) ? [{ seed: preset.seed, role: "reference" }] : [];
  return raw
    .filter((entry): entry is SeedInfo => !!entry && typeof entry === "object" && isNumber((entry as SeedInfo).seed))
    .map((entry) => ({ seed: entry.seed, role: typeof entry.role === "string" ? entry.role : "other", ...(typeof entry.note === "string" ? { note: entry.note } : {}) }));
}

/** The comparison defaults of `/api/meta` (`meta.compare`), with the ones of the protocol for what it does not give. */
export function compareDefaultsOf(meta: ServerMeta | null | undefined): CompareDefaults {
  const raw = (meta?.compare ?? {}) as Partial<CompareDefaults>;
  return {
    from_s: isNumber(raw.from_s) ? raw.from_s : 600,
    to_s: isNumber(raw.to_s) ? raw.to_s : 1500,
    grid_s: isNumber(raw.grid_s) && raw.grid_s > 0 ? raw.grid_s : 5,
    ...(raw.depth && typeof raw.depth === "object" ? { depth: raw.depth } : {}),
    ...(Array.isArray(raw.notes) ? { notes: raw.notes.filter((note): note is string => typeof note === "string") } : {}),
  };
}

/**
 * The presets that carry a comparison description (§6.1), in the order of the server: those that can be compared
 * and those that cannot, with the reason. A preset without `compare` (an older server) is left out.
 */
export function compareWindowsOf(meta: ServerMeta | null | undefined): Array<PresetInfo & { compare: CompareAvailability }> {
  const defaults = compareDefaultsOf(meta);
  const out: Array<PresetInfo & { compare: CompareAvailability }> = [];
  for (const preset of meta?.presets ?? []) {
    const raw = preset.compare as Partial<CompareAvailability> | undefined;
    if (!raw || typeof raw !== "object") continue;
    out.push({
      ...preset,
      compare: {
        available: raw.available === true && preset.available !== false,
        missing: typeof raw.missing === "string" ? raw.missing : preset.available === false ? (preset.missing ?? null) : null,
        from_s: isNumber(raw.from_s) ? raw.from_s : defaults.from_s,
        to_s: isNumber(raw.to_s) ? raw.to_s : defaults.to_s,
        grid_s: isNumber(raw.grid_s) && raw.grid_s > 0 ? raw.grid_s : defaults.grid_s,
        max_s: isNumber(raw.max_s) ? raw.max_s : 21_600,
      },
    });
  }
  return out;
}

export class ApiClient {
  readonly options: ApiOptions;
  private availability: Promise<boolean> | null = null;

  constructor(options: Partial<ApiOptions> = {}) {
    this.options = {
      baseUrl: options.baseUrl ?? "",
      fetch: options.fetch ?? ((input, init) => fetch(input, init)),
      timeoutMs: options.timeoutMs ?? 5_000,
    };
  }

  /** Absolute or page-relative URL of a path of the server. */
  url(path: string): string {
    return `${this.options.baseUrl.replace(/\/$/, "")}${path}`;
  }

  /** Whether a server answers `/api/meta`; asked once and remembered (`refresh` asks again). */
  available(refresh = false): Promise<boolean> {
    if (!this.availability || refresh) this.availability = this.meta().then((result) => result.ok);
    return this.availability;
  }

  meta(): Promise<ApiResult<ServerMeta>> {
    return this.request<ServerMeta>("GET", "/api/meta");
  }

  listSessions(): Promise<ApiResult<SessionInfo[]>> {
    return this.request<SessionInfo[] | { sessions: SessionInfo[] }>("GET", "/api/sessions").then((result) =>
      result.ok ? { ok: true, data: Array.isArray(result.data) ? result.data : (result.data.sessions ?? []) } : result,
    );
  }

  createSession(request: CreateSessionRequest): Promise<ApiResult<SessionInfo>> {
    return this.request<SessionInfo>("POST", "/api/sessions", request);
  }

  deleteSession(id: string): Promise<ApiResult<unknown>> {
    return this.request("DELETE", `/api/sessions/${encodeURIComponent(id)}`);
  }

  /**
   * Saves the recording of a session into the library; an existing name is kept unless `overwrite`. A
   * `description` goes to the library and to the header of the recording (protocol §7.2).
   */
  /**
   * Saves the recording of a session into the library. The server answers the row of the recording (protocol §7.2),
   * the one of `GET /api/recordings/{name}/info`; a server before that answers its `name`, `bytes` and `url` only.
   */
  saveSession(id: string, name?: string, overwrite = false, description?: string): Promise<ApiResult<RecordingRow>> {
    const body: { name?: string; overwrite?: boolean; description?: string } = {};
    if (name) body.name = name;
    if (overwrite) body.overwrite = true;
    if (description) body.description = description;
    return this.request<RecordingRow>("POST", `/api/sessions/${encodeURIComponent(id)}/save`, body);
  }

  /** The row of one recording of the library (`GET /api/recordings/{name}/info`), to follow its verification. */
  recordingInfo(name: string): Promise<ApiResult<RecordingRow>> {
    return this.request<RecordingRow>("GET", `/api/recordings/${encodeURIComponent(name)}/info`);
  }

  /**
   * Imports a recording into the library (`POST /api/recordings`, protocol §7.2): the bytes of the file as they
   * are. Refusals come with their code (`exists`, `too_large` with `data.max_bytes`, `unreadable`, `bad_name`…).
   */
  importRecording(name: string, bytes: Blob | Uint8Array, options: { overwrite?: boolean; description?: string } = {}, timeoutMs = 600_000): Promise<ApiResult<RecordingRow>> {
    const query = new URLSearchParams({ name });
    if (options.overwrite) query.set("overwrite", "true");
    if (options.description) query.set("description", options.description);
    const body = bytes instanceof Uint8Array ? new Blob([bytes as Uint8Array<ArrayBuffer>]) : bytes;
    return this.send<RecordingRow>("POST", `/api/recordings?${query.toString()}`, body, "application/octet-stream", timeoutMs, true);
  }

  /** Renames a recording and changes its description (`description: null` or `""` clears it). */
  updateRecording(name: string, change: { name?: string; description?: string | null }): Promise<ApiResult<RecordingRow>> {
    return this.request<RecordingRow>("PATCH", `/api/recordings/${encodeURIComponent(name)}`, change, this.options.timeoutMs, true);
  }

  deleteRecording(name: string): Promise<ApiResult<unknown>> {
    return this.request("DELETE", `/api/recordings/${encodeURIComponent(name)}`, undefined, this.options.timeoutMs, true);
  }

  /** Starts the verification of a recording; the answer is its row, `running`. */
  verifyRecording(name: string): Promise<ApiResult<RecordingRow>> {
    return this.request<RecordingRow>("POST", `/api/recordings/${encodeURIComponent(name)}/verify`, {}, this.options.timeoutMs, true);
  }

  /**
   * Opens a simulated recording again as a live session (protocol §7.2): its specification, and its action log
   * with `with_actions`. The server answers once the session is built (with its actions replayed).
   */
  createSessionFromRecording(request: FromRecordingRequest, timeoutMs = COMPARE_CREATE_TIMEOUT_MS): Promise<ApiResult<SessionInfo>> {
    return this.request<SessionInfo>("POST", "/api/sessions", request, timeoutMs, true);
  }

  /**
   * Builds the configuration of a preset with these overrides, dry (protocol §5). A missing `errors` or
   * `outside` in the answer reads as empty.
   */
  validate(overrides: Record<string, unknown>, preset?: string): Promise<ApiResult<ValidateResult>> {
    return this.request<Partial<ValidateResult>>("POST", "/api/validate", { ...(preset ? { preset } : {}), overrides }).then((result) => {
      if (!result.ok) return result;
      const data = result.data ?? {};
      const errors = Array.isArray(data.errors)
        ? data.errors
            .filter((error) => error && typeof error === "object")
            .map((error) => ({ ...(typeof error.param === "string" ? { param: error.param } : {}), message: String(error.message ?? "") }))
        : [];
      const outside = Array.isArray(data.outside) ? data.outside.filter((id): id is string => typeof id === "string") : [];
      return { ok: true, data: { ok: data.ok === true || (data.ok === undefined && errors.length === 0), errors, outside } };
    });
  }

  listRecordings(): Promise<ApiResult<RecordingRow[]>> {
    return this.request<RecordingRow[] | { recordings: RecordingRow[] }>("GET", "/api/recordings").then((result) =>
      result.ok ? { ok: true, data: Array.isArray(result.data) ? result.data : (result.data.recordings ?? []) } : result,
    );
  }

  /** URL of a recording of the library, to read with range requests (`RecordingSource`). */
  recordingUrl(name: string): string {
    return this.url(`/api/recordings/${encodeURIComponent(name)}`);
  }

  convertReal(request: Record<string, unknown>): Promise<ApiResult<RecordingInfo>> {
    return this.request<RecordingInfo>("POST", "/api/real", request);
  }

  /**
   * Creates a comparison session (protocol §6.2). The server answers once the simulated world is built and the
   * real span converted, so the request may take longer than the others (`COMPARE_CREATE_TIMEOUT_MS`); a window,
   * span or seed the guard refuses comes back as `{ ok: false, status: 400, error }` with the reason.
   */
  createCompareSession(request: CompareSessionRequest, timeoutMs = COMPARE_CREATE_TIMEOUT_MS): Promise<ApiResult<SessionInfo>> {
    return this.request<SessionInfo>("POST", "/api/sessions", { ...request, compare: true }, timeoutMs);
  }

  private request<T>(method: string, path: string, body?: unknown, timeoutMs = this.options.timeoutMs, keepData = false): Promise<ApiResult<T>> {
    return this.send<T>(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : "application/json", timeoutMs, keepData);
  }

  /** `keepData`: a refusal keeps the `data` of its body (the routes of the library, protocol §7.2). */
  private async send<T>(method: string, path: string, body: BodyInit | undefined, type: string | undefined, timeoutMs: number, keepData = false): Promise<ApiResult<T>> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await this.options.fetch(this.url(path), {
        method,
        headers: type === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": type },
        body,
        signal: controller?.signal,
      });
      const text = await response.text();
      let data: unknown = null;
      if (text.length > 0) {
        try {
          data = JSON.parse(text);
        } catch {
          return { ok: false, status: response.status, error: `${method} ${path}: the answer is not JSON` };
        }
      }
      if (!response.ok) {
        const reason =
          data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
            ? (data as { error: string }).error
            : `HTTP ${response.status}`;
        const code = data && typeof data === "object" && typeof (data as { code?: unknown }).code === "string" ? (data as { code: string }).code : undefined;
        const details = data && typeof data === "object" ? (data as { data?: unknown }).data : undefined;
        const failure: ApiResult<T> = code !== undefined ? { ok: false, status: response.status, error: reason, code } : { ok: false, status: response.status, error: reason };
        if (keepData && details && typeof details === "object" && !Array.isArray(details)) (failure as { data?: Record<string, unknown> }).data = details as Record<string, unknown>;
        return failure;
      }
      return { ok: true, data: data as T };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      return { ok: false, error: aborted ? `${method} ${path}: no answer in ${timeoutMs} ms` : `${method} ${path}: no server (${error instanceof Error ? error.message : String(error)})` };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}

/** The client of the server the page came from. */
export const api = new ApiClient();
