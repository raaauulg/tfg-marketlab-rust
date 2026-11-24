// Where the page runs (protocol §7): served by `marketlab-dash serve` (with the simulator), by `serve --offline`
// (recordings and results only), as a static site written by `marketlab-dash export-static` (any file server, no
// API at all), or with nothing behind it (the synthetic market of the page, a recording opened from a file).
//
// The answer is asked for when a screen needs it (Sesiones, Laboratorio, Real frente a simulado), not when the page
// loads: a page served without a server would otherwise ask for files it does not have. `/api/meta` is asked first:
// a server answers it (with `offline: true` when it runs offline). Without one, `static.json` next to the page says
// it is a static site. Any request answered with the code `offline` also says the server runs offline.

import { create } from "zustand";
import { api as defaultApi, type ApiClient, type ServerMeta } from "../core/api";

export type DeploymentMode = "unknown" | "server" | "offline" | "static" | "none";

/** `static.json` of a static site (protocol §7.4). */
export interface StaticSite {
  static: true;
  proto?: number;
  server?: string;
  exported_s?: number;
  /** Path of the index of the recordings, relative to the site. */
  recordings: string;
  count?: number;
}

/** The marker file of a static site, relative to the page. */
export const STATIC_MARKER = "static.json";

/** Reads `static.json`: the description of a static site, or null when it is not one. */
export function staticSiteOf(value: unknown): StaticSite | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.static !== true) return null;
  return {
    static: true,
    ...(typeof raw.proto === "number" ? { proto: raw.proto } : {}),
    ...(typeof raw.server === "string" ? { server: raw.server } : {}),
    ...(typeof raw.exported_s === "number" ? { exported_s: raw.exported_s } : {}),
    recordings: typeof raw.recordings === "string" && raw.recordings !== "" ? raw.recordings : "recordings/index.json",
    ...(typeof raw.count === "number" ? { count: raw.count } : {}),
  };
}

export type FetchText = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

interface DeploymentState {
  mode: DeploymentMode;
  /** The `/api/meta` of the server, when there is one. */
  meta: ServerMeta | null;
  site: StaticSite | null;
  /** Finds out where the page runs; asked once unless `force`. */
  detect(force?: boolean): Promise<DeploymentMode>;
  /** A request was refused with the code `offline`: the server runs offline. */
  markOffline(): void;
  /** For the tests: another API client and another way to read the files of the page. */
  configure(options: { api?: ApiClient; fetchText?: FetchText }): void;
}

let client: ApiClient = defaultApi;
let fetchText: FetchText = (url) => fetch(url, { cache: "no-cache" });
let pending: Promise<DeploymentMode> | null = null;

export const useDeployment = create<DeploymentState>((set, get) => ({
  mode: "unknown",
  meta: null,
  site: null,

  detect(force = false) {
    if (pending && !force) return pending;
    pending = (async (): Promise<DeploymentMode> => {
      const meta = await client.meta();
      if (meta.ok) {
        const mode: DeploymentMode = meta.data.offline === true ? "offline" : "server";
        set({ mode, meta: meta.data, site: null });
        return mode;
      }
      if (meta.code === "offline") {
        set({ mode: "offline", meta: null, site: null });
        return "offline";
      }
      try {
        const response = await fetchText(STATIC_MARKER);
        if (response.ok) {
          const site = staticSiteOf(JSON.parse(await response.text()));
          if (site) {
            set({ mode: "static", meta: null, site });
            return "static";
          }
        }
      } catch {
        // Neither a server nor a static site.
      }
      set({ mode: "none", meta: null, site: null });
      return "none";
    })();
    return pending;
  },

  markOffline() {
    if (get().mode !== "offline") set({ mode: "offline" });
  },

  configure(options) {
    if (options.api) client = options.api;
    if (options.fetchText) fetchText = options.fetchText;
    pending = null;
    set({ mode: "unknown", meta: null, site: null });
  },
}));

/** Whether the page can ask for a simulation (a new session, a verification, a saved session). */
export function canSimulate(mode: DeploymentMode): boolean {
  return mode === "server";
}

/** Whether the library can be changed (import, rename, describe, remove): a server, online or offline. */
export function canManageLibrary(mode: DeploymentMode): boolean {
  return mode === "server" || mode === "offline";
}
