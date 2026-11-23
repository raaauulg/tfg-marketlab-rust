// Requests that cross the interface: the screen on view, which panel is active, "open the help of that panel"
// (the `?` key), "open the glossary" (the `g` key), "bring that panel into view" (the alert bell). The glossary
// sheet listens for `GLOSSARY_EVENT` on the window or reads `glossaryRequests`.

import { create } from "zustand";
import type { MessageKey } from "../i18n";

export const GLOSSARY_EVENT = "marketlab:glossary";

/** The seven screens of the application, in the order of the navigation. */
export const SCREENS = ["mercado", "laboratorio", "real-simulado", "validacion", "cruce", "filtrado", "sesiones"] as const;
export type ScreenId = (typeof SCREENS)[number];

/** Name of each screen and, for those not built yet, the milestone that brings them. */
export const SCREEN_INFO: Record<ScreenId, { label: MessageKey; milestone?: { id: string; name: MessageKey } }> = {
  mercado: { label: "screen.mercado" },
  laboratorio: { label: "screen.laboratorio" },
  "real-simulado": { label: "screen.realSimulado", milestone: { id: "H4", name: "milestone.h4" } },
  validacion: { label: "screen.validacion", milestone: { id: "H5", name: "milestone.h5" } },
  cruce: { label: "screen.cruce", milestone: { id: "H5", name: "milestone.h5" } },
  filtrado: { label: "screen.filtrado", milestone: { id: "H5", name: "milestone.h5" } },
  sesiones: { label: "screen.sesiones", milestone: { id: "H6", name: "milestone.h6" } },
};

function isScreen(value: string): value is ScreenId {
  return (SCREENS as readonly string[]).includes(value);
}

/** The screen named by the address (`#laboratorio`); the market screen otherwise. */
export function screenFromHash(hash = typeof window === "undefined" ? "" : window.location.hash): ScreenId {
  const name = hash.replace(/^#/, "");
  return isScreen(name) ? name : "mercado";
}

interface UiState {
  screen: ScreenId;
  /** Panel that has the focus of the workspace; null before any. */
  activePanel: string | null;
  /** The latest request to toggle the help of a panel; the nonce tells two requests apart. */
  helpRequest: { panelId: string; nonce: number } | null;
  /** Number of times the glossary was asked for. */
  glossaryRequests: number;
  /** The glossary sheet is open. */
  glossaryOpen: boolean;
  /** A term the glossary should show when it opens (a link of a help); it clears it once shown. */
  glossaryTerm: string | null;
  /** The latest request to bring a panel into view (the alert bell asks for the alerts). */
  showRequest: { panelId: string; nonce: number } | null;
  setScreen(screen: ScreenId): void;
  setActivePanel(id: string | null): void;
  requestHelp(panelId?: string): void;
  requestGlossary(): void;
  /** Opens the glossary on one term. */
  openGlossaryAt(termId: string): void;
  setGlossaryOpen(open: boolean): void;
  clearGlossaryTerm(): void;
  showPanel(panelId: string): void;
}

export const useUi = create<UiState>((set, get) => ({
  screen: screenFromHash(),
  activePanel: null,
  helpRequest: null,
  glossaryRequests: 0,
  glossaryOpen: false,
  glossaryTerm: null,
  showRequest: null,
  setScreen(screen) {
    if (typeof window !== "undefined") {
      const hash = screen === "mercado" ? "" : `#${screen}`;
      if (window.location.hash !== hash) {
        const url = new URL(window.location.href);
        url.hash = hash;
        window.history.pushState(window.history.state, "", url);
      }
    }
    set({ screen });
  },
  setActivePanel(id) {
    set({ activePanel: id });
  },
  requestHelp(panelId) {
    const target = panelId ?? get().activePanel;
    if (!target) return;
    set({ helpRequest: { panelId: target, nonce: (get().helpRequest?.nonce ?? 0) + 1 } });
  },
  requestGlossary() {
    set({ glossaryRequests: get().glossaryRequests + 1, glossaryOpen: !get().glossaryOpen });
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(GLOSSARY_EVENT));
  },
  openGlossaryAt(termId) {
    set({ glossaryRequests: get().glossaryRequests + 1, glossaryOpen: true, glossaryTerm: termId });
  },
  setGlossaryOpen(open) {
    set({ glossaryOpen: open });
  },
  clearGlossaryTerm() {
    set({ glossaryTerm: null });
  },
  showPanel(panelId) {
    set({ showRequest: { panelId, nonce: (get().showRequest?.nonce ?? 0) + 1 } });
  },
}));

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => useUi.setState({ screen: screenFromHash() }));
}
