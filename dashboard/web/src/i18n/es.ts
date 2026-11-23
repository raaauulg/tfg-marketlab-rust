// Spanish dictionary: the reference one. Its keys define `MessageKey`; every other language must have the
// same keys and the same `{placeholders}` (a test enforces it).
//
// Only short interface strings live here. Long texts (panel help, glossary, results) are content and live in
// `src/content/`. Bid, ask, mid and spread are technical terms that the glossary explains: they are not
// translated.

import { studiesEs } from "./studies.es";

const base = {
  "app.title": "MarketLab",
  "app.screen.market": "Mercado",
  "app.language": "Idioma",
  "app.loading": "Esperando a la fuente de datos…",
  "app.webglUnavailable": "Este navegador no ofrece WebGL2: el mapa de calor no se puede pintar.",

  "source.synthetic": "Fuente sintética",
  "source.live": "En directo",
  "source.recording": "Grabación",
  "source.seed": "semilla {seed}",
  "source.status.idle": "sin iniciar",
  "source.status.playing": "en marcha",
  "source.status.paused": "en pausa",
  "source.status.finished": "terminada",

  "transport.play": "Reproducir",
  "transport.pause": "Pausa",
  "transport.speed": "Velocidad",
  "transport.speedValue": "{x}×",
  "transport.clock": "Tiempo simulado",
  "transport.quantum": "cuanto de {ms} ms",

  "perf.frame": "pintado {ms} ms",
  "perf.feed": "{rate} tramas/s",
  "perf.help": "Tiempo de JavaScript del último fotograma y tramas recibidas por segundo.",

  "panel.help": "Ayuda del panel",

  "panel.ladder.title": "Libro",
  "panel.ladder.group": "Agrupar",
  "panel.ladder.center": "Centrar en el toque",
  "panel.ladder.col.cumBid": "Acum. ({unit})",
  "panel.ladder.col.bid": "Bid ({unit})",
  "panel.ladder.col.price": "Precio ({unit})",
  "panel.ladder.col.ask": "Ask ({unit})",
  "panel.ladder.col.cumAsk": "Acum. ({unit})",
  "panel.ladder.levels": "{bids} niveles de bid · {asks} niveles de ask",

  "panel.depthCurve.title": "Curva de profundidad",
  "panel.depthCurve.range": "Rango",
  "panel.depthCurve.rangeBp": "±{bp} pb",
  "panel.depthCurve.rangeAll": "Todo",
  "panel.depthCurve.bid": "Bid acumulado",
  "panel.depthCurve.ask": "Ask acumulado",
  "panel.depthCurve.readout": "{qty} {unit} hasta {price}",

  "panel.heatmap.title": "Profundidad en el tiempo",
  "panel.heatmap.window": "Ventana",
  "panel.heatmap.follow": "Seguir el precio",
  "panel.heatmap.zoomIn": "Acercar",
  "panel.heatmap.zoomOut": "Alejar",
  "panel.heatmap.legend.bid": "Bid en reposo",
  "panel.heatmap.legend.ask": "Ask en reposo",
  "panel.heatmap.legend.buys": "Compras agresoras",
  "panel.heatmap.legend.sells": "Ventas agresoras",
  "panel.heatmap.legend.bestBid": "Mejor bid",
  "panel.heatmap.legend.bestAsk": "Mejor ask",
  "panel.heatmap.legend.mid": "Mid",
  "panel.heatmap.scale": "{lo} – {hi} {unit}",
  "panel.heatmap.readout": "{time} · {price} · ≈ {qty} {unit}",
  "panel.heatmap.readoutEmpty": "{time} · {price}",

  "panel.tape.title": "Cinta",
  "panel.tape.filter": "Tamaño ≥",
  "panel.tape.filterAll": "Todas",
  "panel.tape.filterValue": "{qty} {unit}",
  "panel.tape.col.time": "Hora",
  "panel.tape.col.price": "Precio ({unit})",
  "panel.tape.col.qty": "Cantidad ({unit})",
  "panel.tape.count": "{n} operaciones",
  "panel.tape.live": "Ir a lo último",

  "panel.price.title": "Precio",
  "panel.price.interval": "Intervalo",
  "panel.price.interval.1": "1 s",
  "panel.price.interval.5": "5 s",
  "panel.price.interval.60": "1 min",
  "panel.price.series.time": "Tiempo",
  "panel.price.series.open": "Apertura",
  "panel.price.series.high": "Máximo",
  "panel.price.series.low": "Mínimo",
  "panel.price.series.close": "Cierre",
  "panel.price.series.mid": "Mid",
  "panel.price.series.ref": "Perpetuo",

  "panel.spread.title": "Spread",
  "panel.spread.window": "Ventana",
  "panel.spread.series.time": "Tiempo",
  "panel.spread.series.spread": "Spread (ticks)",
  "panel.spread.series.mean": "Media de 1 s (ticks)",

  "time.seconds": "{n} s",
  "time.minutes": "{n} min",
  "unit.quote": "USDT",
  "unit.base": "BTC",
  "unit.bp": "pb",
} as const;

// Each area of the interface that is built on its own keeps its strings in a fragment next to this file.
export const es = { ...base, ...studiesEs } as const;

export type MessageKey = keyof typeof es;
