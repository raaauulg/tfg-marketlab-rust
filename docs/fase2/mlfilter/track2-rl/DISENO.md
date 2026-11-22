# Diseño e iteraciones de track2-rl (filtro de señales por refuerzo)

Cuaderno de la pista. Cada iteración registra qué se probó, con qué datos, el resultado y lo aprendido, incluidos los
fracasos. Datos: solo ventanas de desarrollo (21 sep–15 oct 2026; 58 de calibración y 39 del piloto), en R2 salvo
indicación. Comisión de referencia VIP9 (taker 2,3 pb, maker 1,1 pb por lado); se informa también sin comisión.

## 0. Planteamiento

- **Decisión por evento.** Un evento es el instante en que una base (T3, T4, T5) está plana, fuera de bloqueo y su
  señal se activa (definición del arnés común, idéntica a la de nuestro extractor: 37 k / 93 k / 887 k eventos).
- **Acciones.** v1 (arnés inicial): abstenerse o ejecutar con la regla de la base (entrada a mercado, salida a H_s
  o por condición). v2 (`mlfcommon.actions.Decision`): además horizonte ∈ {0,5; 1; 2; 5; 10; 30; 60} s, salida por
  tiempo, barreras o modelo (`on_position`, paso a paso), y ejecución pasiva (orden post-only en el toque, TTL ≤ 10 s,
  caducidad a cancelar o a mercado) o a mercado, por separado para entrada y salida.
- **Recompensa.** PnL neta de la operación en pb del nocional del clip (0,1 BTC), con las comisiones de cada tabla;
  por ventana se suma; la métrica titular es la media por ventana de 6 h con IC bootstrap por días.
- **Información completa en R1/R2.** La cinta real no reacciona a nuestras órdenes, así que la recompensa de todas las
  alternativas se puede calcular contrafactualmente: entradas y salidas a mercado recorriendo el libro visible del
  paso de decisión (modelo de orden a mercado de R2; latencia 2 ms = mismo libro de 100 ms); órdenes pasivas con el
  modelo de cola de R2 reproducido por una estrategia sonda que posta una orden por evento (las sondas no interactúan
  porque el mercado no reacciona). En R3 solo se observa la acción tomada: allí el problema sí es de
  retroalimentación parcial y hay impacto propio.
- **Validación.** CV purgada por días con embargo (5 pliegues sobre los 25 días), emulación secuencial de la cadencia
  real (una posición a la vez; una abstención bloquea 1 s; una operación bloquea hasta su salida + 1 s), bootstrap por
  bloques de días (B = 4 000). Después, reproducción real en R2 (`mlfcommon.devreplay`) y sesiones R3 en ventanas de
  desarrollo. La política final se elige solo con datos de desarrollo.
- **Referencias.** «Nunca operar» (0 pb), la base sin filtrar, y un umbral sobre |estadístico de la señal|.
- **GPU.** No solicitada: modelos tabulares pequeños (≤ 31 rasgos, ~1 M eventos) que entrenan en CPU en minutos u
  horas; la inferencia en el bucle corre en CPU en todos los entornos y los rollouts (R2, R3) son CPU en todo caso.
  Se reconsideraría si un modelo secuencial sobre las barras de contexto resultara necesario.

## 1. Punto de equilibrio: cuánto vale cada señal frente a la comisión

Fuente: `src/extract_events.py` + `src/analyze_horizons.py` (97 ventanas; `runs/analysis/horizons.json`).
Validación del precio contrafactual frente a la campaña del piloto (39 ventanas, R2 real, cadencia emulada de la
base): bruto por ventana T3 +140,6 frente a +145,7 pb; T4 +68,5 frente a +64,1; T5 +864 frente a +1 020 (menos idas y
vueltas por la cadencia de 1 s del extractor); correlación por ventana 0,992 / 0,910 / 0,999.

**Bruto medio por ida y vuelta (pb del nocional, entrada y salida a mercado), por horizonte de salida:**

| H (s) | T3 fijo | T4 fijo | T4 reversión | T5 fijo | T5 reversión |
|---|---|---|---|---|---|
| 1 | +0,17 | +0,15 | +0,07 | +0,17 | +0,19 |
| 5 | +0,49 | +0,33 | +0,08 | +0,48 | +0,57 |
| 10 | +0,65 | +0,41 | +0,08 | +0,63 | +0,81 |
| 30 | +0,78 | +0,48 | +0,08 | +0,79 | +1,16 |
| 60 | +0,80 | +0,48 | +0,08 | +0,84 | +1,31 |
| 120 | +0,83 | +0,51 | +0,08 | +0,89 | +1,36 |
| 300 | +0,85 | +0,46 | +0,08 | +0,93 | +1,38 |
| 600 | +0,82 | +0,49 | +0,08 | +0,92 | +1,36 |

- Los IC 95 % por días son de ±0,05 pb a 5 s y de ±0,3 pb a 600 s; la desviación típica por operación crece de 0,6
  pb (1 s) a 16 pb (600 s).
- La esperanza del bruto **se satura en 0,8–1,4 pb** a partir de 30–60 s: la predictibilidad de la señal se agota en
  el primer medio minuto y después solo crece la varianza. La comisión de ida y vuelta es 4,6 pb (VIP9, taker/taker),
  3,4 pb (maker/taker) o 2,2 pb (maker/maker).
- El decil superior de |estadístico| no mejora la media de forma útil (T3 a 600 s: +0,96 frente a +0,82 global; T5
  +0,98 frente a +0,92).
- Oráculo con los horizontes de la base (ejecutar solo las idas y vueltas que, vistas a posteriori, superan 4,6 pb):
  +9,8 pb/ventana (T3), +1,8 (T4), +9,8 (T5). Es el techo de cualquier filtro de entrada que conserve las salidas de la
  base, y es despreciable frente a las pérdidas sin filtrar (−1 200 / −4 100 / −22 000 pb/ventana en el piloto).

**Conclusión de diseño.** Con entrada a mercado, para que una operación sea rentable a VIP9 hace falta un contexto con
esperanza de bruto ≥ 4,6 pb, unas cinco veces la media en cualquier horizonte. Un filtro de entrada solo puede
aspirar a abstenerse (0 pb). Las palancas con alguna esperanza son la ejecución pasiva (comisión 2,2–3,4 pb, a cambio
de selección adversa y de no llenarse) y la salida (la reversión ya aporta +0,5 pb en T5).

## 2. Iteración 1: filtro de entrada (v1), método directo con información completa

Datos: `runs/dataset/dev_events.npz` (1 018 207 eventos, 22 rasgos: los 16 de xover orientados en la dirección de la
señal, estadístico de la señal con signo y en valor absoluto, reloj de sesión, indicador de base). Brazos: abstenerse
o ejecutar con salida a mercado a H ∈ {1, 2, 5, 10, 30, 60, 120, 300, 600} s, con o sin la salida por reversión de
la base (18 brazos). Aprendices (`src/bandit.py`), CV purgada por días (5 pliegues, embargo 1 día), emulación
secuencial, margen m: se ejecuta el brazo con mayor neto previsto si supera m.

| Aprendiz (T3+T4+T5 en una estrategia) | Neto VIP9 pb/ventana [IC 95 %] | Sin comisión | Operaciones/ventana |
|---|---|---|---|
| Nunca operar | 0 | 0 | 0 |
| Base sin filtrar (3 señales) | −18 194 [−19 470; −16 746] | +843 | 4 140 |
| Umbral en \|estadístico\| (cuantil elegido en entrenamiento), salida base | −132 [−167; −101] | +11 | 31 |
| Ridge por brazo, m = 0 | −0,6 [−5,2; +3,8] | +2,3 | 0,6 |
| Ridge por brazo, m = 2 | +2,2 [−1,0; +6,6] | +3,3 | 0,2 |
| GBDT por brazo (T3+T4), m = 0 | −39,8 [−57,8; −23,7] | −0,9 | 8,5 |
| GBDT por brazo (T3+T4), m = 2 | −20,5 [−32,8; −10,2] | −2,7 | 3,9 |

Lectura:

- El método directo lineal aprende, correctamente, a **abstenerse casi siempre**: el neto previsto rara vez supera la
  comisión. Su resultado es indistinguible de 0.
- El GBDT por brazo **pierde**: elige casi siempre los brazos de 600 s, cuyas predicciones son las más ruidosas (sd 16
  pb), y sufre la maldición del optimizador (elegir el máximo de 18 estimaciones ruidosas sesga al alza el neto
  previsto). El margen reduce la pérdida pero no la elimina; el bruto realizado de lo elegido es ≈ 0.
- El umbral clásico sobre la fuerza de la señal reduce la pérdida en dos órdenes de magnitud, pero sigue perdiendo:
  cada operación conserva ≈ 0,3 pb de bruto frente a 4,6 pb de comisión.
- Coincide con el hallazgo independiente de track0 (LightGBM, cola del 0,1 %: ≈ 1 pb de bruto, P(bruto > 4,6) ≤ 5 %).

**Resultado nulo de la iteración 1:** un filtro de entrada con las salidas de la base y ejecución a mercado está
acotado en ≈ 0 pb a VIP9; su mejor política es no operar. Se documenta y se pasa al espacio de acción v2.

## 3. Iteración 2 (en curso): ejecución pasiva y salidas aprendidas (v2)

Hipótesis: con entrada pasiva (maker, 1,1 pb) y salida pasiva o a mercado, la comisión baja a 2,2–3,4 pb; si la
selección adversa y el riesgo de no llenarse no destruyen el bruto, puede existir un subconjunto de eventos con neto
positivo. En R2 la cola se modela (posición en cola por cantidad mostrada, asignación de cancelaciones k = 2); en R3
la casa el motor del simulador: es donde más puede diferir la transferencia.

Plan:

1. Etiquetas contrafactuales de ejecución pasiva con una sonda en R2 (`src/probe_passive.py`): por evento, una orden
   post-only en el toque con TTL 10 s (de ella se derivan los TTL ≤ 10 s) y sondas de salida pasiva (TTL 5 s, luego
   mercado) a H ∈ {1, 5, 30, 60} s desde el primer llenado y, para la rama de entrada a mercado, a H ∈ {1, 5, 30} s.
2. Mapa de ventaja de los brazos v2 (tasa de llenado, selección adversa = bruto condicionado a llenarse, neto por
   tabla).
3. Aprendices: método directo con pesimismo (cota inferior) sobre el conjunto de brazos v2; IQL/CQL sobre el MDP por
   evento como ablación; selección de la política por la cota inferior bootstrap por días.
4. Reproducción real en R2 (`devreplay`) en el piloto y sesiones R3 en un subconjunto de ventanas de desarrollo;
   pregunta de transferencia R2 ↔ R3 (entrenar con registros de R3 frente a R2).

### 3.1 Sonda de ejecución pasiva y validación

`src/probe_passive.py` posta, por cada evento del arnés (mismos eventos: 1 018 007), una orden post-only en el toque
del lado de la señal con TTL 10 s y sondas de salida pasiva (TTL 5 s) a H ∈ {1, 5, 30, 60} s desde el primer
llenado (rama pasiva) y a H ∈ {1, 5, 30} s desde el evento (rama de entrada a mercado), con el ejecutor real de
xover (reglas R2: cola por cantidad mostrada, asignación de cancelaciones k = 2, latencia 2 ms; y reglas R1: toque).
Las sondas no interactúan (mercado no reactivo; ninguna orden a mercado en la sonda, así que ni el agotamiento de
niveles ni el propagador de R2 se activan). Coste: 20 s por ventana.

- Concordancia con `mlfcommon.passive.sim_passive` (columnas `pe_R2_*` del arnés) en 5 ventanas: primer llenado
  99,6 % (sí/no e instante a 100 ms), llenado completo 96,4 % (la sonda guarda hasta 8 llenados parciales y por eso
  es algo más conservadora).
- Tasa de llenado de la entrada pasiva en 5 s: R1 69–74 %, R2 11–23 % (T3 13 %, T4 24 %, T5 11 %); en 1 s en R2:
  2–10 %. La cola propia en el toque tiene una mediana de 5–9 BTC frente a un clip de 0,1 BTC: la señal dispara
  precisamente cuando la cola de nuestro lado está llena.

### 3.2 Mapa de ventaja v2 (reglas R2; media por evento ofrecido, pb del nocional del clip; `runs/analysis/v2_edge.json`)

| Brazo (entrada–salida, H s) | T3 bruto | T3 neto VIP9 | T4 bruto | T4 neto VIP9 | T5 bruto | T5 neto VIP9 | T5 neto lp_rebate |
|---|---|---|---|---|---|---|---|
| M–M5 (base T3) | +0,49 | −4,11 | +0,33 | −4,27 | +0,48 | −4,12 | −4,12 |
| M–Mrev1 (base T4/T5) | +0,17 | −4,43 | +0,07 | −4,53 | +0,19 | −4,41 | −4,41 |
| M–M30 | +0,78 | −3,82 | +0,48 | −4,13 | +0,79 | −3,81 | −3,81 |
| M–M60 | +0,80 | −3,80 | +0,48 | −4,12 | +0,84 | −3,76 | −3,76 |
| M–P5 (salida pasiva) | +0,26 | −3,83 | +0,04 | −4,12 | +0,26 | −3,84 | −3,05 |
| M–P30 | +0,49 | −3,75 | +0,16 | −4,06 | +0,50 | −3,71 | −3,10 |
| P1–M5 (entrada pasiva TTL 1 s) | −0,04 | −0,14 | −0,10 | −0,40 | −0,03 | −0,09 | −0,05 |
| P5–M30 | −0,17 | −0,53 | −0,25 | −0,92 | −0,13 | −0,45 | −0,27 |
| P5–P5 | −0,20 | −0,51 | −0,33 | −0,90 | −0,17 | −0,44 | −0,19 |
| P10–M60 | −0,26 | −0,84 | −0,36 | −1,28 | −0,22 | −0,77 | −0,47 |
| P10–P60 | −0,35 | −0,85 | −0,47 | −1,27 | −0,30 | −0,77 | −0,33 |

- **Entrada a mercado:** el bruto se satura en 0,8–0,9 pb (T3, T5) y 0,5 pb (T4) a partir de 30 s; el neto a VIP9
  es −3,7 a −4,5 pb por evento en todos los brazos. Sin comisión todos son positivos (+0,1 a +0,9).
- **Salida pasiva:** devuelve 0,3–0,5 pb de bruto (se llena cuando el precio va a favor y el resto pasa a mercado a
  peor precio) y ahorra 1,2 pb × fracción llenada (≈ 40–50 %): neutra a VIP9, algo mejor con rebate.
- **Entrada pasiva:** bruto **negativo condicionado al llenado** en los tres casos (−0,7 a −2,2 pb por operación
  llenada): la orden se llena cuando el desequilibrio se da la vuelta y el precio va en contra. Negativo incluso sin
  comisión. Coincide con track0 («siempre pasiva» en T3 pierde ≈ 50 pb/ventana a VIP9).
- Ningún brazo tiene esperanza positiva a VIP9. La pregunta pasa a ser si existen bolsas condicionales (rasgos) con
  neto esperado > 0; es lo que prueban los aprendices (§3.3).

### 3.3 Aprendices v2 (CV purgada por días; `runs/analysis/v2_*.json`)

Ridge por brazo (45 brazos, incluidos los no desplegables de 120–600 s), entrenado con etiquetas R2, T3+T4+T5:

| m | Neto VIP9 pb/ventana [IC] (etiquetas R2) | Evaluado con etiquetas R1 | Operaciones/ventana | Brazos elegidos |
|---|---|---|---|---|
| 0 | −10,4 [−17,2; −3,8] | −8,0 [−14,6; −1,5] | 4,2 | M–M600 (70 %), P1–M60, P1–P60… |
| 0,5 | −5,3 [−11,9; +1,2] | −4,8 [−11,1; +1,5] | 1,7 | M–M600, P1–P60 |

El método directo vuelve a elegir los horizontes largos (predicciones más ruidosas) y pierde poco porque opera poco.
Los brazos de 120–600 s no son desplegables (HOLD_SET del arnés llega a 60 s): se repite con los brazos
desplegables (§3.4).

**Transferencia entre reglas de llenado (ridge, 45 brazos, evaluación cruzada sobre los mismos eventos):**

| Entrenado con | m | Neto VIP9 con sus etiquetas | Neto VIP9 con las otras etiquetas | Op./ventana (propias → otras) | Brazos más elegidos |
|---|---|---|---|---|---|
| R2 (cola) | 0 | −60,5 [−70,6; −50,2] | **−670,7** [−736,5; −602,6] (R1) | 13,6 → 294,8 | P1–P60, P1–P1, P1–M60 (pasivas TTL 1 s) |
| R2 (cola) | 0,5 | −5,1 [−11,7; +1,5] | −9,6 [−16,3; −3,0] | 1,8 → 4,5 | M–M600, P1–P60 |
| R2 (cola) | 1 | −5,1 [−11,1; +0,5] | −5,4 [−11,7; +0,5] | 1,3 → 1,4 | M–M600 |
| R1 (toque) | 0 | −10,4 [−17,2; −3,8] | −8,0 [−14,6; −1,5] (R2) | 4,2 → 2,2 | M–M600, P1–P60 |
| R1 (toque) | 0,5 | −5,3 [−11,9; +1,2] | −4,8 [−11,1; +1,5] | 1,7 → 1,6 | M–M600 |

GBDT (T3+T4, brazos desplegables), entrenado con R2: m = 0 → −9,8 propias / **−112,7** con etiquetas R1 (2,8 → 42,8
operaciones; brazos P1–M5, P5–M30…); m ≥ 0,5 → ≈ 0 operaciones.

Lectura:

- **Asimetría de la transferencia.** Con etiquetas R2 el aprendiz descubre que una orden pasiva con TTL 1 s casi
  nunca se llena (2–10 %) y, cuando lo hace, pierde poco: es un «billete de lotería» casi gratis, así que lo compra
  en masa (13,6 operaciones/ventana a m = 0; 180 k decisiones P1–P60). Donde las órdenes pasivas sí se llenan (R1,
  74 %) ese mismo filtro paga 295 idas y vueltas por ventana y pierde 671 pb. Es el sobreajuste al modelo de cola del
  simulador que anticipaban Nigmatulin et al. y Noble et al. (LITERATURA.md §6), reproducido entre dos modelos de
  llenado de la misma cinta. El aprendiz entrenado con R1 ve los llenados y su selección adversa, y transfiere a R2
  casi sin cambio (−10 → −8).
- **Con un margen ≥ 0,5 pb todos los aprendices convergen a abstenerse** (1–2 operaciones/ventana, neto ≈ −5 pb, IC
  que incluye 0) y la transferencia deja de importar porque apenas se opera.
- Los brazos de 120–600 s no son desplegables (HOLD_SET ≤ 60 s); §3.4 repite el análisis con los desplegables.

### 3.4 Brazos desplegables (H ≤ 60 s): ridge por brazo, evaluación cruzada (T3+T4+T5 agregados por ventana)

| Entrenado con | m (pb) | Neto VIP9, etiquetas propias [IC] | Op./ventana | Neto VIP9, otras etiquetas [IC] | Op./ventana | Brazos más elegidos |
|---|---|---|---|---|---|---|
| R2 | 0 | −55,6 [−65,5; −46,2] | 12,6 | **−675,5** [−742; −606] (R1) | 297,5 | P1–P60, P1–P1, P1–M60, P1–M1 |
| R2 | 0,25 | −4,8 [−8,0; −1,8] | 1,6 | −42,5 [−52,1; −33,3] | 23,5 | P1–P60, P5–P60 |
| R2 | 0,5 | **+0,1 [−1,9; +2,2]** | 0,65 | −6,0 [−10,4; −2,0] | 3,9 | P1–P60, P1–M60, P5–P60, P5–M5 |
| R2 | 1 | −0,4 [−2,6; +1,9] | 0,23 | −1,7 [−5,0; +1,3] | 0,6 | P5–M5, P1–P60 |
| R2 | 2 | −0,1 [−0,9; +0,5] | 0,04 | −0,1 | 0,0 | — |
| R1 | 0 | −6,4 [−10,7; −2,3] | 3,2 | −3,3 [−6,8; +0,0] (R2) | 0,9 | P1–P60, P1–P30, P5–P60 |
| R1 | 0,25 | −2,6 [−6,1; +0,8] | 1,05 | −1,7 [−4,7; +1,3] | 0,54 | P1–P60 |
| R1 | 0,5 | −1,7 [−4,7; +1,3] | 0,51 | −1,3 [−4,1; +1,5] | 0,33 | P1–P60 |
| R1 | 1 | −1,0 [−3,5; +1,4] | 0,19 | −1,1 [−3,5; +1,3] | 0,15 | P1–P60, P5–P60 |

Sin comisión, la política R2 con m = 0,5 da +2,0 pb/ventana; con lp_rebate +1,3. Lectura:

- Restringido a lo desplegable, el método directo con margen 0,5 pb es la **mejor política activa**: opera 0,65
  veces por ventana (casi siempre entrada pasiva TTL 1 s y salida pasiva a 60 s) y su neto es indistinguible de 0
  (+0,1 pb, IC [−1,9; +2,2]). Es el resultado nulo en su forma más favorable: ni siquiera la cola más extrema de las
  predicciones compensa la comisión.
- La asimetría de transferencia se mantiene: la misma política evaluada con llenados de toque (R1) pierde 6 pb
  (3,9 operaciones, de las que la mayoría son llenados adversos). La política entrenada con R1 es más selectiva (ve
  los llenados adversos) y transfiere a R2 casi sin pérdida.
- Los IC por días son anchos respecto al efecto: en 97 ventanas el método no distingue +0,1 de −2 pb/ventana. La
  evaluación oficial (83 ventanas) tampoco lo hará; por eso H3 es de no inferioridad (PREREG §3).

### 3.5 Resultado por base con imputación por la media (números finales de la CV; `runs/analysis/v2d_ridge_R2_<B>.json`)

Los rasgos ausentes (VPIN sin 50 cubos, retardos de 15 min, perp) afectan al 30–40 % de los eventos; se imputan con
la media de entrenamiento (0 estandarizado) en el ajuste, en la CV y en `filter.py`. Ridge por brazo, brazos
desplegables, entrenado con etiquetas R2; evaluación cruzada con etiquetas R1.

| Base | m (pb) | Decisiones/eventos | Op./ventana | Neto VIP9 R2 [IC 95 %] | Sin comisión | Neto con llenados R1 [IC] | Op./ventana (R1) |
|---|---|---|---|---|---|---|---|
| T3 | 0 | 54,0 % | 2,40 | −11,0 [−14,6; −7,9] | −4,4 | −127,5 [−147; −108] | 66,9 |
| T3 | 0,5 | 0,7 % | 0,26 | −1,6 [−2,7; −0,7] | −0,9 | −2,9 [−4,6; −1,4] | 1,4 |
| T3 | 1 | 0,08 % | 0,12 | −0,5 [−1,1; −0,0] | −0,1 | −0,7 [−1,3; −0,1] | 0,2 |
| T3 | **2** | 0,02 % | 0,05 | **−0,3 [−0,8; +0,0]** | −0,1 | −0,3 [−0,8; +0,0] | 0,05 |
| T4 | 0 | 38,0 % | 6,71 | −30,5 [−37,0; −24,0] | −11,5 | −249,0 [−270; −228] | 110,3 |
| T4 | 0,5 | 1,6 % | 1,21 | −3,1 [−6,6; +0,6] | +0,3 | −13,2 [−19,4; −7,1] | 5,4 |
| T4 | 1 | 0,2 % | 0,41 | +0,0 [−3,9; +4,2] | +1,2 | −0,9 [−4,6; +3,5] | 0,7 |
| T4 | **2** | 0,02 % | 0,09 | **+0,3 [−1,0; +1,7]** | +0,7 | +0,3 [−1,1; +1,8] | 0,1 |
| T5 | 0 | 38,8 % | 8,95 | −39,8 [−46,7; −33,5] | −14,2 | **−565,6 [−629; −496]** | 247,1 |
| T5 | 0,25 | 0,2 % | 0,14 | −0,8 [−1,5; −0,3] | −0,4 | −5,2 [−8,9; −2,1] | 2,6 |
| T5 | 0,5 | 0,03 % | 0,01 | −0,03 [−0,08; 0,00] | +0,02 | −1,4 [−3,7; −0,1] | 0,5 |
| T5 | **2** | 0 | 0 | **0 [0; 0]** | 0 | 0 | 0 |

**Regla preregistrada del margen** (fijada antes de la evaluación): por base, el m ∈ {0,25; 0,5; 1; 2} con mayor cota
inferior del IC 95 % bootstrap por días del neto VIP9 en la CV. Resultado: m = 2 en T3, T4 y T5, es decir, la
política aprendida se abstiene casi siempre (T3: 0,05 operaciones/ventana; T4: 0,09; T5: ninguna en 97 ventanas).
La cota inferior de «nunca operar» (0) es mayor que la de cualquier política aprendida: el filtro aprendido es, en el
mejor de los casos, equivalente a abstenerse.

**Sondas de transferencia (m = 0, solo T5):** t2_T5_x (etiquetas R2) y t2_T5_r1 (etiquetas R1). Predicción: la
primera pierde mucho más donde las órdenes pasivas se llenan (R1: −566 frente a −40 en R2; R3 según su motor de
casamiento, medido en desarrollo en §4); la segunda transfiere con poca pérdida.

## 4. Comprobaciones de desarrollo con los ejecutores reales

### 4.1 Reproducción real en R1 y R2 (`mlfcommon.devreplay`, 10 ventanas del piloto, envoltorio oficial MLF)

Media de neto por ventana (pb del nocional del clip); la base sin filtrar como referencia (`runs/dev/pilot10/`).

| Entrada | R1 VIP9 | R1 sin comisión | R1 lp_rebate | R2 VIP9 | R2 sin comisión | R2 lp_rebate | Aceptación | Llenado pasivo R1 / R2 |
|---|---|---|---|---|---|---|---|---|
| T3 sin filtrar | −1 278 | +185 | −1 278 | −1 302 | +162 | −1 302 | — | — |
| T4 sin filtrar | −4 152 | +129 | −4 152 | −4 213 | +68 | −4 213 | — | — |
| T5 sin filtrar | −22 180 | +1 390 | −22 180 | −22 484 | +1 086 | −22 484 | — | — |
| t2_T3 (m = 2) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | — |
| t2_T4 (m = 2) | +0,7 | +1,5 | +0,9 | +0,7 | +1,5 | +0,9 | 0,1 % | 0,33 / 0,33 |
| t2_T5 (m = 2) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | — |
| t2_T5_x (R2, m = 0) | **−716** | +145 | +166 | **−42** | −12 | −20 | 27 % / 39 % | **0,48 / 0,006** |
| t2_T5_r1 (R1, m = 0) | −2,3 | +2,9 | +1,9 | −3,3 | −0,2 | −1,0 | ≈ 0 | 0,41 / 0,10 |

- Las predicciones de la CV con etiquetas contrafactuales se cumplen con el ejecutor real: t2_T5_x −566 → −716 en R1
  y −40 → −42 en R2; t2_T5_r1 −2,0 → −2,3 y −1,6 → −3,3. Las etiquetas de la sonda (ejecutor de xover) y la
  máquina `ManagedTrade` del arnés son coherentes.
- En R1 el llenado al toque convierte la política «pasiva barata» en un creador de mercado involuntario: 617
  llenados por ventana, bruto positivo (+145 sin comisión, +166 con rebate) pero −716 a VIP9. Es el mismo artefacto
  del llenado al toque que infló a los creadores de mercado en R1 en el estudio 1 (RESULTS §4).
- Las políticas principales operan 0–0,4 veces por ventana: su resultado oficial será ≈ 0 por construcción.

### 4.2 Sesiones R3 de desarrollo (envoltorio oficial MLF, `src/r3_mlf.py`; `runs/r3_dev/`)

| Ventana | Entrada | Min | Eventos | Entradas pasivas | Llenado pasivo | Llenados | Bruto | Neto VIP9 | Sin comisión | lp_rebate |
|---|---|---|---|---|---|---|---|---|---|---|
| 20261006T12Z | t2_T5_x | 30 | 4 172 | 832 | 0,003 | 29 | +17,6 | +9,9 | +17,6 | +15,8 |
| 20261006T12Z | t2_T5_r1 | 22 | 4 538 | 57 | 0,018 | 2 | +12,4 | +9,0 | +12,4 | +10,9 |

- **R3 llena las órdenes pasivas en el toque menos aún que la cola de R2** (0,3 % frente a 0,6 % en R2 y 48 % en R1
  para la misma política). El motor de casamiento del simulador, con su población de agentes, casi nunca negocia a
  través de nuestra posición en cola dentro del TTL de 1 s. La política «pasiva barata» aprendida con R2 es, por
  tanto, casi gratis también en R3 (+9,9 pb en esta ventana por 29 llenados afortunados; esperanza ≈ 0).
- Consecuencia para la transferencia: el castigo a esa política viene del modelo de toque de R1, no del simulador de
  agentes. En lo que a llenados pasivos se refiere, R3 ≈ R2 ≪ R1. La predicción preregistrada de H4(b) se fija en
  consecuencia (no se cumple).
- Los eventos por ventana bajan de ≈ 10 400 (R2, base sin filtrar) a ≈ 4 200–4 500 porque cada orden pasiva viva
  bloquea la base durante su TTL.
- Sesiones pendientes al congelar (se añaden aquí al terminar, sin efecto sobre lo congelado): t2_T5 en 20261006T12Z y
  las tres entradas en 20261010T06Z y 20261014T18Z.

## 5. Lo aprendido (síntesis; se completa con la evaluación oficial en RESULTS.md)

1. **El problema no es de aprendizaje sino de economía.** El bruto de T3/T4/T5 se satura en 0,5–1,4 pb por operación
   en cualquier horizonte y con cualquier regla de salida; la comisión mínima de ida y vuelta (maker/maker, VIP9) es
   2,2 pb y la de las entradas a mercado 4,6. Un oráculo con los horizontes base no llega a 10 pb/ventana. Ningún
   contexto observable (37 rasgos) desplaza la esperanza condicional hasta la comisión: la cola más extrema de las
   predicciones queda en ≈ 1–2 pb. La política óptima es abstenerse. Coincide con track0.
2. **Las entradas pasivas en el lado de la señal son selección adversa pura.** Se llenan poco (R2: 11–23 % en 5 s,
   2–10 % en 1 s) porque la señal dispara con la cola propia llena (mediana 5–9 BTC frente a 0,1 BTC de clip), y
   cuando se llenan el precio ya se ha dado la vuelta: bruto −0,7 a −2,2 pb por operación llenada, negativo incluso
   sin comisión. La salida pasiva ahorra comisión pero devuelve 0,3–0,5 pb de bruto: neutra.
3. **El entorno de entrenamiento importa más que el aprendiz (transferencia).** Con el modelo de cola de R2 el
   aprendiz descubre un «billete de lotería»: una orden pasiva con TTL 1 s casi nunca se llena y, cuando se llena,
   pierde poco en media, así que la posta en el 39 % de los eventos. Con llenados de toque (R1) la misma política
   paga 250–300 idas y vueltas por ventana y pierde 566–716 pb/ventana (etiquetas y reproducción real). El aprendiz
   entrenado con llenados de toque ve la selección adversa y transfiere con pérdidas de ≈ 1 pb. Es la versión concreta
   del aviso de la literatura (Nigmatulin et al.; Noble, Rosenbaum y Souilmi): un simulador que fija mal la
   probabilidad de llenado produce políticas óptimas en el simulador y erróneas fuera. La evaluación oficial dirá en
   qué punto entre R2 y R1 cae el motor de casamiento de R3.
4. **Metodología que funcionó.** (i) Información completa en R1/R2: valorar todas las alternativas desde la cinta con el
   ejecutor real (sondas), sin corrección por propensión; validado contra el piloto (ρ 0,99) y contra el simulador del
   arnés (99,6 %). (ii) Método directo lineal con margen y selección por cota inferior bootstrap por días: transparente,
   determinista, 40 µs por decisión. (iii) Emulación secuencial de la cadencia real antes de cualquier reproducción.
   (iv) Evaluación cruzada entre reglas de llenado como prueba de robustez barata antes de gastar R3.
5. **Lo que no funcionó.** GBDT por brazo con 18–45 brazos: maldición del optimizador en los horizontes largos (elige
   el brazo cuya predicción tiene más ruido) y pérdidas de 15–40 pb/ventana; los brazos de 120–600 s no son
   desplegables además. El umbral clásico sobre la fuerza de la señal reduce la pérdida dos órdenes de magnitud pero
   sigue perdiendo. Las sondas de PnL positivo «oráculo» por evento (máximo sobre brazos) no sirven: son mirada al
   futuro.
6. **RL secuencial (IQL/CQL/DT) y salida por modelo: no ejecutados, con razón.** Si todos los brazos tienen esperanza
   negativa, la política óptima del MDP por eventos es abstenerse y el coste de oportunidad de bloquear la base es
   ≤ 0: un método secuencial solo puede reducir la actividad. Una salida aprendida paso a paso no puede cerrar un
   hueco de 3–4 pb cuando el bruto se satura en ≈ 1 pb. Se deja constancia como ablación justificada, no como
   omisión.
7. **Semillas.** El aprendiz final es determinista (ridge); la única aleatoriedad está en las semillas de R3, fijadas
   por el arnés por ventana. El GBDT (semilla fija) se descartó por los motivos anteriores, no por varianza.
8. **GPU.** Innecesaria: 1 M eventos × 37 rasgos × 30 brazos se ajustan en segundos; los rollouts (R2, R3) son CPU.
