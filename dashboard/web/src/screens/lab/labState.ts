// State of the Laboratorio: the parameter catalog of the server and the values being edited, their validation,
// the forms of the injections, the action log of the session and what the session answered to each control.
//
// The control messages that only a live session takes (`respec`, `fork`, `inject`; protocol §3) go through
// the source of the session: `inject` and `fork` are part of every source that can take them, and `respec`
// goes through the source's generic `command`.

import { create } from "zustand";
import { useApp } from "../../app/appState";
import { createSource, rememberChoice } from "../../app/sources";
import { alignWorlds, seriesOf } from "./series";
import { api as defaultApi, injectLimitsOf, paramsOf, type ApiClient, type CreateSessionRequest, type InjectLimits, type ParamSpec, type PresetInfo, type ServerMeta } from "../../core/api";
import type { AckMessage, EventMessage, HelloMessage, SessionDescription } from "../../core/protocol";
import type { FeedSource } from "../../core/sources";
import {
  actionLog,
  DEFAULT_ORDER,
  DEFAULT_SHOCK,
  DEFAULT_WITHDRAWAL,
  type ActionRecord,
  type InjectionKind,
  type OrderForm,
  type ShockForm,
  type WithdrawalForm,
} from "./actions";
import { localError, overridesOf, respecMessage, valuesOf, type LocalError } from "./params";
import { noAnswerOf, refusalOf, type NoAnswer, type Refusal } from "./refusals";

/** Wait after the last keystroke before the values are sent to `POST /api/validate`, in ms. */
export const VALIDATE_DELAY_MS = 350;

export type Outcome =
  | { state: "idle" }
  | { state: "sending" }
  | { state: "sent"; text?: string }
  | { state: "refused"; refusal: Refusal }
  /** The server did not answer: not a refusal (it may still be applied, except `offline`). */
  | { state: "unanswered"; why: NoAnswer };

/** What an `ack` says of a control message, for the page. */
export function outcomeOf(ack: AckMessage, text?: string, context?: Refusal["context"]): Outcome {
  if (ack.ok) return text === undefined ? { state: "sent" } : { state: "sent", text };
  const why = noAnswerOf(ack);
  return why ? { state: "unanswered", why } : { state: "refused", refusal: refusalOf(ack, context) };
}

/**
 * An action the server holds for later (protocol §3, `at_ns` of `large_order` and `liquidity_withdrawal`): it
 * enters the action log only when it is applied, so the page keeps it in the meantime to show it and to withdraw
 * it (`unschedule`).
 */
export interface HeldAction {
  kind: string;
  atNs: number;
  action: Record<string, unknown>;
}

/** An event waiting for its instant: held by the server, or already in the log with a later `at_ns` (a shock). */
export interface ScheduledItem {
  kind: string;
  atNs: number;
  action: Record<string, unknown>;
  held: boolean;
}

/** Where a new session with the window and horizon of the Laboratorio stands. */
export type NewSessionState =
  | { state: "idle" }
  | { state: "sending" }
  /** The server keeps one live session at a time: the current one has to be closed first (asked for). */
  | { state: "confirm" }
  /** The server would refuse the values in the window chosen (its texts, in its words). */
  | { state: "invalid"; errors: string[] }
  | { state: "failed"; reason: string }
  /**
   * The current session was closed and the new one could not be created: the page says so and offers to open the
   * previous one again (its configuration, from the start: what it had run is gone unless it was saved).
   */
  | { state: "lost"; reason: string; previous: CreateSessionRequest | null };

/** What opens again a session like the one described: its window, seed, horizon, changes, probes and seats. */
export function requestOf(session: SessionDescription): CreateSessionRequest {
  const overrides: Record<string, number> = {};
  for (const [id, value] of Object.entries(session.spec.overrides ?? {})) if (typeof value === "number" && Number.isFinite(value)) overrides[id] = value;
  return {
    preset: session.spec.preset,
    seed: session.spec.seed,
    duration_s: Math.round(session.horizon_ns / 1e9),
    overrides,
    ...(session.spec.probes !== undefined ? { probes: session.spec.probes } : {}),
    seats: session.spec.seats.length,
  };
}

/** Why a request cannot open a session in its window, before anything is closed for it; null when it can. */
export function requestProblem(request: CreateSessionRequest, meta: ServerMeta | null): string | null {
  const preset = meta?.presets.find((candidate) => candidate.id === request.preset);
  if (!preset) return `unknown preset ${request.preset ?? "(none)"}`;
  if (preset.available === false) return `preset ${preset.id} is not available${preset.missing ? `: ${preset.missing}` : ""}`;
  const longest = preset.max_duration_s ?? preset.duration_s;
  const duration = request.duration_s;
  if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || (longest !== undefined && duration > longest))) return `preset ${preset.id} lasts at most ${longest ?? "?"} s`;
  return null;
}

/** The last day whose inputs a new session may take (the data after it are sealed). */
export const LAST_OPEN_DAY = "2026-11-07";

/** The day of a window token (`20260921T12Z` → `2026-09-21`); null for a window without one (synthetic). */
export function windowDay(window: string | undefined): string | null {
  const match = /^(\d{4})(\d{2})(\d{2})T/.exec(window ?? "");
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

/** The presets a new session may take: available, with their inputs on or before `LAST_OPEN_DAY`. */
export function sessionWindows(meta: ServerMeta | null): PresetInfo[] {
  return (meta?.presets ?? []).filter((preset) => {
    if (preset.available === false) return false;
    const day = windowDay(preset.window);
    return day === null || day <= LAST_OPEN_DAY;
  });
}

export interface Validation {
  /** A request is on its way, or waiting for the typing to stop. */
  pending: boolean;
  /** Errors of the server by parameter, and those it gave without one. */
  errors: Record<string, string>;
  general: string[];
  /** Parameters the server marks outside the calibrated domain (null until it answered). */
  outside: string[] | null;
  /** Why the server could not be asked. */
  failed: string | null;
}

const NO_VALIDATION: Validation = { pending: false, errors: {}, general: [], outside: null, failed: null };

type Control = (op: string, fields?: Record<string, unknown>) => Promise<AckMessage>;

/** The generic control channel of a source, when it has one (the live source and the Laboratorio's double). */
export function controlOf(source: FeedSource | null | undefined): Control | null {
  const candidate = source as (FeedSource & { command?: unknown }) | null | undefined;
  if (!candidate || typeof candidate.command !== "function") return null;
  return (op, fields = {}) => (candidate.command as Control).call(candidate, op, fields);
}

/** The overrides the session runs with (`hello.session.spec.overrides`), numbers only. */
export function appliedOverrides(hello: HelloMessage | null): Record<string, number> {
  const raw = hello?.session.spec.overrides ?? {};
  const out: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw)) if (typeof value === "number") out[id] = value;
  return out;
}

/** The warnings of the session (`hello.session.caveats`). */
export function caveatsOf(hello: HelloMessage | null): string[] {
  const raw = (hello?.session as { caveats?: unknown } | undefined)?.caveats;
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
}

/** Whether the session keeps a twin (feed 1, B). */
export function hasTwin(hello: HelloMessage | null): boolean {
  return hello?.session.feeds.some((feed) => feed.feed === 1) ?? false;
}

interface LabState {
  api: ApiClient;
  meta: ServerMeta | null;
  metaState: "idle" | "loading" | "ok" | "error";
  /** Values being edited, by parameter id (every parameter of the catalog). */
  draft: Record<string, number>;
  /** The overrides the draft was last reset to (those of the session), as JSON. */
  draftBase: string;
  validation: Validation;
  /** Keep the world being replaced as B when applying («compare with the base»). */
  twin: boolean;
  apply: Outcome;
  fork: Outcome;
  /** Injection form. */
  kind: InjectionKind;
  order: OrderForm;
  shock: ShockForm;
  withdrawal: WithdrawalForm;
  when: "now" | "schedule";
  atText: string;
  inject: Outcome;
  /** `action` events received from the session since it started (the log is rebuilt from them and `hello`). */
  actionEvents: EventMessage[];
  /** Actions accepted for later and not applied yet. */
  held: HeldAction[];
  newSession: NewSessionState;

  setApi(api: ApiClient): void;
  loadMeta(force?: boolean): Promise<void>;
  setValue(id: string, value: number): void;
  resetValue(id: string): void;
  resetAll(): void;
  discard(): void;
  setTwin(on: boolean): void;
  applyDraft(): Promise<void>;
  setFork(on: boolean): Promise<void>;
  setKind(kind: InjectionKind): void;
  setOrder(order: Partial<OrderForm>): void;
  setShock(shock: Partial<ShockForm>): void;
  setWithdrawal(withdrawal: Partial<WithdrawalForm>): void;
  setWhen(when: "now" | "schedule"): void;
  setAtText(text: string): void;
  send(action: Record<string, unknown>, what: string): Promise<AckMessage | null>;
  /** Withdraws an event that waits for its instant (`unschedule`). */
  unschedule(item: ScheduledItem, what: string): Promise<AckMessage | null>;
  /**
   * A new session with another window or horizon (they are fixed when a session is created): checked against the
   * window first, then created and opened. `closeCurrent` closes the session on view first (the server keeps one
   * live session at a time; it is asked for when the server says so).
   */
  startSession(request: CreateSessionRequest, closeCurrent?: boolean): Promise<void>;
  /** After a `lost` new session: opens the previous one again. */
  reopenPrevious(): Promise<void>;
  cancelNewSession(): void;
}

let validateTimer: ReturnType<typeof setTimeout> | null = null;
let validateSerial = 0;

export const useLab = create<LabState>((set, get) => ({
  api: defaultApi,
  meta: null,
  metaState: "idle",
  draft: {},
  draftBase: "",
  validation: NO_VALIDATION,
  twin: true,
  apply: { state: "idle" },
  fork: { state: "idle" },
  kind: "large_order",
  order: DEFAULT_ORDER,
  shock: DEFAULT_SHOCK,
  withdrawal: DEFAULT_WITHDRAWAL,
  when: "now",
  atText: "",
  inject: { state: "idle" },
  actionEvents: [],
  held: [],
  newSession: { state: "idle" },

  setApi(api) {
    set({ api, meta: null, metaState: "idle" });
    void get().loadMeta();
  },

  async loadMeta(force = false) {
    const { metaState, api } = get();
    if (!force && (metaState === "loading" || metaState === "ok")) return;
    set({ metaState: "loading" });
    const result = await api.meta();
    if (get().api !== api) return;
    set(result.ok ? { meta: result.data, metaState: "ok" } : { metaState: "error" });
    syncDraft(true);
  },

  setValue(id, value) {
    set({ draft: { ...get().draft, [id]: value }, apply: { state: "idle" } });
    scheduleValidation();
  },

  resetValue(id) {
    const spec = catalog().find((candidate) => candidate.id === id);
    if (spec) get().setValue(id, spec.default);
  },

  resetAll() {
    set({ draft: valuesOf(catalog(), {}), apply: { state: "idle" } });
    scheduleValidation();
  },

  discard() {
    set({ draft: valuesOf(catalog(), appliedOverrides(useApp.getState().hello)), apply: { state: "idle" } });
    scheduleValidation();
  },

  setTwin(on) {
    set({ twin: on });
  },

  async applyDraft() {
    const control = controlOf(useApp.getState().session?.source);
    if (!control) return;
    const overrides = overridesOf(catalog(), get().draft);
    set({ apply: { state: "sending" } });
    const ack = await control("respec", respecMessage(overrides, get().twin));
    set({ apply: outcomeOf(ack) });
  },

  async setFork(on) {
    const source = useApp.getState().session?.source;
    if (!source?.fork) return;
    set({ fork: { state: "sending" } });
    const ack = await source.fork(on);
    set({ fork: outcomeOf(ack) });
  },

  setKind(kind) {
    set({ kind, inject: { state: "idle" } });
  },
  setOrder(order) {
    set({ order: { ...get().order, ...order } });
  },
  setShock(shock) {
    set({ shock: { ...get().shock, ...shock } });
  },
  setWithdrawal(withdrawal) {
    set({ withdrawal: { ...get().withdrawal, ...withdrawal } });
  },
  setWhen(when) {
    set({ when });
  },
  setAtText(text) {
    set({ atText: text });
  },

  async send(action, what) {
    const source = useApp.getState().session?.source;
    if (!source?.inject) return null;
    set({ inject: { state: "sending" } });
    const nowNs = useApp.getState().session?.store(0)?.timeNs ?? 0;
    // A shock is answered when the world rebuilt with it is swapped in: until then it is listed as being built
    // (its instant unknown when the server picks it), with the progress of the rebuild.
    const kind = String(action.kind ?? "");
    const building: HeldAction | null = kind === "perp_shock" ? { kind, atNs: typeof action.at_ns === "number" ? action.at_ns : Number.NaN, action } : null;
    if (building) set({ held: [...get().held, building] });
    const ack = await source.inject(action);
    if (building) set({ held: get().held.filter((item) => item !== building) });
    set({ inject: outcomeOf(ack, what) });
    // A held action is answered at once with `data: { scheduled: true, at_ns }`; its `action` event comes when it
    // is applied. A server that does not say so is taken at its word when the instant is still ahead. A shock is
    // answered with the instant it takes (`data.at_ns`); if its `action` event has not come yet, the page keeps it
    // until it does.
    const data = ack.data ?? {};
    const sentAt = typeof action.at_ns === "number" ? action.at_ns : null;
    const at = typeof data.at_ns === "number" ? data.at_ns : sentAt;
    const shockPending = kind === "perp_shock" && at !== null && !sessionActions().some((record) => record.kind === kind && record.atNs === at);
    const scheduled = shockPending || (kind !== "perp_shock" && (data.scheduled === true || (data.scheduled === undefined && at !== null && at > nowNs && HELD_KINDS.has(kind))));
    if (ack.ok && scheduled && at !== null && !get().held.some((item) => item.kind === kind && item.atNs === at)) set({ held: [...get().held, { kind, atNs: at, action }] });
    return ack;
  },

  async unschedule(item, what) {
    const control = controlOf(useApp.getState().session?.source);
    if (!control) return null;
    if (!Number.isFinite(item.atNs)) {
      // A shock still being built: it is part of the world that is being made, and cannot be withdrawn.
      set({ inject: { state: "refused", refusal: { reason: "", context: "unschedule_perp_shock" } } });
      return null;
    }
    set({ inject: { state: "sending" } });
    const ack = await control("unschedule", { at_ns: item.atNs, kind: item.kind });
    if (ack.ok) {
      set({ inject: { state: "sent", text: what }, held: get().held.filter((held) => !(held.kind === item.kind && held.atNs === item.atNs)) });
    } else {
      set({ inject: outcomeOf(ack, undefined, item.kind === "perp_shock" ? "unschedule_perp_shock" : undefined) });
      // Nothing left to withdraw: it was applied meanwhile.
      if (ack.code === "not_scheduled") set({ held: get().held.filter((held) => !(held.kind === item.kind && held.atNs === item.atNs)) });
    }
    return ack;
  },

  async startSession(request, closeCurrent = false) {
    const { api } = get();
    const app = useApp.getState();
    set({ newSession: { state: "sending" } });
    // A source that makes its own sessions (the test double) takes the request itself.
    const own = app.session?.source as { newSession?: (request: CreateSessionRequest) => void } | undefined;
    if (typeof own?.newSession === "function") {
      own.newSession(request);
      set({ newSession: { state: "idle" } });
      return;
    }
    // Nothing is closed for a request the server would refuse: a window it does not have, a horizon longer than
    // the window's, values it does not admit there, or values it could not check.
    const problem = requestProblem(request, get().meta);
    if (problem) {
      set({ newSession: { state: "failed", reason: problem } });
      return;
    }
    const checked = await api.validate(request.overrides ?? {}, request.preset);
    if (!checked.ok) {
      set({ newSession: { state: "failed", reason: checked.error } });
      return;
    }
    if (!checked.data.ok) {
      set({ newSession: { state: "invalid", errors: checked.data.errors.map((error) => (error.param ? `${error.param}: ${error.message}` : error.message)) } });
      return;
    }
    const current = app.hello?.session.id;
    if (!closeCurrent) {
      // The server keeps `limits.max_live` live sessions: at the limit, ask before closing the current one.
      const listed = await api.listSessions();
      const live = listed.ok ? listed.data.filter((session) => session.state !== "finished" && session.state !== "failed").length : 0;
      if (live >= (get().meta?.limits?.max_live ?? Number.POSITIVE_INFINITY)) {
        set({ newSession: { state: "confirm" } });
        return;
      }
    }
    // With room for one more, the new session is made first and the current one closed after it.
    let closed = false;
    const previous = app.hello && app.kind === "live" ? requestOf(app.hello.session) : null;
    if (closeCurrent && current && app.kind === "live") {
      const listed = await api.listSessions();
      const live = listed.ok ? listed.data.filter((session) => session.state !== "finished" && session.state !== "failed").length : Number.POSITIVE_INFINITY;
      if (live >= (get().meta?.limits?.max_live ?? Number.POSITIVE_INFINITY)) {
        const deleted = await api.deleteSession(current);
        if (!deleted.ok && deleted.status !== 404) {
          set({ newSession: { state: "failed", reason: deleted.error } });
          return;
        }
        closed = true;
      }
    }
    const created = await api.createSession(request);
    if (!created.ok) {
      set({
        newSession: closed
          ? { state: "lost", reason: created.error, previous }
          : created.status === 409 && !closeCurrent
            ? { state: "confirm" }
            : { state: "failed", reason: created.error },
      });
      return;
    }
    if (closeCurrent && !closed && current && app.kind === "live") await api.deleteSession(current);
    await openSession(created.data.id);
    set({ newSession: { state: "idle" } });
  },

  async reopenPrevious() {
    const status = get().newSession;
    if (status.state !== "lost" || !status.previous) return;
    const previous = status.previous;
    set({ newSession: { state: "sending" } });
    const created = await get().api.createSession(previous);
    if (!created.ok) {
      set({ newSession: { state: "lost", reason: created.error, previous } });
      return;
    }
    await openSession(created.data.id);
    set({ newSession: { state: "idle" } });
  },

  cancelNewSession() {
    set({ newSession: { state: "idle" } });
  },
}));

/** Puts a live session on view and remembers it as the source of the page. */
async function openSession(sessionId: string): Promise<void> {
  const choice = { kind: "live" as const, sessionId };
  rememberChoice(choice);
  useApp.getState().start(await createSource(choice));
}

/** The catalog of the session's preset. */
export function catalog(): ParamSpec[] {
  const { meta } = useLab.getState();
  return paramsOf(meta, useApp.getState().hello?.session.spec.preset ?? null);
}

/** The ranges of the injections. */
export function injectLimits(): InjectLimits {
  return injectLimitsOf(useLab.getState().meta);
}

/** Kinds the server holds for later (the shock is built into the world at once and is in the log). */
const HELD_KINDS = new Set(["large_order", "liquidity_withdrawal"]);

/** The events that wait for their instant, in time order. */
export function scheduledItems(nowNs: number): ScheduledItem[] {
  const logged: ScheduledItem[] = sessionActions()
    .filter((record) => record.atNs > nowNs)
    .map((record) => ({ kind: record.kind, atNs: record.atNs, action: record.action, held: false }));
  const held: ScheduledItem[] = useLab
    .getState()
    .held.filter((item) => !Number.isFinite(item.atNs) || item.atNs > nowNs - 1e9)
    .map((item) => ({ ...item, held: true }));
  // Those whose instant is not known yet (a shock being built) go last.
  const order = (item: ScheduledItem) => (Number.isFinite(item.atNs) ? item.atNs : Number.POSITIVE_INFINITY);
  return [...logged, ...held].sort((a, b) => order(a) - order(b));
}

/** The accepted injections of the session, in time order. */
export function sessionActions(): ActionRecord[] {
  const hello = useApp.getState().hello;
  return actionLog(hello?.session.spec.actions, useLab.getState().actionEvents as unknown as Array<Record<string, unknown>>, hello?.session.quantum_ns ?? 1e8);
}

/** Errors the page sees in the draft by itself, by parameter. */
export function localErrors(specs: readonly ParamSpec[], draft: Record<string, number>): Record<string, LocalError> {
  const out: Record<string, LocalError> = {};
  for (const spec of specs) {
    const error = localError(spec, draft[spec.id] ?? spec.default);
    if (error) out[spec.id] = error;
  }
  return out;
}

/**
 * Puts the draft back on the overrides of the session when they change (a rebuild was applied, another session
 * started), unless the person is editing something else. `force` takes them in any case.
 */
function syncDraft(force = false): void {
  const specs = catalog();
  if (specs.length === 0) return;
  const applied = appliedOverrides(useApp.getState().hello);
  const base = JSON.stringify(applied);
  const { draft, draftBase } = useLab.getState();
  if (!force && base === draftBase) return;
  const previous = draftBase ? (JSON.parse(draftBase) as Record<string, number>) : {};
  const untouched = JSON.stringify(overridesOf(specs, draft)) === JSON.stringify(overridesOf(specs, valuesOf(specs, previous)));
  if (force || untouched || Object.keys(draft).length === 0) {
    useLab.setState({ draft: valuesOf(specs, applied), draftBase: base, validation: NO_VALIDATION });
  } else {
    useLab.setState({ draftBase: base });
  }
}

/** Sends the draft to the server once the typing stops; the page's own checks go first. */
function scheduleValidation(): void {
  if (validateTimer !== null) clearTimeout(validateTimer);
  const specs = catalog();
  const { draft } = useLab.getState();
  if (Object.keys(localErrors(specs, draft)).length > 0) {
    useLab.setState({ validation: { ...useLab.getState().validation, pending: false } });
    return;
  }
  useLab.setState({ validation: { ...useLab.getState().validation, pending: true } });
  const serial = ++validateSerial;
  validateTimer = setTimeout(() => {
    validateTimer = null;
    const { api } = useLab.getState();
    const preset = useApp.getState().hello?.session.spec.preset;
    void api.validate(overridesOf(specs, useLab.getState().draft), preset).then((result) => {
      if (serial !== validateSerial) return;
      if (!result.ok) {
        useLab.setState({ validation: { ...NO_VALIDATION, failed: result.error } });
        return;
      }
      const errors: Record<string, string> = {};
      const general: string[] = [];
      for (const error of result.data.errors) {
        if (error.param && specs.some((spec) => spec.id === error.param)) errors[error.param] = error.message;
        else general.push(error.param ? `${error.param}: ${error.message}` : error.message);
      }
      useLab.setState({ validation: { pending: false, errors, general, outside: result.data.outside, failed: null } });
    });
  }, VALIDATE_DELAY_MS);
}

/**
 * The recorders of A and B, started as soon as a live session describes its worlds (so they hold the history a
 * swap would otherwise take away) and aligned with the `since_q` of each feed.
 */
function followWorlds(): void {
  const { session, hello } = useApp.getState();
  const feeds = hello?.session.feeds ?? [];
  if (!session || !feeds.some((feed) => typeof feed.since_q === "number")) return;
  const a = session.store(0);
  if (!a) return;
  const b = session.store(1);
  alignWorlds(seriesOf(a), b ? seriesOf(b) : null, feeds.find((feed) => feed.feed === 0)?.since_q, feeds.find((feed) => feed.feed === 1)?.since_q);
}

// Follow the session: its description (overrides, feeds) and its `action` events.
let followedSession: unknown = null;
useApp.subscribe((state, previous) => {
  if (state.session !== followedSession) {
    followedSession = state.session;
    useLab.setState({ actionEvents: [], held: [], apply: { state: "idle" }, fork: { state: "idle" }, inject: { state: "idle" } });
  }
  if (state.hello !== previous.hello) {
    syncDraft();
    followWorlds();
  }
  if (state.events !== previous.events) {
    const known = new Set(previous.events);
    const fresh = state.events.filter((event) => !known.has(event) && event.kind === "action");
    if (fresh.length > 0) {
      const { actionEvents, held } = useLab.getState();
      // A held action that is applied enters the log: it is no longer the page's to keep.
      const applied = actionLog([], fresh as unknown as Array<Record<string, unknown>>, state.hello?.session.quantum_ns ?? 1e8);
      // ... and one refused when its instant came is not waiting any more either.
      const actionOf = (event: EventMessage): Record<string, unknown> | null => {
        const action = (event.action as { action?: Record<string, unknown> } | undefined)?.action ?? (event.action as Record<string, unknown> | undefined);
        return typeof action === "object" && action !== null ? action : null;
      };
      const refused = fresh.filter((event) => event.ok === false && actionOf(event) !== null);
      const refusedHeld = refused.filter((event) => held.some((item) => item.kind === actionOf(event)?.kind && item.atNs === actionOf(event)?.at_ns));
      const left = held.filter(
        (item) =>
          !applied.some((record) => record.kind === item.kind && (record.action.at_ns === item.atNs || record.boundaryNs >= item.atNs)) &&
          !refused.some((event) => actionOf(event)?.kind === item.kind && actionOf(event)?.at_ns === item.atNs),
      );
      // What the server held and refused when its instant came (a passive limit that would cross then) is said
      // where the injections answer, with its instant.
      const last = refusedHeld.at(-1);
      const late: Partial<LabState> = last
        ? {
            inject: {
              state: "refused",
              refusal: {
                ...refusalOf({ t: "ack", id: 0, ok: false, reason: typeof last.reason === "string" ? last.reason : "", ...(typeof last.code === "string" ? { code: last.code } : {}), ...(last.data && typeof last.data === "object" ? { data: last.data as Record<string, unknown> } : {}) }),
                context: "held",
                atNs: Number(actionOf(last)?.at_ns),
              },
            },
          }
        : {};
      useLab.setState({ actionEvents: [...actionEvents, ...fresh], ...(left.length !== held.length ? { held: left } : {}), ...late });
    }
  }
});
