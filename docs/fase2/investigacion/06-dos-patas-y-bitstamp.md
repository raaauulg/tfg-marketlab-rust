# 06 — Estrategias de dos patas (spot/perp) y datos de Bitstamp (2026-11-11)

Alcance: investigación y exploración de datos en solo lectura. No se ha implementado nada ni se ha tocado ningún otro fichero.
Etiquetas: **[V]** visto en la fuente o en el código; **[V-sec]** fuente secundaria; **[A]** solo el resumen; **[M]** medido aquí sobre datos propios (BTC ≤ 7 nov); **[I]** inferido.
Sellado respetado: solo BTCUSDT ≤ 2026-10-11 en las medidas, nada de ETH, nada ≥ 8 nov.

---

## 0. Resumen

1. **Las dos patas se pueden hacer honestas.** En R3 el perp ya es una réplica exógena de los aggTrades reales, la misma cinta que leerían R1 y R2 [V: `MODEL-CARD.md`, `INPUTS-replay.sha256`]. Si la pata perp se ejecuta con un único emulador común (precios grabados, comisión, latencia fija, sin impacto), su PnL es idéntico en los tres entornos, y toda diferencia entre entornos sale de la pata spot. REQ-CORE-01 se cumple con dos condiciones (§A.1).
2. **Medido en datos reales [M]:**
   - Perp → spot a 100 ms: correlación a lag 0 de 0,54–0,68 (cuadra con el 0,61 de CONTEXT).
   - El adelanto del perp en marcas de tiempo de trades es de **decenas de ms**, no de cientos: el pico HY está en +10 ms los días laborables y se invierte (−50 ms) una noche de domingo.
   - La cobertura con perp elimina el 93–96 % de la varianza del spot a 10 s y el 98–99 % a 60 s.
   - La base perp–spot vale ≈ −5 bp, con desviación típica de 0,6 bp y semivida de 2–8 s. Sus desviaciones de más de 2 bp respecto a su media móvil son rarísimas.
3. **Consecuencias:**
   - La reversión de la base a alta frecuencia no paga comisiones en el mercado real; en R3 servirá de **detector** del acoplamiento spot–perp de la sim.
   - El MM spot cubierto con perp es la variante más informativa: aísla la selección adversa en el spot, que es justo lo que R3 debe medir.
4. **Bitstamp:**
   - Solo existe **una captura de 24 h** (28/10 20:19Z – 29/10 20:19Z), de BTC/**USD** y orden a orden (L3).
   - No hay nada de septiembre ni de primeros de octubre.
   - Los datos que podemos leer están depurados: tiempo y precio relativos, trozos de 10 min barajados. El bruto es de root (0700).
   - **No se puede medir el lead-lag Bitstamp–Binance** sin el bruto, y la regla del autor prohíbe combinar los trozos depurados con otros datos.
   - Como señal para el cruce no vale: son 4 ventanas de 6 h, todas en evaluación, sin periodo de calibración. Su valor está en (i) elegir la forma funcional del modelo de cola de R2 y (ii) un «suelo real–real» de concordancia de rankings entre dos venues.
5. **Recomendación:** añadir **3 variantes** (P1a MM cubierto, P1b MM cubierto con sesgo perp, P2 reversión de la base) y **1 control** sin ranking (P0, solo la pata perp). Coste ≈ 70 h·núcleo más en R3.

---

## Parte A — Estrategias de dos patas spot/perp

### A.0 Qué datos del perp hay realmente

- **Archivo diario de BTCUSDT [V]** en `/data/scratch-operator/perp-full/archive/BTCUSDT/`:
  - `aggTrades` y `trades`, con marcas en **ms** (`transact_time`);
  - `bookDepth`: profundidad acumulada a ±0,2–5 % cada ~30 s;
  - `metrics`;
  - klines de 1 min: mark, index, premium y last;
  - del 21/09 al 07/11. `val-v1-full/replay` son enlaces a esos zips, y `val-v1-full/perp-extra` añade el 06–07/11.
- **No hay bookTicker ni L1 del perp.** El encargo da por hecho que existe, pero la memoria `perp-captura-geobloqueo` dice que «el bookTicker no se publica en el archivo». No hay L2 del perp: fapi y fstream dan 451 desde EE. UU. [V: memoria].
- **Consecuencia:** la pata perp solo puede ejecutarse contra **trades grabados**.
  - Taker: precio de la siguiente agresión del mismo lado tras la latencia. El precio de la siguiente compra agresora aproxima el ask.
  - Maker: solo con la regla «cruce estricto» (llena si un trade grabado pasa estrictamente por el precio). Sin cola, así que no es fiable para competir en el toque.
  - El tick del perp es 0,1 USDT ≈ 0,012 bp, así que medio spread es despreciable frente a las comisiones [I].
- **Funding:** el archivo no incluye `fundingRate` [V: listado]. Con posiciones pequeñas y cortas, lo más limpio es aplanar el perp ±1 min alrededor de 00/08/16Z, por regla común a todos los entornos [I].

### A.1 Arquitectura honesta y REQ-CORE-01

- **Emulador de venue perp** (módulo único, sin estado de entorno). Recibe órdenes de la estrategia y devuelve fills según:
  - cinta de aggTrades;
  - latencia fija L_perp (p. ej. 100 ms);
  - regla taker = siguiente trade agresor del mismo lado;
  - comisión de la tabla de §A.2;
  - sin impacto.

  Es el mismo binario y el mismo código en R1, R2, R3 y R3-sombra. Entonces PnL_perp(R1) = PnL_perp(R2) = PnL_perp(R3) **siempre que las órdenes perp sean las mismas**. No lo serán, porque dependen de los fills spot: la pata perp es idéntica *como mecanismo*, no como resultado.
- **Lo que hace falta para que REQ-CORE-01 se cumpla:**
  1. **Misma percepción del perp.** En R3 la estrategia alojada recibe el perp por `REFERENCE_TRADES` con un retardo que muestrea `ref_sampler` del kernel [V: `kernel.rs` `dispatch_feed_tick`]. En R1/R2 hay que usar el mismo perfil, o fijar en R3 un perfil de latencia constante igual al de R1/R2 [I: no comprobado en el puente de xover].
  2. **Misma cinta y mismo eje de tiempo.** La v1.0 construye V desde aggTrades con `t_ns − window_start` [V: `runner.rs` l. 395–403]. R1/R2 deben leer esos mismos zips, no `trades`.
- **Control P0 (sin ranking):** una estrategia que solo opera el perp con una regla determinista de reloj (p. ej. compra 0,1 BTC al minuto 10 y vende al 20 de cada hora). Su PnL debe ser **bit a bit idéntico** en R1/R2/R3. Si no lo es, hay una fuga de entorno en la pata perp. Es un test de integración, no un resultado.

### A.2 Comisiones para dos patas

Basadas en 05 §3 [V / V-sec]. Factor asimétrico, en bp por lado:

| Nivel | Spot maker / taker | Perp maker / taker |
|---|---|---|
| Regular | 10 / 10 | 2 / 5 |
| VIP9 | 1,1 / 2,3 | 0 / 1,7 [V-sec] |
| LP | −0,8 / 2,3 | −0,5 / 1,7 [taker VIP9; I] |
| Cero | 0 / 0 | 0 / 0 |

Coste de cobertura por unidad cubierta e ida y vuelta, con la pata perp taker: 10 bp en Regular y 3,4 bp en VIP9 y LP. Es la cifra que manda en todo lo que sigue.

### A.3 Medidas propias sobre spot y perp [M]

- **Ventanas:** cuatro de 3 h.
  - 24/09 13–16Z (jueves), 30/09 19–22Z (miércoles), 07/10 13–16Z (miércoles): días laborables;
  - 11/10 02–05Z: domingo de madrugada.
- **Datos:** trades spot de `/data/pack` (ms) y aggTrades del perp (ms). Último precio por ms y muestreo por tick previo.
- **Estimadores:** Hayashi–Yoshida exacto ([Hayashi & Yoshida 2005](https://doi.org/10.3150/bj/1116340299)) con desfase θ aplicado al perp, y correlación de retornos en rejilla.
- **Coste:** nice 19, menos de 1 min·núcleo en total.

| Medida | 24/09 | 30/09 | 07/10 | 11/10 (dom.) |
|---|---|---|---|---|
| HY pico (θ ms; > 0 = el perp va delante) | +10 (0,34) | +10 (0,36) | +10 (0,33) | **−50** (0,29) |
| HY a θ = 0 / +100 / +500 ms | 0,24 / 0,20 / 0,06 | 0,26 / 0,26 / 0,14 | 0,22 / 0,20 / 0,06 | 0,14 / 0,18 / 0,09 |
| corr. a 100 ms, lag 0 | 0,68 | 0,66 | 0,61 | 0,54 |
| corr. a 100 ms, r_perp(t) → r_spot(t+1) / inversa | 0,19 / 0,15 | 0,20 / 0,12 | 0,19 / 0,14 | 0,06 / 0,06 |
| corr. a 1 s, lag 0 / perp→spot lag 1 | 0,87 / 0,20 | 0,82 / 0,14 | 0,82 / 0,23 | 0,67 / 0,08 |
| β spot sobre perp a 1 s / 10 s / 60 s | 0,78 / 0,96 / 1,00 | — | 0,69 / 0,92 / 0,97 | 0,60 / 0,71 / 0,94 |
| Varianza eliminada por la cobertura a 1 / 10 / 60 s | 0,75 / 0,96 / 0,99 | — | 0,67 / 0,93 / 0,98 | 0,45 / 0,65 / 0,86 |
| d.t. del residuo cubierto a 10 / 60 s (bp) | 0,67 / 0,73 | — | 0,72 / 0,81 | 0,30 / 0,62 |
| Base perp − spot: media / d.t. (bp) | −5,00 / 0,60 | −4,28 / 0,62 | −4,96 / 0,62 | −5,32 / 0,61 |
| Semivida AR(1) de la base a 1 s | 2,0 s | 8,1 s | 2,3 s | 33,9 s |
| P(\|base − EMA 5 min\| > 1 / 2 / 4 bp) | 5,0 % / 0,02 % / 0 | 6,7 % / 0,01 % / 0 | 7,6 % / 0,05 % / 0 | 4,7 % / 0,11 % / 0 |
| Edge bruto del catch-up (Δ 0,3 s, k = 3, H = 3 s, entrada +100 ms) | 0,56 bp (n = 993) | — | 0,63 bp (n = 1000) | 0,08 bp (n = 325) |
| Ídem con k = 5 | 1,01 bp (n = 186) | — | 0,65 bp (n = 229) | 0,11 bp (n = 244) |
| d.t. del retorno spot a 1 / 10 / 60 s (bp) | 0,83 / 3,3 / 8,3 | 0,36 / 1,4 / 2,9 | 0,66 / 2,7 / 6,6 | 0,14 / 0,5 / 1,6 |

Lectura:

- **El adelanto es de decenas de ms en marcas de trade.**
  - Corrige el «probablemente cientos de ms» de 02 §5 [M].
  - Es coherente con la ficha de la v1.0 («real: el mid recorre el 50 % del salto del perp en < 100 ms») [V] y con los 55–150 ms CME→spot de [Plazuelo Pascual et al. 2025](https://arxiv.org/abs/2506.08718) [V en 05].
  - Matiz: son los relojes de dos motores distintos de Binance (spot y futuros) con resolución de 1 ms, y la sincronización entre ellos no está documentada [I].
  - Que la noche de domingo el pico salga en −50 ms indica que el liderazgo no es fijo, como en Plazuelo Pascual et al., donde un día lideró el spot.
- **A la resolución del laboratorio (100 ms)** queda una asimetría pequeña (0,19 frente a 0,12–0,15). Es el residuo que M4 y T4 pueden explotar.
- **El edge bruto del catch-up es de 0,3–1 bp** en laborables y ≈ 0,1 bp en fin de semana.
  - Está calculado sobre último trade, sin comisiones y entrando 100 ms tarde.
  - El último trade del spot está algo rancio (2–8 trades/s), lo que tiende a inflarlo [I].
  - Queda por debajo de cualquier ida y vuelta taker que no sea cero (VIP9: 4,6 bp).
- **La base es casi constante.** Su ruido de 0,6 bp revierte en segundos, así que la base no da edge a alta frecuencia una vez pagado el perp taker.
- **La cobertura con perp casi elimina el riesgo de inventario a ≥ 10 s.** Lo que queda para un MM spot cubierto es la selección adversa a < 10 s más el coste de cubrir.

### A.4 Variantes propuestas

#### P1a — GLFT spot cubierto con perp por bandas de inventario

- **Literatura:**
  - [Barzykin, Bergault & Guéant, «Algorithmic market making in dealer markets with hedging and market impact», Math. Finance 33(1):41–79, 2023; arXiv 2106.06974](https://arxiv.org/abs/2106.06974) [V-sec]: el creador de mercado deja correr el flujo dentro de una banda de inventario y cubre fuera de ella.
  - Caso casi idéntico al nuestro: spot de metales preciosos cubierto con futuros, donde la liquidez está en el futuro y el spread EFP hace de base ([arXiv 2404.15478](https://arxiv.org/abs/2404.15478)) [A].
  - Forma práctica: cross-exchange MM de Hummingbot [I].
- **Regla:**
  - cotizar spot exactamente como M2 (mismos γ, κ, A, tamaño 0,1 BTC);
  - inventario neto q_net = q_spot + q_perp;
  - si |q_net| > b, enviar al perp una orden taker de −h·q_net;
  - aplanar todo a fin de ventana y alrededor del funding.
- **Entradas:** L1/L2 spot, trades perp (ya en el SDK), fills perp del emulador.
- **Parrilla:** b ∈ {0,1; 0,3} BTC (1× y 3× el tamaño de cotización) y h ∈ {0,5; 1,0}. Son 4 configuraciones; en el ranking entra **una** (b = 0,1, h = 1) y las otras 3 solo en R1/R2 para sensibilidad.
- **Edge frente a comisiones:**
  - la cobertura solo cuesta 1,7 bp (VIP9) por unidad cubierta;
  - el MM gana rebate (LP −0,8 bp) menos selección adversa; en el perp, Albers et al. miden un markout a 5 s de ≈ −0,8 bp (05 §4) [V];
  - neto esperado ≤ 0 salvo en el nivel 0/0 [I];
  - su utilidad para el TFG es **comparativa**: P1a − M2 emparejado por ventana aísla el valor de la cobertura.
- **Qué mide en el cruce:** que la cobertura reduce la varianza del PnL es seguro en R1/R2 (§A.3). En R3 depende de que el spot simulado siga al perp a 10–60 s. Con la v1.0:
  - β(1 s) ≈ 0,45 frente a 0,73–0,81 en el real [V: ficha];
  - el seguimiento falla A4 (1,66×) fuera de muestra [V: memoria];
  - en la v1.1 hay una deriva spot–V de −35 bp en una ventana [V: memoria].

  Así que la cobertura funcionará peor en R3. Predicción prerregistrable [I]: var(P1a)/var(M2) es mayor en R3 que en R2.
- **Sesgos:**
  - los HFT < 100 ms de la sim cazan las cotizaciones viejas tras un salto del perp: más selección adversa en R3, como debe ser;
  - el residuo de cobertura lo infla la deriva spot–V de la sim.
- **REQ-CORE-01:** sí, con las condiciones de §A.1.

#### P1b — P1a + sesgo de cotización por el perp (cross-venue MM)

- **Regla:** P1a con el centro de cotización desplazado por g_t = r_perp(t−Δ,t) − β̂·r_spot(t−Δ,t), igual que M4. Es lo que hace un XEMM real: se lee el venue líder y se cubre en él.
- **Parrilla:** Δ ∈ {0,3; 1} s; intensidad del sesgo {0,5; 1}·g. Entra una configuración (Δ = 0,3 s, 1·g).
- **Edge:** el sesgo reduce la selección adversa en 0,2–0,6 bp por fill, según la asimetría de §A.3 [I].
- **Qué mide:** cruzado con M4 y P1a forma un 2×2 (sesgo × cobertura). Si la v1.0 infla el lead-lag (02 §5), el efecto del sesgo será mayor en R3, y la sombra lo separa.
- **Sesgo:** el más fuerte de la sim (co-movimiento 0,11 y retardo 2,65×). Reportarla junto a M4.
- **REQ-CORE-01:** sí.

#### P2 — Reversión de la base con pata spot pasiva y cobertura perp taker

- **Literatura:**
  - pares estadísticos con residuo OU y entradas en ±k·σ ([Avellaneda & Lee, QF 10(7):761–782, 2010](https://doi.org/10.1080/14697680903124632)) [V-sec];
  - versión de control óptimo con activos cointegrados ([Cartea & Jaimungal, IJTAF 19(6), 2016](https://econpapers.repec.org/paper/arxpapers/1807.01428.htm)) [V-sec];
  - en cripto, la base perp–spot es grande a horizonte de días ([He et al. arXiv 2212.06888](https://arxiv.org/abs/2212.06888)) [V en 05], **no** a segundos [M].
  - Aviso de [Huth & Abergel, J. Empirical Finance 26:41–58, 2014; arXiv 1111.7103](https://arxiv.org/abs/1111.7103) [V-sec]: «a naive strategy based on market orders cannot make any profit» del lead-lag por el spread.
- **Regla:**
  - d_t = b_t − EMA_τ(b_t), con b = log(P_perp/mid_spot);
  - si d_t > c, poner un bid spot en el toque; al llenarse, vender en el perp (taker) la misma cantidad;
  - si d_t < −c, al revés;
  - salir cuando |d| < c/2 o pasado T_max, deshaciendo las dos patas (spot pasivo con caída a taker a los 5 s; perp taker);
  - una posición como máximo.
- **Parrilla:** τ ∈ {60; 300} s, c ∈ {1; 2} bp, T_max ∈ {30; 120} s. Entra una configuración (τ = 300, c = 1, T_max = 30).
- **Edge:**
  - en el real, |d| > 1 bp se da un 5–8 % del tiempo y > 2 bp casi nunca, así que el bruto por operación es ≲ 1 bp;
  - el coste en LP es de ≈ +1,8 bp por ida y vuelta (spot maker −0,8 × 2 + perp taker 1,7 × 2);
  - **negativo en el real** salvo en el nivel 0/0 [M + I].
- **Qué mide:**
  - es el **detector** del acoplamiento spot–perp de la sim, más directo que T4;
  - en R3, con un spot que tarda ~390 ms en recorrer medio salto y derivas de varios bp, d_t tendrá colas mucho más gruesas: P2 subirá en el ranking de R3 por artefacto;
  - eso se puede predecir y prerregistrar, y R3-sombra lo separa.

  Lo bueno de P2 es que su pata spot es pasiva y su señal es la base: no depende del libro vacío > 1 bp como M5.
- **REQ-CORE-01:** sí.

#### Descartadas o fuera del ranking

- **Catch-up perp→spot con cobertura** (spot taker + perp taker opuesto): duplica el coste (≥ 8 bp de ida y vuelta) para un edge de 0,3–1 bp, y es redundante con T4.
- **Arbitraje de funding:** horizonte de horas o días; no cabe en ventanas de 6 h.
- **MM en el perp con cobertura en el spot:** la pata perp necesitaría cola y L1 del perp, que no tenemos, y en R3 el perp no tiene libro. Imposible de hacer honestamente.

---

## Parte B — Bitstamp

### B.1 Qué captura existe

Fuente: `/home/tfgtradingv1/lab2-notes/L3-bitstamp-captura.md` y `/data/scratch-operator/l3-share/README.md` [V].

| Aspecto | Valor |
|---|---|
| Venue y par | Bitstamp **BTC/USD** (no USDT) |
| Periodo | **2026-10-28 20:19Z – 2026-10-29 20:19Z**, 24 h, una sola conexión, sin huecos. Es la **única** captura: no hay datos de septiembre ni de octubre anteriores. |
| Canales | `live_orders_btcusd` (alta, cambio y baja con id) y `live_trades_btcusd` (con buy/sell order id), más foto REST `order_book?group=2` al conectar y cada hora → **L3 orden a orden** |
| Bruto | `/data/scratch-operator/l3/raw/` (root 0700, 482 MB). No lo he leído: no es accesible sin escalar permisos y fue reservado expresamente. |
| Depurado (legible) | `/data/scratch-operator/l3-share/chunks/`: 144 trozos de 10 min barajados con semilla secreta, tiempo relativo al trozo, precio en ticks de 0,01 USD relativos al mid inicial, ids renumerados, órdenes a > 200 $ del último trade omitidas; 11,2 M eventos, 64 458 trades |
| Correcciones | 7 611 bajas inferidas por trade, 207 por foto y 199 altas `snapshot_seen`. Libro no cruzado en el 97,3 % de las muestras; spread mediano 1 tick. |
| Precisión temporal [M] | Bitstamp publica `microtimestamp` en µs [V-sec: [doc. de terceros](https://www.esegece.com/help/sgcWebSockets/Components/APIs/API/API_Bitstamp.htm)]. En los trozos depurados, el 100 % de las marcas son múltiplos de 1 ms. El 0,1–0,3 % de los eventos no son monótonos: retroceden hasta 575 ms (los trades llegan con su sello después de órdenes posteriores). |
| Sincronía de reloj | Las marcas son del exchange; el reloj de recepción de la VM (NTP de GCE) no está en el depurado. Para comparar con Binance habría que usar las marcas del exchange de ambos venues, cuya sincronía mutua se desconoce [I]. |

**Reglas del autor que condicionan todo [V]:**
- Bitstamp es una guía, no el objetivo.
- Ningún valor de parámetro sale de Bitstamp.
- Todo mecanismo que sugiera debe verse antes en Binance, medido con la misma definición.
- Nunca se compara ni se ajusta el simulador frente a cifras de Bitstamp.
- No se combina el depurado con otros datos para reconstruir fechas o precios.

### B.2 Exploración ligera [M]

Sobre los datos depurados, en 12 de los 144 trozos (2 h en total, sin intentar reordenarlos):

- **Volumen de eventos:** 499 000 altas, 498 955 bajas, 6 368 cambios y 6 525 trades. Son **76 cancelaciones por trade**; el README daba ≈ 135 para la primera hora.
- **Vida de las órdenes canceladas sin llenarse:** mediana de 241 ms (p10 12 ms, p90 4,6 s).
  - El **34 % vive menos de 100 ms**, el 9 % menos de 10 ms y el 73 % menos de 1 s.
  - Implicación [I]: un tercio de las órdenes de un venue comparable es invisible para un feed diff a 100 ms como el nuestro de Binance. El parpadeo del toque se ve en L2 a 100 ms solo como cambio neto de cantidad. Es una pista mecánica sobre por qué la dinámica de la cantidad en el mejor nivel (`touch_q_change_rate`, lo que satura el C2ST) es difícil de reproducir.
- **Subtipos:** el 97 % de los eventos lleva el subtipo «5» de Bitstamp. Su significado no está documentado en lo visto [I].

**Lo que se pedía y no se puede hacer:**
- **Correlación cruzada Bitstamp–Binance por lag (10 ms–5 s), quién lidera y base USD–USDT.** Necesita marcas de tiempo y precios absolutos, que solo están en el bruto, y el README prohíbe combinar el depurado con otros datos. Tampoco hay horas de septiembre u octubre: solo el 28–29/10.
- **Cómo hacerlo, si el autor lo decide [I]:** el autor corre sobre el bruto el mismo estimador HY de §A.3 (spot y perp de Binance del 28–29/10 en `pack-ext` y `perp-full`; fechas ≤ 7 nov, así que no hay conflicto con el sellado nuevo) y entrega solo la curva HY(θ) y la base agregada.
- **Expectativa física [I]:** según la práctica del sector, Bitstamp opera en Europa y Binance en AWS Tokyo (05 §5). Un camino de fibra Londres–Tokio impone ≳ 100 ms en un sentido, así que el adelanto Binance→Bitstamp debería salir de **≥ 100 ms** en marcas de exchange. Por una vez sería resoluble a la resolución del laboratorio.
- **Literatura de liderazgo entre venues:** en 2021 el perp USDT de Binance era la principal fuente de transmisión de volatilidad frente a Coinbase, Bitstamp, Kraken y Huobi ([Alexander, Heck & Kaeck, arXiv 2107.00298](https://arxiv.org/abs/2107.00298)) [V-sec: notas lit/crypto.md]. El ruido de cada venue sesga las medidas de descubrimiento de precio ([Dimpfl & Peter, J. Financial Markets 54, 2021](https://ideas.repec.org/a/eee/finmar/v54y2021ics1386418120300537.html)) [V-sec; no confirmado que incluya Bitstamp].

### B.3 Qué se puede hacer con Bitstamp

**(1) Señal de lead-lag entre venues para estrategias que solo operan el spot de Binance.**
- **R1/R2:** válida en principio. Pero con 24 h hay **4 ventanas de 6 h, todas dentro de la evaluación** (16 oct–7 nov). No hay datos para calibrar umbrales ni β, y 4 ventanas de 92 no sostienen un ranking. Además, si Binance lidera a Bitstamp (lo esperable, §B.2), Bitstamp aporta poca información nueva sobre el spot de Binance. **No sirve para el cruce [I].**
- **R3:** Bitstamp sería un segundo feed exógeno que los agentes de la sim no conocen. En R3 su relación con el spot simulado solo pasa por el perp real, así que la señal mediría la relación Bitstamp–perp real, no la reacción de la sim: un artefacto peor que T4.
- **¿Puede la v1.0 aceptarlo sin tocar sus crates?**
  - El kernel admite varios `ReferenceFeed`, cada uno con su símbolo: `add_reference_feed` y suscripciones por símbolo [V: `kernel/feed.rs`, `kernel.rs` l. 303, 770–800]. Los agentes de la v1.0 solo se suscriben a su símbolo, así que un feed con otro símbolo no les llega [V].
  - Un feed sin suscriptores no consume sorteos de `ref_sampler`, así que la trayectoria de la sim no debería cambiar [I]. Sí cambian la numeración `seq` y el `log_hash`, porque los FeedTick se registran [V].
  - El CLI `marketlab-rs` no sirve: construye todos los feeds desde **la única cinta del perp** [V: `runner.rs` l. 394–403]. Habría que añadirlo desde el puente de xover usando el kernel como biblioteca [I: no revisado, es otro módulo].
  - Alternativa más limpia: el puente entrega Bitstamp a la estrategia por fuera del kernel, alineado con el reloj de la sim, sin tocar el log [I].

  Técnicamente es posible sin modificar la v1.0, pero no merece la pena por lo dicho arriba.

**(2) L3 como fuente de calibración o validación.**
- Las reglas del autor prohíben tomar parámetros de Bitstamp y comparar la sim con sus cifras. Lo permitido, y útil:
  - **(a) Forma funcional del modelo de cola de R2.** Esto no toca el simulador.
    - El `ProbQueueModel` de hftbacktest reparte las cancelaciones entre delante y detrás de nuestra posición con f(x) = xⁿ (05 §1.4). Elegir n es hoy una «interpretación propia».
    - Con L3 se mide dónde caen de verdad las cancelaciones dentro de la cola (posición relativa por id).
    - Con eso se elige la *forma*: uniforme, sesgo hacia atrás o hacia delante. Luego se comprueba en Binance que la huella coincide (caída de cantidad en el toque no explicada por trades, con L2 + trades) y **n se calibra en Binance**.
    - Se declara como «mecanismo sugerido por Bitstamp L3, validado y calibrado en Binance».
  - **(b) Diagnóstico de la debilidad del C2ST.**
    - El 34 % de órdenes de < 100 ms y las 76–135 cancelaciones por trade sugieren que la cantidad en el toque cambia por parpadeo de órdenes de vida corta, no por llegadas Poisson de tamaño grande [I].
    - Es una hipótesis mecánica para la v1.2+, no para la v1.0, que está congelada.
    - Huella comprobable en Binance: distribución de |Δq_touch| por diff de 100 ms frente a volumen negociado en el mismo intervalo.
  - **(c) Vida de las órdenes del propio MM.** Bitstamp muestra que cancelar y recolocar en ≤ 100 ms es lo normal. Justifica que la cadencia de recotización de M1–M5 sea un parámetro de la parrilla y no una constante [I].

**(3) Otros usos.**
- **Base USD–USDT:** con el bruto, BTCUSD(Bitstamp)/BTCUSDT(Binance) ≈ USDT/USD. Es irrelevante a alta frecuencia, pero hay que quitarla con una EMA en cualquier comparación de precios.
- **Conjunto de prueba del SDK:** correr R1/R2 sobre otro venue sin tocar el código de las estrategias prueba que el SDK es agnóstico al venue (REQ-CORE-01 llevado a datos).

### B.4 «Metodología bilingüe» = metodología de dos venues

Propuesta [I]:
1. **Suelo real–real de concordancia.**
   - Las mismas estrategias en R2-Binance y en R2-Bitstamp (con comisiones y tick de Bitstamp) dan ρ(R2_A, R2_B).
   - Es la respuesta a «¿cuánto cambia un ranking entre dos mercados *reales*?».
   - Si ρ(R2, R3) ≈ ρ(R2_A, R2_B), la sim es «tan distinta como otro exchange real», una frase defendible en la memoria. Es análogo a los suelos real–real del C2ST.
   - Requisito: más de 24 h de Bitstamp (§B.5).
2. **Criterio de invarianza.**
   - Un rasgo que aparece en los dos venues reales y falta en la sim es un defecto de la sim.
   - Uno que aparece solo en Binance es específico del venue y no se exige a la sim.
3. **Cadena mecanismo → huella → calibración**, como en §B.3 (2a): Bitstamp propone, Binance decide (regla del autor).
4. **Dos patas dentro de Binance** (Parte A): spot y perp como «dos idiomas» del mismo activo, con la pata perp fija en todos los entornos.

### B.5 Coste y cómo ampliar los datos

- **Captura nueva desde la VM:** Bitstamp no está geobloqueado; la captura del 28/10 se hizo desde la VM [V]. Coste ≈ 0,5 GB/día en bruto y una fracción de núcleo.
  - **Pero todo lo que se capture desde hoy es ≥ 8 nov** y revelaría la trayectoria de precios del holdout. Hay que tratarlo como sellado hasta que se abra [I, decide el autor]. Útil para la v1.2+ o después de diciembre, no para el cruce actual.
- **Histórico de pago:** Tardis.dev ofrece Bitstamp histórico, con L3 reconstruido desde `live_orders` más fotos REST [V-sec: [docs.tardis.dev/historical-data-details/bitstamp](https://docs.tardis.dev/historical-data-details/bitstamp)]. Según recuerdo, el primer día de cada mes es gratuito [I, sin verificar]. Eso daría el 1 oct y el 1 nov de 2026 sin coste. El precio por días sueltos no está verificado.

---

## C. Recomendación

**Añadir al cruce (3 entradas con ranking y 1 control):**

| Id | Estrategia | Config. en el ranking | Sensibilidad solo en R1/R2 | Papel |
|---|---|---|---|---|
| P1a | GLFT (= M2) + cobertura perp por bandas | b = 0,1 BTC, h = 1 | b ∈ {0,1; 0,3} × h ∈ {0,5; 1} | Aísla la selección adversa spot; contraste emparejado P1a − M2 |
| P1b | P1a + sesgo perp (= M4 + cobertura) | Δ = 0,3 s, sesgo 1·g | Δ ∈ {0,3; 1}, sesgo ∈ {0,5; 1} | 2×2 con M2/M4/P1a: sesgo × cobertura |
| P2 | Reversión de la base, spot pasivo + perp taker | τ = 300 s, c = 1 bp, T_max = 30 s | τ ∈ {60; 300}, c ∈ {1; 2}, T_max ∈ {30; 120} | Detector del acoplamiento spot–perp de la sim (predicción: sube en R3) |
| P0 | Solo perp, por reloj | — | — | Test: PnL idéntico en R1/R2/R3; fuera del ranking |

- **Comisión:** tabla de dos patas de §A.2, aplicada en contabilidad con estrategias ciegas a la comisión (opción (a) de 05).
- **Prerregistrar:**
  - var(P1a)/var(M2) en R3 > en R2;
  - rango de P2 en R3 mejor que en R2;
  - P1b − P1a en R3 > en R2 (sesgo inflado).
- **Cuentas:** S efectivo +3 (P0 no cuenta). P1a y P1b comparten la cotización de M2 y M4, así que no son del todo independientes: declararlo en el cálculo de potencia (05 §2.2).

**Coste:** 3 × 92 ventanas × 0,25 h ≈ **69 h·núcleo** en R3 (+15–17 % sobre ≈ 414). La pata perp y la sombra son casi gratis. Desarrollo: el emulador perp común (≈ 200 líneas) y el ajuste de la latencia del feed de referencia en el puente.

**Bitstamp vale para:**
- (i) elegir la forma del modelo de cola de R2, con calibración en Binance;
- (ii) argumentar mecánicamente la debilidad del C2ST en la memoria y en la v1.2+;
- (iii) si se amplían los datos, un suelo real–real de concordancia de rankings.

**No vale** como señal del cruce (24 h, todas en evaluación) ni como patrón para el simulador (regla del autor). Coste de lo útil: casi nulo con los datos actuales.

**Riesgos:**
1. La sincronía de relojes entre los motores spot y futuros de Binance, que es de lo que depende la lectura de «decenas de ms».
2. Sin L1 del perp, la ejecución perp por «siguiente trade agresor» es una aproximación. Es la misma en todos los entornos, así que no sesga el cruce, pero sí el nivel absoluto.
3. En R3, si la estrategia alojada percibe el perp con otra latencia que en R1/R2, REQ-CORE-01 se rompe en silencio. P0 y un test de latencia lo detectan.
4. P2 y P1b miden sobre todo fidelidad de la sim, no calidad de la estrategia. Leerlas siempre con R3-sombra.
5. Usar el bruto de Bitstamp, o capturar más, requiere decisión del autor (sellado y reglas de uso).

---

### Notas de reproducibilidad

Scripts efímeros de esta sesión (scratchpad, no versionados):
- `ll.py` (HY, rejilla y base);
- `ll2.py` (edge del catch-up y cobertura);
- `l3.py` (estadísticos de los trozos).

Datos usados:
- `/data/pack/raw/binance/spot/BTCUSDT/trades`, leído con `sg agents`;
- `/data/scratch-operator/perp-full/archive/BTCUSDT/aggTrades`;
- `/data/scratch-operator/l3-share/chunks`.

Ningún dato de BTC ≥ 8 nov ni de ETH. No se ha abierto `/data/scratch-operator/l3/raw` ni `/data/capturer`.
