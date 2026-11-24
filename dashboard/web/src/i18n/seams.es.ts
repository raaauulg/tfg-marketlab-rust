// Interface strings of the extension seams (protocol draft 7): the phase of the market, the closed spans of a
// calendar and the model of a session (Spanish). Same rules as `es.ts`.

export const seamsEs = {
  "phase.continuous": "Continuo",
  "phase.auction": "Subasta",
  "phase.closed": "Cerrado",
  "phase.halted": "Suspendido",
  "phase.unknown": "Fase: {phase}",
  "phase.indicative": "Precio indicativo {price}; volumen indicativo {qty}.",
  "phase.title": "Fase del mercado de {symbol}: {phase}.",
  "phase.titleUntil": "Fase del mercado de {symbol}: {phase}, hasta {clock}.",
  "mark.closed": "Mercado cerrado",
  "model.label": "Modelo",
  "model.c99h1": "MarketLab 1.0",
  "model.v11": "MarketLab 1.1 · experimental",
  "model.experimental": "{label} · experimental",
  "model.changed": "{label} con cambios",
  "model.chip.v11": "v1.1 experimental",
  "model.chip.v11.changed": "v1.1 con cambios",
} as const;
