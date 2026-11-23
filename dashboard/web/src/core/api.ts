// HTTP client of the dashboard server (transport in `protocol/mlf1.md`, §5).
//
// The page also runs without a server (the synthetic source, a recording opened from a file), so no call
// throws: every one resolves with `{ ok: true, data }` or with `{ ok: false, error }`, and `available()` tells
// whether there is a server at all. The shapes below are what `marketlab-dash serve` answers (checked against
// the server in `web/e2e/live/`); fields the client does not know are kept as they come.
//
// `POST /api/validate` and `POST /api/real` belong to later milestones: until the server has them they
// answer 404, which comes back as `{ ok: false, status: 404 }`.

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number };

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
  [key: string]: unknown;
}

export interface ParameterControl {
  key: string;
  group: string;
  default: unknown;
  calibration?: [number, number];
  ui?: [number, number];
  unit?: string;
  help?: string;
  restart?: boolean;
  [key: string]: unknown;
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
  /** Whether the server serves the front end. */
  web?: boolean;
  parameters?: ParameterControl[];
  [key: string]: unknown;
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
}

export interface FieldError {
  field: string;
  message: string;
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

  /** Saves the recording of a session into the library; an existing name is kept unless `overwrite`. */
  saveSession(id: string, name?: string, overwrite = false): Promise<ApiResult<RecordingInfo>> {
    const body: { name?: string; overwrite?: boolean } = {};
    if (name) body.name = name;
    if (overwrite) body.overwrite = true;
    return this.request<RecordingInfo>("POST", `/api/sessions/${encodeURIComponent(id)}/save`, body);
  }

  validate(overrides: Record<string, unknown>, preset?: string): Promise<ApiResult<{ ok: boolean; errors: FieldError[] }>> {
    return this.request("POST", "/api/validate", { overrides, ...(preset ? { preset } : {}) });
  }

  listRecordings(): Promise<ApiResult<RecordingInfo[]>> {
    return this.request<RecordingInfo[] | { recordings: RecordingInfo[] }>("GET", "/api/recordings").then((result) =>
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

  private async request<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.options.timeoutMs) : null;
    try {
      const response = await this.options.fetch(this.url(path), {
        method,
        headers: body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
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
        return { ok: false, status: response.status, error: reason };
      }
      return { ok: true, data: data as T };
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      return { ok: false, error: aborted ? `${method} ${path}: no answer in ${this.options.timeoutMs} ms` : `${method} ${path}: no server (${error instanceof Error ? error.message : String(error)})` };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}

/** The client of the server the page came from. */
export const api = new ApiClient();
