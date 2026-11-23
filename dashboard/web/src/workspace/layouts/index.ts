// Saved layouts. Where the panels sit is data: a layout is the serialised state of the dockable workspace,
// exactly what "save layout" will write for the user's own arrangements. The layouts shipped with the
// application are JSON files in this directory; the market screen has three, one per design variant.

import type { SerializedDockview } from "dockview-react";
import type { MessageKey } from "../../i18n";
import libroProtagonista from "./market-libro-protagonista.json";
import lineaDeTiempo from "./market-linea-de-tiempo.json";
import terminalDenso from "./market-terminal-denso.json";

export interface SavedLayout {
  /** Identifier of the layout. */
  id: string;
  /** Version of the layout format, to migrate saved layouts when it changes. */
  version: number;
  /** State of the dockable workspace. Panel titles are not stored: they come from the dictionary. */
  dockview: SerializedDockview;
}

export interface LayoutEntry {
  layout: SavedLayout;
  /** Dictionary key of its name in the layout picker. */
  label: MessageKey;
}

export const MARKET_LAYOUT_IDS = ["terminal-denso", "libro-protagonista", "linea-de-tiempo"] as const;
export type MarketLayoutId = (typeof MARKET_LAYOUT_IDS)[number];
export const DEFAULT_MARKET_LAYOUT: MarketLayoutId = "linea-de-tiempo";

/** The layouts of the market screen, in the order the picker lists them. */
export const MARKET_LAYOUTS: ReadonlyMap<MarketLayoutId, LayoutEntry> = new Map<MarketLayoutId, LayoutEntry>([
  ["terminal-denso", { layout: terminalDenso as unknown as SavedLayout, label: "layout.terminalDenso" }],
  ["libro-protagonista", { layout: libroProtagonista as unknown as SavedLayout, label: "layout.libroProtagonista" }],
  ["linea-de-tiempo", { layout: lineaDeTiempo as unknown as SavedLayout, label: "layout.lineaDeTiempo" }],
]);

export function isMarketLayoutId(value: unknown): value is MarketLayoutId {
  return typeof value === "string" && (MARKET_LAYOUT_IDS as readonly string[]).includes(value);
}

/** Identifiers of the panels a layout places. */
export function panelsOf(layout: SavedLayout): string[] {
  return Object.keys(layout.dockview.panels);
}
