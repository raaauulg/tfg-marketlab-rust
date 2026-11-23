// React glue of the study panels: the live studies of the panel's feed, a run held for the life of a
// component, and a slow tick for the readouts that React draws.

import { useEffect, useState } from "react";
import { useFeedStore } from "../../panels/shared/context";
import { attachLive, followApplication, useLive, type LiveStudies } from "../live";
import type { StudyRun } from "../run";
import { presetParams } from "../types";

/** The live studies of the feed the panel shows; null for the moment it takes to attach them. */
export function useLiveStudies(): LiveStudies | null {
  const store = useFeedStore();
  const live = useLive((state) => state.live);
  const current = live && live.store === store ? live : null;
  useEffect(() => {
    // A panel mounted on a store the application has not handed over yet (a test page): attach it.
    if (!current) attachLive(store);
  }, [current, store]);
  return current;
}

/** A run of a study with a preset, acquired while the component is mounted. */
export function useRun(live: LiveStudies | null, studyId: string, presetId: string | undefined): StudyRun | null {
  const [run, setRun] = useState<StudyRun | null>(null);
  useEffect(() => {
    if (!live) return;
    const def = live.engine.definition(studyId);
    if (!def) return;
    const acquired = live.engine.acquire(studyId, presetParams(def, presetId));
    setRun(acquired);
    return () => {
      live.engine.release(acquired);
      setRun(null);
    };
  }, [live, studyId, presetId]);
  return run;
}

/** Re-renders the component every `intervalMs` (the readouts of tiles and tables). */
export function useTick(intervalMs = 250): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return tick;
}

/** Makes sure the alerts follow the application from the moment the panels are loaded. */
export function startFollowing(): void {
  if (typeof window !== "undefined") followApplication();
}
