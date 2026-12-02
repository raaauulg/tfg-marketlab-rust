// State of «Real frente a simulado»: the windows the server offers, what the person chose (window, span, seed),
// the creation of the comparison session and its failures, and the switches of the screen (synchronised
// columns, the table of the measures).
//
// The comparison session is the session of the application (`useApp`): the transport of the top bar acts on
// both columns at once, which is the common clock of the protocol (§6.2). The screen creates it on request, never
// on its own, because it replaces whatever session the application had.

import { create } from "zustand";
import { useApp } from "../../app/appState";
import { createSource, rememberChoice } from "../../app/sources";
import { api as defaultApi, compareWindowsOf, seedsOf, type ApiClient, type CompareAvailability, type PresetInfo, type ServerMeta } from "../../core/api";
import { compareOfHello, compareRequest, parseWindowToken, seedChoice, spanOptions, type Span } from "./spans";

export type CompareWindow = PresetInfo & { compare: CompareAvailability };

/** Why a comparison could not be opened. */
export type CompareFailure =
  | { kind: "noServer"; reason: string }
  | { kind: "sealed"; window: string; reason: string }
  | { kind: "unknown"; window: string; reason: string }
  | { kind: "busy"; reason: string }
  | { kind: "server"; reason: string };

interface CompareState {
  api: ApiClient;
  meta: ServerMeta | null;
  metaError: string | null;
  /** The preset ids of the windows offered, with their comparison description. */
  windows: CompareWindow[];
  /** The choice of the bar. `preset` may name a window the server does not offer (an address can). */
  preset: string | null;
  span: Span | null;
  seed: number | null;
  phase: "idle" | "creating" | "failed";
  failure: CompareFailure | null;
  /** Whether the tracks of the session last created came from the cache of the server. */
  cached: { sim: boolean; real: boolean } | null;
  synced: boolean;
  tableOpen: boolean;
  setApi(api: ApiClient): void;
  loadMeta(): Promise<void>;
  chooseWindow(preset: string): void;
  chooseSpan(span: Span): void;
  chooseSeed(seed: number): void;
  /** Takes the choice of a comparison session that is already running (on return to the screen). */
  adopt(choice: { preset: string; seed: number | null; span: Span }): void;
  /** Creates the comparison chosen; `closeOthers` first closes every live session of the server. */
  open(closeOthers?: boolean): Promise<boolean>;
  setSynced(on: boolean): void;
  setTableOpen(open: boolean): void;
}

/** The window token of a preset id or of a preset (`ventana-20260921T12Z` → `20260921T12Z`). */
export function tokenOf(preset: string | PresetInfo | null | undefined): string | null {
  if (!preset) return null;
  if (typeof preset !== "string") return preset.window ?? tokenOf(preset.id);
  const match = /(\d{8}T\d{2}Z)$/.exec(preset);
  return match ? match[1] : null;
}

/** The windows of `/api/meta` that are windows of a real tape (the synthetic preset is not one). */
export function windowsOf(meta: ServerMeta | null): CompareWindow[] {
  return compareWindowsOf(meta).filter((preset) => parseWindowToken(tokenOf(preset) ?? undefined) !== null);
}

/** The window chosen by default: the default preset when it is a window, else the first that can be compared. */
export function defaultWindow(windows: readonly CompareWindow[]): CompareWindow | null {
  return windows.find((w) => w.default && w.compare.available) ?? windows.find((w) => w.compare.available) ?? windows[0] ?? null;
}

/**
 * A failure of `POST /api/sessions`, classified for the screen. Whether a window is sealed or unknown is what the
 * server says (`code` `sealed` or `unknown_window`, protocol §6.5), never a guess from the date of the token.
 */
export function failureOf(preset: string, status: number | undefined, reason: string, code?: string): CompareFailure {
  const token = tokenOf(preset);
  if (status === undefined) return { kind: "noServer", reason };
  // A full server answers before it looks at the window: that answer says nothing of the window.
  if (status === 409 || /the limit is/i.test(reason)) return { kind: "busy", reason };
  if (code === "sealed") return { kind: "sealed", window: token ?? preset, reason };
  if (code === "unknown_window" || /unknown preset/i.test(reason)) return { kind: "unknown", window: token ?? preset, reason };
  return { kind: "server", reason };
}

/** The choice an address asks for (`?cmpwin=<preset>&cmpfrom=S&cmpto=S&cmpseed=N`), for links and for tests. */
function choiceFromAddress(): { preset?: string; span?: Span; seed?: number } {
  if (typeof window === "undefined") return {};
  const params = new URLSearchParams(window.location.search);
  const number = (name: string) => (params.has(name) && Number.isFinite(Number(params.get(name))) ? Number(params.get(name)) : undefined);
  const from = number("cmpfrom");
  const to = number("cmpto");
  return {
    ...(params.get("cmpwin") ? { preset: params.get("cmpwin")! } : {}),
    ...(from !== undefined && to !== undefined ? { span: { fromS: from, toS: to } } : {}),
    ...(number("cmpseed") !== undefined ? { seed: number("cmpseed") } : {}),
  };
}

export const useCompare = create<CompareState>((set, get) => ({
  api: defaultApi,
  meta: null,
  metaError: null,
  windows: [],
  preset: null,
  span: null,
  seed: null,
  phase: "idle",
  failure: null,
  cached: null,
  synced: true,
  tableOpen: false,

  setApi(api) {
    set({ api });
  },

  async loadMeta() {
    const result = await get().api.meta();
    if (!result.ok) {
      set({ metaError: result.error, meta: null, windows: [] });
      return;
    }
    const windows = windowsOf(result.data);
    const asked = choiceFromAddress();
    const state = get();
    const preset = state.preset ?? asked.preset ?? defaultWindow(windows)?.id ?? null;
    const chosen = windows.find((w) => w.id === preset) ?? null;
    // A window the server does not offer (an address can name one) keeps the span of the default window, so that
    // opening it asks the server and the screen tells its answer (sealed, unknown).
    const spanOf = chosen ?? defaultWindow(windows);
    const span = state.span ?? asked.span ?? (spanOf ? (spanOptions(spanOf.compare)[0] ?? null) : null);
    const seed = state.seed ?? asked.seed ?? seedChoice(seedsOf(chosen), null);
    set({ meta: result.data, metaError: null, windows, preset, span, seed });
  },

  chooseWindow(preset) {
    const chosen = get().windows.find((w) => w.id === preset) ?? null;
    set({
      preset,
      span: chosen ? (spanOptions(chosen.compare)[0] ?? null) : null,
      seed: seedChoice(seedsOf(chosen), null),
      failure: null,
      phase: "idle",
    });
  },

  chooseSpan(span) {
    set({ span, failure: null, phase: "idle" });
  },

  chooseSeed(seed) {
    set({ seed, failure: null, phase: "idle" });
  },

  adopt(choice) {
    const { preset, span, seed } = get();
    if (preset === choice.preset && span?.fromS === choice.span.fromS && span?.toS === choice.span.toS && seed === choice.seed) return;
    set({ preset: choice.preset, span: choice.span, seed: choice.seed });
  },

  async open(closeOthers = false) {
    const { api, preset, span, seed, windows } = get();
    if (!preset || !span) return false;
    const info = windows.find((w) => w.id === preset) ?? ({ id: preset } as PresetInfo);
    set({ phase: "creating", failure: null });
    // The server keeps a limited number of live sessions: the comparison on screen gives way to the new one, and
    // the other live sessions only when the person asked for it (they are not this screen's).
    const app = useApp.getState();
    const current = (app.session?.source as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof current === "string" && compareOfHello(app.hello)) await api.deleteSession(current);
    if (closeOthers) {
      const listed = await api.listSessions();
      if (listed.ok) for (const other of listed.data) await api.deleteSession(other.id);
    }
    const result = await api.createCompareSession(compareRequest(info, span, seed));
    if (!result.ok) {
      set({ phase: "failed", failure: failureOf(preset, result.status, result.error, result.code) });
      return false;
    }
    const compare = result.data.compare;
    set({ cached: compare ? { sim: compare.sim?.cached === true, real: compare.real?.cached === true } : null });
    const choice = { kind: "live" as const, sessionId: result.data.id };
    rememberChoice(choice);
    try {
      useApp.getState().start(await createSource(choice));
    } catch (error) {
      set({ phase: "failed", failure: { kind: "server", reason: error instanceof Error ? error.message : String(error) } });
      return false;
    }
    set({ phase: "idle" });
    return true;
  },

  setSynced(on) {
    set({ synced: on });
  },

  setTableOpen(open) {
    set({ tableOpen: open });
  },
}));
