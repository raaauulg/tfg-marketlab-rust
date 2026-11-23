// What the panels of the Laboratorio read from the session: whether it takes controls, its twin, the rebuild
// under way with an estimate of what is left, and the formatting of short durations.

import { useRef } from "react";
import { useApp } from "../../app/appState";
import type { FeedStore } from "../../core/store";
import { useI18n, type Formatters, type MessageKey, type Translate } from "../../i18n";
import { usePolled } from "../../panels/shared/context";
import { controlOf, hasTwin } from "./labState";
import { refusalText, refusalUnits, type Refusal } from "./refusals";

export interface LabSession {
  /** The session takes injections, forks and rebuilds. */
  interactive: boolean;
  /** The session keeps a twin B (feed 1). */
  twin: boolean;
  storeA: FeedStore | null;
  storeB: FeedStore | null;
}

export function useLabSession(): LabSession {
  const session = useApp((state) => state.session);
  const hello = useApp((state) => state.hello);
  const capabilities = useApp((state) => state.capabilities);
  // The stores of a session change with its description; `hello` is the signal.
  void hello;
  const interactive = capabilities.inject && controlOf(session?.source) !== null;
  return {
    interactive,
    twin: hasTwin(hello),
    storeA: session?.store(0) ?? session?.store() ?? null,
    storeB: session?.store(1) ?? null,
  };
}

export interface Rebuild {
  /** Progress 0 to 1 of the rebuild under way. */
  fraction: number;
  /** Estimated wall seconds left, NaN until it can be estimated. */
  etaS: number;
}

/** Progress of the rebuild under way (`status` `materialising`), or null; polled a few times a second. */
export function useRebuild(): Rebuild | null {
  const session = useApp((state) => state.session);
  const samples = useRef<Array<{ at: number; p: number }>>([]);
  const value = usePolled(() => {
    const raw = (session?.source as { materialising?: unknown } | undefined)?.materialising;
    return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
  }, 250);
  if (value === null) {
    samples.current = [];
    return null;
  }
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  const list = samples.current;
  if (list.length === 0 || list[list.length - 1].p !== value) list.push({ at: now, p: value });
  while (list.length > 20) list.shift();
  let etaS = Number.NaN;
  if (list.length >= 2) {
    const first = list[0];
    const last = list[list.length - 1];
    const rate = (last.p - first.p) / Math.max(1, last.at - first.at);
    if (rate > 0) etaS = (1 - value) / rate / 1000;
  }
  return { fraction: Math.min(1, Math.max(0, value)), etaS };
}

/** A short duration in seconds: «42 s», «3 min 05 s», «2 h». */
export function durationText(t: Translate, fmt: Formatters, seconds: number): string {
  if (!Number.isFinite(seconds)) return "–";
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return t("lab.time.s", { v: fmt.integer(s) });
  if (s < 3600) {
    const m = Math.floor(s / 60);
    const rest = s % 60;
    return rest === 0 ? t("lab.time.min", { v: fmt.integer(m) }) : t("lab.time.minS", { m: fmt.integer(m), s: String(rest).padStart(2, "0") });
  }
  return t("lab.time.h", { v: fmt.compact(s / 3600, 2) });
}

/** Looks a key up in the dictionary when it exists (names of parameters by id); null otherwise. */
export function optionalText(t: Translate, key: string): string | null {
  const text = t(key as MessageKey);
  return text === undefined || text === key ? null : text;
}

/** The text of a refusal of the session, in the language and units of the page. */
export function useRefusalText(): (refusal: Refusal) => string {
  const { t, fmt } = useI18n();
  const feed = useApp((state) => state.hello?.session.feeds[0]);
  const units = refusalUnits(feed, t("unit.base"));
  return (refusal) => refusalText(refusal, t, fmt, units);
}
