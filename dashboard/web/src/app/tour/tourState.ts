// The guided tour of Mercado (the approved design): six steps (the book, depth over time, transport and clock, live
// studies, alerts, layout), each pointing at its panel. A layout without that panel points at its equivalent and
// says so. It opens by itself on the first visit to Mercado (remembered per browser) and again from «Ayuda».
//
// Automated browsers (`navigator.webdriver`) do not get it by themselves, so the visual audits of the market screen
// see the screen and not the tour; `?tour=1` asks for it anyway (the e2e of the tour) and `?tour=0` never shows it.

import { create } from "zustand";
import type { MessageKey } from "../../i18n";

/** Where a step points: the first candidate on screen wins; `note` says how it differs from the design's panel. */
export interface TourTarget {
  /** CSS selectors; the highlight covers every one of them that is on screen. */
  selectors: readonly string[];
  note?: MessageKey;
}

export interface TourStep {
  id: "book" | "depth" | "transport" | "studies" | "alerts" | "layout";
  title: MessageKey;
  text: MessageKey;
  /** The legend of the book (ask, bid, mid) under the text. */
  legend?: boolean;
  foot?: MessageKey;
  targets: readonly TourTarget[];
}

const panel = (id: string) => `[data-testid="panel-${id}"]`;

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: "book",
    title: "tour.book.title",
    text: "tour.book.text",
    legend: true,
    foot: "tour.book.foot",
    targets: [{ selectors: [panel("ladder")] }, { selectors: [panel("book-focus")], note: "tour.book.focus" }],
  },
  {
    id: "depth",
    title: "tour.depth.title",
    text: "tour.depth.text",
    targets: [
      { selectors: [panel("heatmap")] },
      { selectors: [panel("book-focus")], note: "tour.depth.focus" },
      { selectors: ['[data-testid="lane-book"]'], note: "tour.depth.lane" },
    ],
  },
  {
    id: "transport",
    title: "tour.transport.title",
    text: "tour.transport.text",
    targets: [{ selectors: [".ml-transport", '[data-testid="clock-box"]'] }],
  },
  {
    id: "studies",
    title: "tour.studies.title",
    text: "tour.studies.text",
    targets: [{ selectors: [panel("studies-strip")] }, { selectors: [`${panel("timeline")} .ml-timeline__labels`], note: "tour.studies.lanes" }],
  },
  {
    id: "alerts",
    title: "tour.alerts.title",
    text: "tour.alerts.text",
    targets: [
      { selectors: [panel("alerts")] },
      { selectors: ['[data-testid="tab-alerts"]'], note: "tour.alerts.tab" },
      { selectors: ['[data-testid="drawer-tab-alerts"]'], note: "tour.alerts.drawer" },
      { selectors: ['[data-testid="alert-bell"]'], note: "tour.alerts.bell" },
    ],
  },
  {
    id: "layout",
    title: "tour.layout.title",
    text: "tour.layout.text",
    targets: [{ selectors: ['[data-testid="layout"]'] }],
  },
];

/** The key under which the browser remembers that the tour was seen. */
export const TOUR_SEEN_KEY = "marketlab.tour.seen";

/** The part of `Storage` the tour uses (any of its calls may throw: private windows, blocked site data). */
export interface SeenStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): SeenStore | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readSeen(storage: SeenStore | null = browserStorage()): boolean {
  try {
    return storage?.getItem(TOUR_SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function markSeen(storage: SeenStore | null = browserStorage()): void {
  try {
    storage?.setItem(TOUR_SEEN_KEY, "1");
  } catch {
    // Not remembered: the tour opens again next time, which is harmless.
  }
}

/** Whether the tour opens by itself: `?tour=1` always, `?tour=0` never, an automated browser never, else once. */
export function shouldAutoStart(options: { seen: boolean; webdriver: boolean; param: string | null }): boolean {
  if (options.param === "1") return true;
  if (options.param === "0") return false;
  if (options.webdriver) return false;
  return !options.seen;
}

/** What a step points at on this screen: the elements of its first target on screen, or none. */
export function pickTarget<E>(step: TourStep, find: (selector: string) => E | null): { elements: E[]; note: MessageKey | null } {
  for (const target of step.targets) {
    const elements = target.selectors.map(find).filter((element): element is E => element !== null);
    if (elements.length > 0) return { elements, note: target.note ?? null };
  }
  return { elements: [], note: null };
}

interface TourState {
  open: boolean;
  step: number;
  start(): void;
  next(): void;
  back(): void;
  go(step: number): void;
  /** Closes the tour (finished or skipped): it is remembered as seen. */
  close(): void;
}

export const useTour = create<TourState>((set, get) => ({
  open: false,
  step: 0,
  start() {
    set({ open: true, step: 0 });
  },
  next() {
    const { step } = get();
    if (step >= TOUR_STEPS.length - 1) get().close();
    else set({ step: step + 1 });
  },
  back() {
    set({ step: Math.max(0, get().step - 1) });
  },
  go(step) {
    set({ step: Math.min(TOUR_STEPS.length - 1, Math.max(0, step)) });
  },
  close() {
    markSeen();
    set({ open: false, step: 0 });
  },
}));
