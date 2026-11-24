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
  "model.chip.v11.changed": "v1.1 experimental con cambios",
  "model.short.c99h1": "v1.0",
  "model.short.v11": "v1.1",
  "model.tag.experimental": "{model} experimental",
  "model.badge": "Experimental",
  "model.badge.title":
    "Modelo experimental ({model}): no está validado contra el mercado real. Su comprobación es contra su propia ejecución de referencia, no contra la v1.0.",
  "verify.model.match": "Idéntico a su referencia",
  "verify.model.differs": "Distinto de su referencia",
  "verify.model.of": " · {model}",
  "verify.model.none": "Sin referencia",
  "verify.model.title":
    "Comprobación contra la ejecución de referencia del modelo ({reference}), no contra la v1.0 · {model} · hash del registro {log} · hash económico {econ} · {events} eventos",
  "preset.sintetico": "Perpetuo sintético",
  "preset.v11-sintetico": "Perpetuo sintético · v1.1",
  "window.synthetic": "Perpetuo sintético",
  "window.synthetic.short": "sintético",
} as const;
