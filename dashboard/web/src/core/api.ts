// HTTP client of the dashboard server (`refs/diseno-servidor.md`, §4).
//
// The page also runs without a server (the synthetic source, a recording opened from a file), so no call
// throws: every one resolves with `{ ok: true, data }` or with `{ ok: false, error }`, and `available()` tells
// whether there is a server at all. The shapes of the answers are the server's draft; fields the client does
// not know are kept as they come.

import type { SessionSpec } from "./protocol";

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
  label?: string;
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

export interface ServerMeta {
  version: string;
  presets: PresetInfo[];
  limits?: Record<string, unknown>;
  parameters?: ParameterControl[];
  [key: string]: unknown;
}

export interface SessionInfo {
  id: string;
  name?: string;
  kind?: string;
  status?: string;
  [key: string]: unknown;
}

export interface RecordingInfo {
  name: string;
  bytes?: number;
  [key: string]: unknown;
}

export interface CreateSessionRequest {
  preset?: string;
  spec?: Partial<SessionSpec>;
  name?: string;
  speed?: number;
  [key: string]: unknown;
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

  saveSession(id: string, name?: string): Promise<ApiResult<RecordingInfo>> {
    return this.request<RecordingInfo>("POST", `/api/sessions/${encodeURIComponent(id)}/save`, name ? { name } : {});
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
