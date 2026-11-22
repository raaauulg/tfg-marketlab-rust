# Oportunidad de arbitraje de cotizaciones viejas Bitstamp ↔ Binance (agregado, 28–29 oct 2026, 24 h)

Método (bruto de Bitstamp no compartido): mejor bid/ask de Bitstamp reconstruido orden a orden (fotos horarias +
eventos, borrados inferidos tras trades); referencia Binance = último trade spot (o perp, 20 h); base USD/USDT = mediana móvil
60 s de log(mid Bitstamp / Binance), retrasada 1 s; rejilla de 10 ms en hora de exchange. Oportunidad de compra = ask de
Bitstamp por debajo del precio justo implícito por Binance en más de θ bp; venta, simétrico. Cota superior bruta = edge ×
cantidad en el mejor nivel al inicio de cada episodio, una vez por episodio, sin competencia, sin latencia, sin comisiones.

Referencia Binance spot (base mediana −13,2 bp):

| θ | % del tiempo (compra / venta) | episodios/h | duración mediana | episodios ≥ 100 ms (día) | edge mediano | cota bruta USD/día (todos / ≥100 ms) |
|---|---|---|---|---|---|---|
| 1 bp | 3,8 / 4,0 % | ~118 por lado | 100 ms | ~2 950 | 1,2 bp | ~13 000 / ~8 500 |
| 2 bp | 0,11 / 0,14 % | ~20 por lado | 60–70 ms | ~166 | 2,2 bp | ~4 500 / ~2 250 |
| 5 bp | ~0 | ~1,6 | 20 ms | 2 | 5,4 bp | ~1 800 / ~60 |
| ≥10 bp | ~0 | <0,2 | ≤30 ms | 0 | — | ~130 / 0 |

Con el perp como referencia hay algo más de oportunidad a 1–2 bp (el perp va ~300 ms por delante de Bitstamp). El único
episodio > 10 bp del perp (411 bp, 31 s) es un artefacto del arranque de la cinta del perp y se descarta.

Comisiones (fuentes secundarias, sin página oficial verificada): Bitstamp 30/40 bp maker/taker de entrada y 0/3 bp en el
nivel máximo (> 1 000 M USD/mes); Binance VIP9 1,1/2,3 bp (05-verificacion.md).

Lectura: la ventaja típica (1–2 bp) es menor que la comisión taker de Bitstamp incluso en su nivel máximo (3 bp), y las
oportunidades ≥ 5 bp son ~1/h y duran ~20 ms, menos que la latencia física Tokio↔Europa. Arbitraje tomando liquidez: no
rentable salvo comisiones ~0. Lo que sí encaja con los datos es crear mercado en Bitstamp usando Binance como precio justo
(los que ya lo hacen son quienes mantienen las cotizaciones de Bitstamp alineadas). Límites: un solo día, BBO reconstruido
(≈97 % de muestras sin cruce), sin intervalos, relojes de exchanges no sincronizados.
