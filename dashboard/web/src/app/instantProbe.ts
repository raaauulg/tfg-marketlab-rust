// What the end-to-end tests of the fixed instant read from the page (`?e2e=1` only): the instant, the window of
// the lanes and, at the instant, the book and the latest trades as the store holds them, so that what the panels
// paint can be compared with them. Nothing here is used by the terminal itself.

import { instantSpan, instantView, tradesEndAt, useInstant } from "../panels/shared/instant";
import { useTimelineView } from "../panels/timeline/view";
import { useApp } from "./appState";

interface InstantProbe {
  state(): { tNs: number | null; timeNs: number; quantumNs: number; span: { fromNs: number; toNs: number } | null; headNs: number | null; windowS: number; status: string };
  /**
   * The store at the fixed instant (or at `at`, ns of session time): levels best first, as offsets in ticks and
   * lots; trades newest first.
   */
  expected(count?: number, at?: number): {
    kind: string;
    q: number;
    feed: { tick: number; lot: number; base: number };
    bids: [number, number][];
    asks: [number, number][];
    trades: { ts: number; price: number; qty: number }[];
  } | null;
}

function underTest(): boolean {
  try {
    return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("e2e") === "1";
  } catch {
    return false;
  }
}

export function installInstantProbe(): void {
  if (!underTest()) return;
  const probe: InstantProbe = {
    state() {
      const { store, status } = useApp.getState();
      const view = useTimelineView.getState();
      return {
        tNs: useInstant.getState().tNs,
        timeNs: store?.timeNs ?? 0,
        quantumNs: store?.quantumNs ?? 0,
        span: store ? instantSpan(store) : null,
        headNs: view.headNs,
        windowS: view.windowS,
        status,
      };
    },
    expected(count = 40, at) {
      const store = useApp.getState().store;
      const tNs = at ?? useInstant.getState().tNs;
      if (!store || tNs === null) return null;
      const view = instantView(store, tNs);
      const feed = { tick: store.feed.tick_size, lot: store.feed.lot_size, base: store.feed.price_base };
      if (view.kind !== "at") return { kind: view.kind, q: -1, feed, bids: [], asks: [], trades: [] };
      const side = (s: typeof view.book.bids, bestFirst: "desc" | "asc"): [number, number][] => {
        const levels: [number, number][] = [];
        for (let i = 0; i < s.length; i++) levels.push([s.prices[i], s.qtys[i]]);
        return bestFirst === "desc" ? levels.reverse() : levels;
      };
      const trades: { ts: number; price: number; qty: number }[] = [];
      const end = tradesEndAt(store, tNs);
      const ring = store.trades;
      for (let seq = end - 1; seq >= Math.max(ring.first, end - count); seq--) {
        const at = seq & ring.mask;
        trades.push({ ts: ring.ts[at], price: ring.p[at], qty: ring.q[at] });
      }
      return { kind: view.kind, q: view.q, feed, bids: side(view.book.bids, "desc"), asks: side(view.book.asks, "asc"), trades };
    },
  };
  (window as unknown as { __mlInstant?: InstantProbe }).__mlInstant = probe;
}
