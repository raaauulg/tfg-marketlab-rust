// Interface strings of the fixed instant of Mercado: the chip of the bar, the headers of the panels that show it,
// «Ir a» in the rewinder and the keys (Spanish). Same rules as `es.ts`.

export const instantEs = {
  "instant.chip": "Instante {clock}",
  "instant.chipTitle": "Instante fijado: los paneles de Mercado enseñan el estado exacto en {clock}. ← / → lo mueven 100 ms (con Mayúsculas, 1 s); Esc lo suelta.",
  "instant.release": "Soltar el instante (Esc)",
  "instant.at": "en {clock}",
  "instant.badgeTitle": "Este panel enseña el estado exacto en el instante fijado, {clock}, y no el presente. Esc lo suelta.",
  "instant.outsideShort": "fuera de memoria",
  "instant.outside": "El instante {clock} ya no está en memoria: se puede fijar uno entre {from} y {to}. Esc lo suelta.",
  "instant.outsideEmpty": "El instante {clock} no está en memoria. Esc lo suelta.",
  "instant.goto": "Ir a",
  "instant.gotoTitle": "Fija el instante a una hora de sesión (hh:mm:ss o hh:mm:ss{sep}d) y lleva allí la ventana. En memoria: de {from} a {to}.",
  "instant.gotoEmpty": "Aún no hay nada en memoria.",
  "instant.gotoInvalid": "«{text}» no es una hora: escríbela como hh:mm:ss o hh:mm:ss{sep}d.",
  "instant.gotoOutside": "{clock} está fuera de la memoria: hay de {from} a {to}.",
  "instant.ladder.ownerLive": "Quién pone la liquidez solo se sabe del presente: en un instante fijado las barras van por lado.",
  "instant.lanes.at": "en {clock}",
  "instant.strip.at": "en {clock}",
  "instant.strip.status": "valor en {clock}",
} as const;
