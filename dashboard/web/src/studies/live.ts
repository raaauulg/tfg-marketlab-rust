// The studies and alerts of the feed on screen, wired to the application.
//
// One `LiveStudies` per store: the study engine, the adapter that feeds it from the store, and the alert
// engine with its actions (bell and history, marks on the time axes, pause of the source). It follows the
// store of the application by itself: this module subscribes to the application state when it is first
// imported (the panel registry imports it through the study panels), so the alerts run whether or not a study
// panel is open. `attachLive` can also be called directly, by a test page or by the application.

import { create } from "zustand";
import { useApp } from "../app/appState";
import { useMarks, type TimeMark } from "../core/marks";
import type { FeedStore } from "../core/store";
import { AlertEngine, type AlertSinks } from "../alerts/engine";
import { useAlertLog, useAlertRules } from "../alerts/store";
import { StoreStudyAdapter, studySourceOf } from "./adapter";
import { StudyEngine } from "./engine";
import { STUDIES } from "./registry";

export interface LiveStudies {
  store: FeedStore;
  engine: StudyEngine;
  adapter: StoreStudyAdapter;
  alerts: AlertEngine;
}

interface LiveState {
  live: LiveStudies | null;
}

export const useLive = create<LiveState>(() => ({ live: null }));

/** Spans of the feed whose book is not usable (the `gap` marks), for the adapter. */
function gapChecker(feed: number): { isBookValid: (endNs: number) => boolean; dispose: () => void } {
  let gaps: TimeMark[] = [];
  const read = (marks: readonly TimeMark[]) => {
    gaps = marks.filter((mark) => mark.kind === "gap" && (mark.feed === undefined || mark.feed === feed));
  };
  read(useMarks.getState().marks);
  const dispose = useMarks.subscribe((state) => read(state.marks));
  return {
    isBookValid(endNs) {
      for (const gap of gaps) if (endNs > gap.tsNs && endNs <= (gap.endNs ?? gap.tsNs)) return false;
      return true;
    },
    dispose,
  };
}

/** The actions of the alerts in the application. */
export function applicationSinks(): AlertSinks {
  return {
    fired(firing, rule) {
      useAlertLog.getState().add(firing, rule.actions.notify);
    },
    ended(firing) {
      useAlertLog.getState().update(firing);
    },
    marks: { add: (mark) => useMarks.getState().add(mark) },
    pause: {
      pause() {
        const app = useApp.getState();
        if (app.status === "playing" && app.capabilities.pause) app.pause();
      },
    },
  };
}

let teardown: (() => void) | null = null;

/** Starts the studies and alerts of a store, replacing those of the previous one. */
export function attachLive(store: FeedStore, sinks: AlertSinks = applicationSinks()): LiveStudies {
  const current = useLive.getState().live;
  if (current && current.store === store) return current;
  teardown?.();
  useAlertLog.getState().clear();
  useMarks.getState().clear((mark) => mark.kind === "alert");

  const engine = new StudyEngine(studySourceOf(store.feed, store.quantumNs), STUDIES, {
    capacity: store.options.historyQuanta,
  });
  const gaps = gapChecker(store.feed.feed);
  const adapter = new StoreStudyAdapter(store, engine, { isBookValid: gaps.isBookValid });
  const alerts = new AlertEngine(engine, sinks);
  alerts.setRules(useAlertRules.getState().rules);
  const offRules = useAlertRules.subscribe((state) => alerts.setRules(state.rules));
  const live: LiveStudies = { store, engine, adapter, alerts };
  teardown = () => {
    offRules();
    alerts.dispose();
    adapter.dispose();
    gaps.dispose();
    teardown = null;
  };
  useLive.setState({ live });
  return live;
}

/** Stops the studies and alerts of the current store. */
export function detachLive(): void {
  teardown?.();
  useLive.setState({ live: null });
}

let following = false;

/** What the end-to-end test of the alerts reads (`web/e2e/alert.mjs`), with `?e2e=1` in the address. */
export interface AlertProbe {
  status: string;
  timeNs: number | null;
  unread: number;
  firings: Array<{ ruleId: string; tsNs: number; sinceNs: number; endNs: number | null; values: number[]; thresholds: number[]; paused: boolean }>;
  marks: Array<{ id: string; tsNs: number; endNs: number | null; label: string | null }>;
  rules: Array<{ id: string; name: string | null; state: string | null }>;
  runs: Array<{ study: string; params: Record<string, number>; values: number[]; progress: number[] }>;
}

function underTest(): boolean {
  try {
    return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("e2e") === "1";
  } catch {
    return false;
  }
}

function probe(): AlertProbe {
  const app = useApp.getState();
  const live = useLive.getState().live;
  const log = useAlertLog.getState();
  return {
    status: app.status,
    timeNs: app.store ? app.store.timeNs : null,
    unread: log.unread,
    firings: log.firings.map((firing) => ({
      ruleId: firing.ruleId,
      tsNs: firing.tsNs,
      sinceNs: firing.sinceNs,
      endNs: firing.endNs ?? null,
      values: [...firing.values],
      thresholds: [...firing.thresholds],
      paused: firing.paused,
    })),
    marks: useMarks
      .getState()
      .marks.filter((mark) => mark.kind === "alert")
      .map((mark) => ({ id: mark.id, tsNs: mark.tsNs, endNs: mark.endNs ?? null, label: mark.label ?? null })),
    rules: useAlertRules.getState().rules.map((rule) => ({ id: rule.id, name: rule.name ?? null, state: live?.alerts.status(rule.id)?.state ?? null })),
    runs: (live?.engine.runs ?? []).map((run) => ({
      study: run.def.id,
      params: { ...run.params },
      values: [...run.values],
      progress: [...run.progress],
    })),
  };
}

/** Follows the store of the application: attaches to every new one, detaches when there is none. */
export function followApplication(): void {
  if (following) return;
  following = true;
  if (underTest()) (window as unknown as { __mlAlerts?: () => AlertProbe }).__mlAlerts = probe;
  const sync = (store: FeedStore | null) => {
    if (store) attachLive(store);
    else if (useLive.getState().live) detachLive();
  };
  sync(useApp.getState().store);
  useApp.subscribe((state, previous) => {
    if (state.store !== previous.store) sync(state.store);
  });
}
