# Segunda parte del TFG: cruce de rankings de estrategias (R1 / R2 / R3)

Documentación, figuras y datos agregados para redactar el capítulo del cruce de estrategias. El modelo de
referencia de R3 es MarketLab v1.0 (C99H1), sin cambios. El código del estudio está en
[`fase2/xover/`](../../fase2/xover/README.md) (documentado en inglés).

## Pregunta

¿Ordena las estrategias de alta frecuencia igual un backtest ingenuo (R1), un backtest con costes, cola e impacto
(R2) y una simulación de agentes con impacto endógeno (R3)? ¿Qué parte de la diferencia se debe a los costes,
a la fidelidad del mercado simulado y al impacto propio?

## Resumen de resultados

- **Datos:** BTCUSDT spot de Binance, 83 ventanas de 6 h (16 oct – 7 nov 2026), 17 estrategias en el ranking
  titular, cuatro tablas de comisión.
- **Prerregistro:** `PREREG.md`, congelado antes de la campaña (sha256 en `prereg/PREREG.sha256`).
- **Hipótesis:**
  - H1 (ρ(R2, R3) > 0,5): confirmada, ρ = 0,941.
  - H2 (R2 se parece más a R3 que R1): confirmada, Δρ = 0,103.
  - H3 (el impacto propio reordena el ranking): no confirmada, ρ(R3-sombra, R3) = 0,971.
  - H4 (la estrategia elegida por R1 rinde mal en R3): no confirmada.
- **Rentabilidad:** con comisiones reales (retail y VIP9) ninguna estrategia gana dinero en ningún entorno. Sin
  comisión ganan varias tomadoras de liquidez (microprecio, OFI, perp→spot).
- **Hallazgos principales:**
  1. La concordancia entre entornos se explica sobre todo por la rotación de cada estrategia.
  2. La mayor fuente de diferencia entre R2 y R3 es la fidelidad del mercado simulado, no el impacto propio.
  3. El ranking de algoritmos de ejecución no se transfiere entre entornos.

## Guía de lectura

| Fichero | Contenido | Uso en la memoria |
|---|---|---|
| `investigacion/01-market-making.md` | Estado del arte de creación de mercado (Avellaneda–Stoikov, GLFT, colas) | Marco teórico, estrategias M |
| `investigacion/02-directional-signals.md` | Señales de microestructura (OFI, microprecio, VPIN, lead-lag) | Marco teórico, estrategias T |
| `investigacion/03-impact-R2.md` | Modelos de impacto y su calibración (propagador, ley de raíz cuadrada) | Diseño de R2 |
| `investigacion/04-metrics.md` | Métricas de comparación de rankings y pruebas estadísticas | Metodología |
| `investigacion/05-verificacion.md` | Verificación de fuentes y correcciones a las notas anteriores | Rigor de las citas |
| `investigacion/06-dos-patas-y-bitstamp.md` | Estrategias de dos patas (spot + perp) y uso de Bitstamp como guía | Estrategias P, trabajo futuro |
| `investigacion/07-latencia-L3.md` | Latencias reales en Binance y datos de mayor resolución | Contexto HFT, anexo de latencia |
| `investigacion/08-adelanto-entre-mercados.md` | Adelanto perp → spot → Bitstamp (Hayashi–Yoshida, solo agregados) | Justificación de T4 y M4 |
| `investigacion/09-oportunidad-arbitraje.md` | Oportunidad de arbitraje entre mercados, solo agregados | Discusión: por qué no es rentable |
| `investigacion/PROPUESTA.md` | Propuesta inicial del diseño | Historia del diseño |
| `ARCHITECTURE.md` | Arquitectura del marco de cruce (lock-step, puente, sombra) | Diseño del sistema |
| `PROTOCOL.md` | Protocolo estrategia ↔ entorno, el mismo en R1, R2 y R3 | Diseño del sistema |
| `adr/` | Decisiones de diseño (ADR 0001–0009) | Justificación de decisiones |
| `PREREG.md` | Prerregistro congelado: entornos, estrategias, hipótesis, reglas de parada | Metodología |
| `prereg/` | Huella del prerregistro y parámetros congelados (`FROZEN.md`) | Reproducibilidad |
| `RESULTS.md` | Resultados confirmatorios y exploratorios, con desviaciones declaradas | Capítulo de resultados |
| `results/FIGURAS.md` | Pie de cada figura y sección de RESULTS a la que apoya | Figuras de la memoria |
| `results/fig*.png`, `fig*.pdf` | 11 figuras (PNG 200 ppp y PDF vectorial) | Figuras de la memoria |
| `results/tab_*.csv` | Tablas de datos de cada figura y tabla completa de PnL | Tablas y anexos |
| `datos/` | `analysis.json`, `extra.json` y `frozen.json` (agregados, sin datos de mercado) | Reproducibilidad |

Las rutas `runs/…` y `tools/…` que aparecen en los documentos son relativas a `fase2/xover/`, el marco de cruce con
el que se ejecutó la campaña; los ficheros agregados correspondientes están en `datos/`.

## Figuras

| Figura | Qué muestra |
|---|---|
| fig1 | Rangos por estrategia en cada entorno |
| fig2 | Descomposición R3 − R1 por estrategia |
| fig3 | Distribución bootstrap de los ρ |
| fig4 | PnL neta por estrategia, entorno y comisión |
| fig5 | Rotación frente a PnL en R3 |
| fig6 | ρ entre entornos por tabla de comisión |
| fig7 | Implementation shortfall de E1–E5 frente a la ley de raíz cuadrada |
| fig8 | Anexo exploratorio a 1/10/50/100 ms |
| fig9 | Fidelidad: VPIN y desequilibrio, real frente a simulado |
| fig10 | Descomposición por familia, con VIP9 y sin comisión |
| fig11 | Fiabilidad entre mitades y techo de ruido |

## Estudio 2: filtrado de señales con aprendizaje automático

`mlfilter/README.md`: cuatro enfoques (meta-etiquetado, aprendizaje profundo, aprendizaje por refuerzo y
descubrimiento automático de reglas) para filtrar las señales T3/T4/T5. Con VIP9 ninguno es rentable en R3; lo
óptimo es abstenerse. Incluye prerregistros congelados, resultados y tablas oficiales.

## Análisis adicionales

`analisis-adicionales/README.md`: tres análisis exploratorios posteriores a los prerregistros (fiabilidad de los
rankings del estudio 1, respuesta del modelo de referencia al tamaño de una orden propia y líneas base triviales del
estudio 2), con su protocolo congelado, sus programas y sus tablas de resultados.

## Sellado

Todo el análisis usa datos de BTCUSDT hasta el 7 nov 2026. Los periodos de holdout (BTCUSDT ≥ 8 nov 2026 y
ETHUSDT) no se han leído.
