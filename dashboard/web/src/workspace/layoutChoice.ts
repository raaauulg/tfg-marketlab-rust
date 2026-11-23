// Which layout of the market screen is on: the `layout` query parameter, then the saved choice, then the
// default. Changing it swaps the panels in place; the session and its stores are untouched.

import { create } from "zustand";
import { DEFAULT_MARKET_LAYOUT, isMarketLayoutId, type MarketLayoutId } from "./layouts";

const STORAGE_KEY = "marketlab.layout.market";

export function initialMarketLayout(search = typeof window === "undefined" ? "" : window.location.search): MarketLayoutId {
  const fromUrl = new URLSearchParams(search).get("layout");
  if (isMarketLayoutId(fromUrl)) return fromUrl;
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isMarketLayoutId(saved)) return saved;
  } catch {
    // Storage can be unavailable (private mode, a sandbox); the default is fine then.
  }
  return DEFAULT_MARKET_LAYOUT;
}

interface LayoutChoiceState {
  market: MarketLayoutId;
  setMarket(id: MarketLayoutId): void;
}

export const useLayoutChoice = create<LayoutChoiceState>((set) => ({
  market: initialMarketLayout(),
  setMarket(id) {
    try {
      window.localStorage.setItem(STORAGE_KEY, id);
    } catch {
      // See `initialMarketLayout`.
    }
    try {
      // Keep the address in step, so that a copied link opens the same layout.
      const url = new URL(window.location.href);
      if (url.searchParams.has("layout")) {
        url.searchParams.set("layout", id);
        window.history.replaceState(window.history.state, "", url);
      }
    } catch {
      // Not in a page.
    }
    set({ market: id });
  },
}));
