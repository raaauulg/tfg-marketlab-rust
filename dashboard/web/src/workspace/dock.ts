// Where a panel sits in the dock, for the frame of the panel: in the grid on its own (the frame draws the
// whole header), among tabs or in a floating window (the dock header carries the title), or embedded in a
// composite panel (the drawer of «Línea de tiempo»). Also the requests that move panels around: take a panel
// out to a floating window, put it back in its place, open a panel the layout does not show.

import type { DockviewApi, DockviewPanelApi } from "dockview-react";
import { createContext, useContext, useEffect, useState } from "react";
import { create } from "zustand";

export interface DockHandle {
  api: DockviewPanelApi;
  containerApi: DockviewApi;
}

/** Set by the workspace around every panel it mounts. */
export const DockContext = createContext<DockHandle | null>(null);

/** Set by a composite panel around the panels it embeds: their frame drops the title and the pop-out button. */
export const EmbeddedContext = createContext(false);

export type Placement = "alone" | "tabs" | "floating" | "embedded" | "free";

function placementOf(handle: DockHandle | null, embedded: boolean): Placement {
  if (embedded) return "embedded";
  if (!handle) return "free";
  try {
    if (handle.api.location.type !== "grid") return "floating";
    return handle.api.group.panels.length > 1 ? "tabs" : "alone";
  } catch {
    // The panel is being moved between groups.
    return "alone";
  }
}

/** The placement of the panel this hook runs in, kept up to date as the dock changes. */
export function usePlacement(): Placement {
  const handle = useContext(DockContext);
  const embedded = useContext(EmbeddedContext);
  const [placement, setPlacement] = useState<Placement>(() => placementOf(handle, embedded));
  useEffect(() => {
    if (!handle) return;
    const update = (): void => setPlacement(placementOf(handle, embedded));
    update();
    const subscriptions = [
      handle.containerApi.onDidLayoutChange(update),
      handle.api.onDidGroupChange(update),
      handle.api.onDidLocationChange(update),
    ];
    return () => subscriptions.forEach((subscription) => subscription.dispose());
  }, [handle, embedded]);
  return placement;
}

interface DockRequests {
  /** The latest request to put a floating panel back in its place in the layout. */
  dockRequest: { panelId: string; nonce: number } | null;
  /** The latest request to show a panel the layout may not place (it opens floating). */
  openRequest: { panelId: string; nonce: number } | null;
  /** Identifiers of the panels that float, kept across a change of layout. */
  floating: readonly string[];
  requestDock(panelId: string): void;
  requestOpen(panelId: string): void;
  setFloating(ids: readonly string[]): void;
}

export const useDock = create<DockRequests>((set, get) => ({
  dockRequest: null,
  openRequest: null,
  floating: [],
  requestDock(panelId) {
    set({ dockRequest: { panelId, nonce: (get().dockRequest?.nonce ?? 0) + 1 } });
  },
  requestOpen(panelId) {
    set({ openRequest: { panelId, nonce: (get().openRequest?.nonce ?? 0) + 1 } });
  },
  setFloating(ids) {
    const current = get().floating;
    if (ids.length === current.length && ids.every((id, i) => id === current[i])) return;
    set({ floating: ids });
  },
}));

/** Size of a new floating window (the design's floating panel), clamped to the workspace. */
export const FLOAT_SIZE = { width: 348, height: 236 } as const;

/** Takes the panel of `handle` out of the grid into a floating window, near where it was. */
export function floatPanel(handle: DockHandle): void {
  const { api, containerApi } = handle;
  const panel = containerApi.getPanel(api.id);
  if (!panel) return;
  const width = Math.min(Math.max(FLOAT_SIZE.width, Math.round(api.width * 0.6)), Math.max(200, containerApi.width - 40));
  const height = Math.min(Math.max(FLOAT_SIZE.height, Math.round(api.height * 0.6)), Math.max(140, containerApi.height - 40));
  const group = panel.group.element.getBoundingClientRect();
  const host = (panel.group.element.closest(".dv-dockview") ?? panel.group.element).getBoundingClientRect();
  const left = Math.max(8, Math.min(containerApi.width - width - 8, group.left - host.left + 24));
  const top = Math.max(8, Math.min(containerApi.height - height - 8, group.top - host.top + 24));
  containerApi.addFloatingGroup(panel, { position: { left, top }, width, height });
}
