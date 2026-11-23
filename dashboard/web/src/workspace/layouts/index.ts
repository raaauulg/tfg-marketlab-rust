// Saved layouts. Where the panels sit is data: a layout is the serialised state of the dockable workspace,
// exactly what "save layout" will write for the user's own arrangements. The defaults shipped with the
// application are JSON files in this directory.

import type { SerializedDockview } from "dockview-react";
import market from "./market.json";

export interface SavedLayout {
  /** Identifier of the layout; the default layout of a screen is named after the screen. */
  id: string;
  /** Version of the layout format, to migrate saved layouts when it changes. */
  version: number;
  /** State of the dockable workspace. Panel titles are not stored: they come from the dictionary. */
  dockview: SerializedDockview;
}

export const DEFAULT_LAYOUTS = {
  market: market as unknown as SavedLayout,
} as const satisfies Record<string, SavedLayout>;

/** Identifiers of the panels a layout places. */
export function panelsOf(layout: SavedLayout): string[] {
  return Object.keys(layout.dockview.panels);
}
