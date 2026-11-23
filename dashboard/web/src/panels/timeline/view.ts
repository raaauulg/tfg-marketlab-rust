// The visible window of «Línea de tiempo», shared by the lanes and the rewinder: how long it is and where it
// ends. `headNs` null means the window ends now and follows the session («en directo»); a number pins its
// right edge to that instant of session time.

import { create } from "zustand";

/** Lengths of the visible window offered, in seconds. */
export const VIEW_WINDOWS_S = [30, 60, 180, 300, 600] as const;
export const DEFAULT_VIEW_WINDOW_S = 180;

/** Where the lanes the reader took out are remembered, per browser (a convenience: nothing breaks without it). */
const HIDDEN_KEY = "marketlab.timeline.hiddenLanes";

function readHidden(): string[] {
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(HIDDEN_KEY);
    const value: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

interface TimelineView {
  windowS: number;
  headNs: number | null;
  /** Lanes taken out with the «+» chooser. */
  hiddenLanes: string[];
  toggleLane(id: string): void;
  setWindow(seconds: number): void;
  /** Pins the right edge of the window; null follows the session again. */
  setHead(headNs: number | null): void;
}

export const useTimelineView = create<TimelineView>((set) => ({
  windowS: DEFAULT_VIEW_WINDOW_S,
  headNs: null,
  hiddenLanes: readHidden(),
  toggleLane(id) {
    set((state) => {
      const hiddenLanes = state.hiddenLanes.includes(id) ? state.hiddenLanes.filter((lane) => lane !== id) : [...state.hiddenLanes, id];
      try {
        localStorage.setItem(HIDDEN_KEY, JSON.stringify(hiddenLanes));
      } catch {
        // Storage unavailable: the choice lasts for this page only.
      }
      return { hiddenLanes };
    });
  },
  setWindow(seconds) {
    set({ windowS: seconds });
  },
  setHead(headNs) {
    set({ headNs });
  },
}));

/** Quanta between the right edge of the window and the newest quantum, for a store at `timeNs`. */
export function endBackQuanta(headNs: number | null, timeNs: number, quantumNs: number): number {
  if (headNs === null || headNs >= timeNs) return 0;
  return Math.round((timeNs - headNs) / quantumNs);
}
