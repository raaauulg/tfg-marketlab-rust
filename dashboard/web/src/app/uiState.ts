// Requests that cross the interface: which panel is active, "open the help of that panel" (the `?` key) and
// "open the glossary" (the `g` key), "bring that panel into view" (the alert bell). The glossary is drawn elsewhere; it listens for `GLOSSARY_EVENT` on the
// window or reads `glossaryRequests`.

import { create } from "zustand";

export const GLOSSARY_EVENT = "marketlab:glossary";

interface UiState {
  /** Panel that has the focus of the workspace; null before any. */
  activePanel: string | null;
  /** The latest request to toggle the help of a panel; the nonce tells two requests apart. */
  helpRequest: { panelId: string; nonce: number } | null;
  /** Number of times the glossary was asked for. */
  glossaryRequests: number;
  /** The latest request to bring a panel into view (the alert bell asks for the alerts). */
  showRequest: { panelId: string; nonce: number } | null;
  setActivePanel(id: string | null): void;
  requestHelp(panelId?: string): void;
  requestGlossary(): void;
  showPanel(panelId: string): void;
}

export const useUi = create<UiState>((set, get) => ({
  activePanel: null,
  helpRequest: null,
  glossaryRequests: 0,
  showRequest: null,
  setActivePanel(id) {
    set({ activePanel: id });
  },
  requestHelp(panelId) {
    const target = panelId ?? get().activePanel;
    if (!target) return;
    set({ helpRequest: { panelId: target, nonce: (get().helpRequest?.nonce ?? 0) + 1 } });
  },
  requestGlossary() {
    set({ glossaryRequests: get().glossaryRequests + 1 });
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(GLOSSARY_EVENT));
  },
  showPanel(panelId) {
    set({ showRequest: { panelId, nonce: (get().showRequest?.nonce ?? 0) + 1 } });
  },
}));
