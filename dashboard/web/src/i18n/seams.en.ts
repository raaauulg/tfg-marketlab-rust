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
  "model.chip.v11.changed": "v1.1 experimental with changes",
  "model.short.c99h1": "v1.0",
  "model.short.v11": "v1.1",
  "model.tag.experimental": "{model} experimental",
  "model.badge": "Experimental",
  "model.badge.title":
    "Experimental model ({model}): not validated against the real market. It is checked against its own reference run, not against v1.0.",
  "verify.model.match": "Identical to its reference",
  "verify.model.differs": "Differs from its reference",
  "verify.model.of": " · {model}",
  "verify.model.none": "No reference",
  "verify.model.title":
    "Check against the model's own reference run ({reference}), not against v1.0 · {model} · log hash {log} · economic hash {econ} · {events} events",
  "preset.sintetico": "Synthetic perpetual",
  "preset.v11-sintetico": "Synthetic perpetual · v1.1",
  "window.synthetic": "Synthetic perpetual",
  "window.synthetic.short": "synthetic",
};
