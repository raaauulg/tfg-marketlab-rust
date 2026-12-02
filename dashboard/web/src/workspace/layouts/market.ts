// The three layouts of the market screen, one per design variant. Same panels and data, another arrangement.
// Panels that this build does not have yet (the agent panels of another milestone) are simply left out.

import type { LayoutEntry, LayoutSpec, MarketLayoutId } from "./index";

/**
 * A · «Terminal denso»: every panel in view in a fixed grid. Studies across the top; the book, depth over time
 * and the tape in the middle; flow, inventory, latencies and alerts below. Columns of 300 and 280 px around the
 * heat map, rows in the proportions 1.62 : 0.78 : 1 of the design.
 */
const terminalDenso: LayoutSpec = {
  id: "terminal-denso",
  version: 5,
  root: {
    column: [
      { panels: ["studies-strip"], px: 54, fixed: true },
      {
        weight: 2.4,
        row: [
          { px: 300, column: [{ panels: ["ladder"], weight: 1.62 }, { panels: ["depth-curve"], weight: 0.78 }] },
          {
            weight: 1,
            column: [
              { panels: ["heatmap"], weight: 1.62 },
              { weight: 0.78, row: [{ panels: ["price"], weight: 1.35 }, { panels: ["spread"], weight: 0.85 }, { panels: ["perp-spot"], weight: 1.2 }] },
            ],
          },
          { px: 280, panels: ["tape"] },
        ],
      },
      {
        // A little taller than a third of the plots above: the alerts show a whole firing and the own desk its
        // whole text, one above the other.
        weight: 1.1,
        row: [
          { panels: ["flow-by-agent"], weight: 1.3 },
          { panels: ["inventory-pnl"], weight: 1.15 },
          { panels: ["latency"], weight: 1.1 },
          { px: 330, column: [{ panels: ["alerts"], weight: 1 }, { panels: ["desk"], weight: 1.2 }] },
        ],
      },
    ],
  },
};

/**
 * B · «Libro protagonista»: the book in the middle in three zones (before, now, cumulative), the tape, the
 * studies and the price on the right, and the agents in tabs below. Cards with a gap of 12 px.
 */
const libroProtagonista: LayoutSpec = {
  id: "libro-protagonista",
  version: 4,
  cards: true,
  root: {
    row: [
      {
        weight: 1,
        column: [
          { panels: ["book-focus"], weight: 1 },
          { panels: ["flow-by-agent", "latency", "alerts", "desk", "inventory-pnl", "spread-perp"], px: 196 },
        ],
      },
      {
        px: 440,
        column: [
          { panels: ["tape"], weight: 1 },
          { panels: ["studies-strip"], px: 236 },
          { panels: ["price"], px: 148 },
        ],
      },
    ],
  },
};

/**
 * C · «Línea de tiempo»: stacked lanes on a common time axis with a shared cursor; the book and the tape of the
 * instant on the right; the drawer of the agents under the lanes and the rewinder of the session at the foot.
 */
const lineaDeTiempo: LayoutSpec = {
  id: "linea-de-tiempo",
  version: 2,
  root: {
    column: [
      {
        weight: 1,
        row: [
          { weight: 1, column: [{ panels: ["timeline"], weight: 1 }, { panels: ["market-drawer"], px: 30, fixed: true }] },
          { px: 300, column: [{ panels: ["ladder"], weight: 1.15 }, { panels: ["tape"], weight: 1 }] },
        ],
      },
      { panels: ["rewinder"], px: 86, fixed: true },
    ],
  },
};

/** The layouts of the market screen, in the order the picker lists them. */
export const MARKET_LAYOUTS: ReadonlyMap<MarketLayoutId, LayoutEntry> = new Map<MarketLayoutId, LayoutEntry>([
  ["terminal-denso", { spec: terminalDenso, label: "layout.terminalDenso" }],
  ["libro-protagonista", { spec: libroProtagonista, label: "layout.libroProtagonista" }],
  ["linea-de-tiempo", { spec: lineaDeTiempo, label: "layout.lineaDeTiempo" }],
]);
