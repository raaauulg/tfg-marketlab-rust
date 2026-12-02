import { beforeEach, describe, expect, it } from "vitest";
import { MARKET_LAYOUTS, MARKET_LAYOUT_IDS, type LayoutNode } from "../../workspace/layouts";
import { placeCards } from "./Tour";
import { markSeen, pickTarget, readSeen, shouldAutoStart, TOUR_SEEN_KEY, TOUR_STEPS, useTour, type SeenStore } from "./tourState";

/** A storage in memory, or one whose every call throws (a private window, blocked site data). */
function memory(): SeenStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}
const broken: SeenStore = {
  getItem() {
    throw new Error("blocked");
  },
  setItem() {
    throw new Error("blocked");
  },
};

/**
 * What a layout puts on screen, as the selectors of the tour see it: every panel of a group alone, the first panel of
 * a group of tabs and the tab of every other one, the lanes of the timeline, the tabs of the drawer, and the bars
 * above (transport, clock, layout, bell).
 */
function onScreen(layoutId: (typeof MARKET_LAYOUT_IDS)[number]): Set<string> {
  const present = new Set<string>([".ml-transport", '[data-testid="clock-box"]', '[data-testid="layout"]', '[data-testid="alert-bell"]']);
  const walk = (node: LayoutNode): void => {
    if ("panels" in node && Array.isArray(node.panels)) {
      node.panels.forEach((id, i) => {
        if (i === 0) present.add(`[data-testid="panel-${id}"]`);
        if (node.panels.length > 1) present.add(`[data-testid="tab-${id}"]`);
        if (id === "timeline") {
          present.add('[data-testid="lane-book"]');
          present.add('[data-testid="panel-timeline"] .ml-timeline__labels');
        }
        if (id === "market-drawer") present.add('[data-testid="drawer-tab-alerts"]');
      });
    }
    if ("row" in node && Array.isArray(node.row)) node.row.forEach(walk);
    if ("column" in node && Array.isArray(node.column)) node.column.forEach(walk);
  };
  walk(MARKET_LAYOUTS.get(layoutId)!.spec.root);
  return present;
}

describe("guided tour", () => {
  beforeEach(() => useTour.setState({ open: false, step: 0 }));

  it("has the six steps of the design, in order", () => {
    expect(TOUR_STEPS.map((step) => step.id)).toEqual(["book", "depth", "transport", "studies", "alerts", "layout"]);
  });

  it("opens by itself once, never for an automated browser unless asked, and never with ?tour=0", () => {
    expect(shouldAutoStart({ seen: false, webdriver: false, param: null })).toBe(true);
    expect(shouldAutoStart({ seen: true, webdriver: false, param: null })).toBe(false);
    expect(shouldAutoStart({ seen: false, webdriver: true, param: null })).toBe(false);
    expect(shouldAutoStart({ seen: true, webdriver: true, param: "1" })).toBe(true);
    expect(shouldAutoStart({ seen: false, webdriver: false, param: "0" })).toBe(false);
  });

  it("remembers that it was seen, and survives a storage that throws", () => {
    const store = memory();
    expect(readSeen(store)).toBe(false);
    markSeen(store);
    expect(store.data.get(TOUR_SEEN_KEY)).toBe("1");
    expect(readSeen(store)).toBe(true);
    expect(readSeen(broken)).toBe(false);
    expect(() => markSeen(broken)).not.toThrow();
    expect(readSeen(null)).toBe(false);
  });

  it("finds every step in each of the three layouts, and says so where it points at an equivalent", () => {
    const notes: Record<string, Record<string, string | null>> = {};
    for (const layoutId of MARKET_LAYOUT_IDS) {
      const present = onScreen(layoutId);
      notes[layoutId] = {};
      for (const step of TOUR_STEPS) {
        const picked = pickTarget(step, (selector) => (present.has(selector) ? selector : null));
        expect(picked.elements.length, `${layoutId} · ${step.id}`).toBeGreaterThan(0);
        notes[layoutId][step.id] = picked.note;
      }
    }
    expect(notes["terminal-denso"]).toEqual({ book: null, depth: null, transport: null, studies: null, alerts: null, layout: null });
    expect(notes["libro-protagonista"]).toEqual({ book: "tour.book.focus", depth: "tour.depth.focus", transport: null, studies: null, alerts: "tour.alerts.tab", layout: null });
    expect(notes["linea-de-tiempo"]).toEqual({ book: null, depth: "tour.depth.lane", transport: null, studies: "tour.studies.lanes", alerts: "tour.alerts.drawer", layout: null });
  });

  it("highlights the transport and the clock together", () => {
    const transport = TOUR_STEPS.find((step) => step.id === "transport")!;
    const picked = pickTarget(transport, (selector) => selector);
    expect(picked.elements).toEqual([".ml-transport", '[data-testid="clock-box"]']);
  });

  it("moves forwards and backwards, and the last «Siguiente» closes it", () => {
    const tour = useTour.getState();
    tour.start();
    expect(useTour.getState()).toMatchObject({ open: true, step: 0 });
    tour.back();
    expect(useTour.getState().step).toBe(0);
    for (let i = 1; i < TOUR_STEPS.length; i++) {
      useTour.getState().next();
      expect(useTour.getState().step).toBe(i);
    }
    useTour.getState().back();
    expect(useTour.getState().step).toBe(TOUR_STEPS.length - 2);
    useTour.getState().go(99);
    expect(useTour.getState().step).toBe(TOUR_STEPS.length - 1);
    useTour.getState().next();
    expect(useTour.getState()).toMatchObject({ open: false, step: 0 });
  });

  it("puts the cards beside the panel, else below or above it, always inside the window", () => {
    const view = { width: 1440, height: 900 };
    const size = { width: 380, height: 600 };
    // The book on the left: the cards to its right, level with it.
    expect(placeCards({ left: 0, top: 125, width: 302, height: 340 }, size, view)).toEqual({ left: 316, top: 125 });
    // The tape on the right: the cards to its left.
    expect(placeCards({ left: 1160, top: 125, width: 280, height: 500 }, size, view)).toEqual({ left: 766, top: 125 });
    // A panel as wide as the window and low: the cards above it.
    const wide = placeCards({ left: 0, top: 700, width: 1440, height: 190 }, { width: 380, height: 400 }, view);
    expect(wide.top + 400).toBeLessThanOrEqual(700);
    // The depth map across the middle of the window: no side has room, the cards go where they cover the least.
    const middle = { left: 297, top: 119, width: 864, height: 364 };
    const tall = { width: 380, height: 484 };
    const placed = placeCards(middle, tall, view);
    const overlap =
      Math.max(0, Math.min(placed.left + tall.width, middle.left + middle.width) - Math.max(placed.left, middle.left)) *
      Math.max(0, Math.min(placed.top + tall.height, middle.top + middle.height) - Math.max(placed.top, middle.top));
    expect(placed.top + tall.height).toBeLessThanOrEqual(view.height - 12);
    expect(overlap).toBeLessThan(0.1 * middle.width * middle.height);
    // Never outside the window, and centred when there is nothing to point at.
    const low = placeCards({ left: 0, top: 850, width: 300, height: 40 }, size, view);
    expect(low.top + size.height).toBeLessThanOrEqual(view.height - 12);
    expect(placeCards(null, size, view)).toEqual({ left: 530, top: 150 });
  });
});
