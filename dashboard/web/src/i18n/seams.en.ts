// Interface strings of the extension seams (protocol draft 7): the phase of the market, the closed spans of a
// calendar and the model of a session (English). Same rules as `en.ts`.

import type { seamsEs } from "./seams.es";

export const seamsEn: Record<keyof typeof seamsEs, string> = {
  "phase.continuous": "Continuous",
  "phase.auction": "Auction",
  "phase.closed": "Closed",
  "phase.halted": "Halted",
  "phase.unknown": "Phase: {phase}",
  "phase.indicative": "Indicative price {price}; indicative volume {qty}.",
  "phase.title": "Market phase of {symbol}: {phase}.",
  "phase.titleUntil": "Market phase of {symbol}: {phase}, until {clock}.",
  "mark.closed": "Market closed",
  "model.label": "Model",
  "model.c99h1": "MarketLab 1.0",
  "model.v11": "MarketLab 1.1 · experimental",
  "model.experimental": "{label} · experimental",
  "model.changed": "{label} with changes",
  "model.chip.v11": "v1.1 experimental",
  "model.chip.v11.changed": "v1.1 with changes",
};
