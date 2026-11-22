# Diseño de track3-discovery: descubrimiento automático de filtros de señal

Documento vivo: cada iteración se añade al §9 con fecha, resultado y lo aprendido (incluidos los fracasos).

## 1. Problema

Las señales T3 (OFI L1, z > 4, H = 5 s), T4 (adelanto perp→spot, k = 5, H = 1 s, salida al cambiar de signo g) y
T5 (desequilibrio L1 θ = 0,8 con spread de 1 tick, H = 1 s, salida al cambiar de signo imb1) tienen ventaja bruta y
pierden con VIP9 porque operan demasiado. Cifras del piloto (6–15 oct, R2, datos de desarrollo permitidos):

| Señal | PnL bruta/ventana | ida y vuelta/ventana (≈) | bruta por ida y vuelta | neta VIP9/ventana |
|---|---|---|---|---|
| T3 | +146 bp | 300 | 0,49 bp | −1 237 bp |
| T4 | +64 bp | 925 | 0,07 bp | −4 196 bp |
| T5 | +1 020 bp | 5 090 | 0,20 bp | −22 382 bp |

Una ida y vuelta cuesta 4,6 bp con VIP9 (2 × 2,3 bp; el spread de BTCUSDT, 1 tick = 0,01 USDT ≈ 0,001 bp, es
despreciable). La volatilidad típica es ≈ 1 bp/√s, así que a H = 1–5 s la ventaja media está uno o dos órdenes de
magnitud por debajo del coste. **Un filtro solo puede ser rentable si aísla un subconjunto pequeño de señales con
ventaja condicional ≥ 5 bp**, lo que exige condiciones de régimen (ráfagas de volatilidad, libro fino) además de
confirmación direccional. El resultado honesto puede ser «ningún filtro es rentable neto, pero estos mecanismos
concentran la ventaja»; ese conocimiento también es un entregable.

## 2. Objeto que se busca: programas-filtro

Un filtro es una función determinista `f(señal, rasgos, contexto L1, estado propio) → tamaño ∈ {0, 1}` (y, si el
arnés lo permite, `{0, 0,5, 1, 2}` clips). Se expresa en una **gramática tipada**:

```
Filtro   := Regla
Regla    := Pred | AND(Regla, Regla) | OR(Regla, Regla) | NOT(Pred)        (profundidad ≤ 3, ≤ 4 predicados)
Pred     := Rasgo OP Umbral                       -- umbral = cuantil {5,10,20,...,95} del rasgo en desarrollo
          | d·Rasgo OP Umbral                     -- rasgo alineado con la dirección de la señal (confirmación)
          | Régimen
Régimen  := spread == 1 | spread ≥ 2 | vol_rel > q | cola_min_rel < q | edad_señal == 0 | t_desde_última > q
```

Rasgos: los 16 del `VECTOR` de xover (imb1, imb5, micro_bp, ofi_z1, ofi_z5, ti5, ti30, ti300, ret1, ret10, ret60,
ret300, gap03, gap1, vol, spread) más contexto del `FeatureState`/L1 disponible en el instante de decisión: ofi_z0.5,
ti1, vol_win (volumen negociado 1/5/30 s), vpin, perp_ret/spot_ret a 0,3–2 s, aq_med10/bq_med10, bq/aq y sus
cocientes, profundidad a 5 niveles, y estado propio del filtro (edad de la señal = pasos consecutivos con la señal
activa; tiempo desde la última ejecución). Todo es computable idénticamente en R1, R2 y R3 (solo usa `Obs` y
`FeatureState`).

Los rasgos de régimen «relativos» (vol_rel = vol / mediana de vol en los últimos 30 min; cola_min_rel = min(bq, aq)
/ mediana 10 s) se calculan dentro del filtro con ventanas móviles propias: evitan umbrales absolutos que no
transfieren entre entornos (R3 tiene menos agrupación de flujo que la cinta real, RESULTS §3).

Complejidad C = número de predicados + número de combinadores.

## 3. Datos de desarrollo

- Ventanas: 97 de calibración + piloto (21 sep – 15 oct), tokens ≤ 20261015T18Z. **Nunca** ≥ 20261016.
- Conjunto oficial: el que entregue el arnés de track0 (`common/HARNESS.md`), con rasgos y etiquetas (triple barrera
  y PnL neta VIP9) en R2.
- Conjunto propio provisional (mientras no hay arnés, y después como comprobación cruzada): **señales potenciales**
  («would-be»): cada paso de decisión en que `signal(obs) ≠ 0` para la tomadora, esté o no ocupada, con el vector de
  rasgos y una etiqueta de ida y vuelta virtual: entrada al toque del libro del paso (R2 con 0,1 BTC ≈ toque), salida
  a H o antes por `exit_now`, menos 4,6 bp. Motivo: un filtro que se abstiene libera a la estrategia, que verá
  señales que la corrida sin filtro nunca vio; etiquetar solo las entradas realizadas sesga el conjunto. La
  aproximación «suma de etiquetas de las señales ejecutadas ≈ PnL del filtro» vale cuando el filtro ejecuta pocas
  señales (sin solapes); las candidatas finales se verifican con la estrategia real en R2 sobre las 97 ventanas.

## 4. Fitness y objetivo por capas

Fitness de búsqueda (sobre las ventanas de entrenamiento del pliegue):

    F(r) = media_v[PnL_v(r)] − 1·EE_v[PnL_v(r)] − λ·C(r)

donde PnL_v es la PnL neta VIP9 por ventana (bp del nocional del clip) de las señales que r ejecuta, EE el error
estándar entre ventanas y λ = 2 bp por unidad de complejidad (una regla más compleja debe aportar ≥ 2 bp/ventana
por predicado). La cota inferior penaliza reglas cuya PnL viene de una o dos ventanas. El filtro «abstenerse siempre»
tiene F = 0: toda regla útil debe superar 0, y la señal sin filtrar está en −1 237 / −4 196 / −22 382.

Capas (idea de GoAnt): la fitness guía la búsqueda; la **rotación** (señales ejecutadas por ventana) y la complejidad
son descriptores del archivo MAP-Elites, no objetivos; la validación posterior usa PnL fuera de pliegue, PBO y DSR.

## 5. Búsqueda

1. **Enumeración exhaustiva** de reglas de 1 predicado (≈ 40 rasgos × 19 cuantiles × 2 sentidos × {alineado, no}) y
   de las conjunciones de 2 predicados de régimen × confirmación más plausibles: línea base, barata e interpretable.
2. **PG tipada con archivo MAP-Elites**: población 300, 60 generaciones, descriptores (log de señales ejecutadas por
   ventana en 8 celdas × complejidad 1–7), inicialización ramped half-and-half, cruce de subárboles, mutación de
   umbral (±1 cuantil), de rasgo y de operador, selección ε-lexicase sobre ventanas (cada «caso» es una ventana).
   Varias semillas de búsqueda; presupuesto total declarado (≈ 2·10⁴–10⁵ evaluaciones por señal).
3. **Registro completo**: cada evaluación guarda la regla (texto canónico), C, el vector de PnL por ventana (97
   float32), el número de señales ejecutadas por ventana y el pliegue. Es la matriz pruebas × ventanas que exige la
   CSCV. Las reglas duplicadas (misma forma canónica) se cuentan una vez.
4. **Validación cruzada purgada**: 5 pliegues por bloques de días contiguos (≈ 5 días) con embargo de 1 día a cada
   lado del bloque de prueba. La búsqueda corre en los pliegues de entrenamiento; la PnL fuera de pliegue de la
   regla ganadora de cada pliegue estima la generalización **del procedimiento**. La selección final (≤ 3 filtros)
   usa las 97 ventanas y se declara en-muestra.
5. **PBO** por CSCV (S = 16 bloques de ventanas contiguas) sobre toda la matriz registrada; **DSR** con N efectivo
   = número de agrupaciones (clustering jerárquico de las correlaciones entre pruebas, corte a ρ = 0,7) y V = varianza
   de los SR de las agrupaciones; se informa también con N = número total de pruebas (cota conservadora).

## 6. Hipótesis de mecanismo (fijadas antes de mirar la búsqueda)

Se prueban como reglas explícitas, además de la búsqueda ciega; cada una compara la ventaja bruta condicional por
ida y vuelta (markout a la salida) entre el grupo y su complemento, con bootstrap por días y Romano–Wolf dentro de
la familia:

- **M1 (OFI y profundidad, CKS 2014):** la ventaja de T3 se concentra con spread = 1 tick y cola fina en el lado
  que la señal consume (aq para compras, bq para ventas) por debajo de su mediana de 10 s.
- **M2 (ráfagas de volatilidad, Huth–Abergel):** la ventaja de T4 se concentra cuando vol_rel > p80 (ráfaga) y el
  adelanto del perp es grande en bp absolutos (|gap03| alto).
- **M3 (tick grande, Gould–Bonart):** la ventaja de T5 se concentra cuando la cola del lado contrario es fina
  (cola_min_rel < p20) y el flujo reciente confirma (d·ti1 > 0).
- **M4 (confirmación cruzada):** cualquiera de las tres señales mejora cuando la pata que no la genera confirma
  (para T3/T5: d·gap03 > 0; para T4: d·ofi_z1 > 0 o d·imb1 > 0).
- **M5 (novedad):** la primera señal de un episodio (edad 0) y las señales tras un periodo largo sin señal valen
  más que las repetidas; las señales repetidas dentro de 1 s son «rancias».
- **M6 (régimen de volumen):** la ventaja por ida y vuelta crece con el volumen negociado reciente (vol_win 5 s
  alto) porque el flujo informado llega agrupado (relación con VPIN de T2).

Criterio: un mecanismo «sobrevive» si (a) la diferencia condicional en desarrollo es significativa con Romano–Wolf
(α = 0,05, familia M1–M6 × 3 señales donde aplique) y (b) conserva el signo en la evaluación oficial (83 ventanas).

## 7. Congelación y evaluación

- ≤ 3 filtros finales elegidos solo con desarrollo, cada uno con su PnL fuera de pliegue, PBO y DSR adjuntos.
- `PREREG.md`: programas exactos, artefactos con sha256, hipótesis (H-F1: el filtro bate a la señal sin filtrar y a
  track0 en neto VIP9 en R3; H-F2: concordancia de rankings R2/R3 de los filtros; M1–M6), control de multiplicidad y
  criterios de éxito. `FROZEN` = sha256 de PREREG.md.
- Evaluación oficial por el arnés (83 ventanas, 16 oct – 7 nov, R1/R2/R3sh/R3, 4 comisiones). `RESULTS.md` con IC.

## 8. Recursos

- CPU: 1 hilo por trabajo, ≤ 2 trabajos simultáneos por `cpu.sh`. La evaluación de una regla es una máscara booleana
  sobre la matriz de eventos más una suma por ventana: decenas de ms para 10⁶ eventos; 10⁵ evaluaciones ≈ 1–2 h.
- **GPU (ofrecida por el autor el 15 nov): no se solicita por ahora.** El cuello de botella no es el cómputo
  sino la multiplicidad estadística: cada evaluación adicional sube E[max SR] y endurece el DSR. Se reconsiderará
  solo si el conjunto de señales potenciales de T5 (decenas de millones de pasos) hiciera inviable la evaluación en
  CPU sin submuestrear, o si se añadiera un guía aprendido para la búsqueda. Los filtros finales son reglas
  booleanas y corren en CPU dentro del bucle de la estrategia.
- Entorno Python: `.venv` propio con `--system-site-packages` sobre el de xover (numpy, scipy, scikit-learn).

## 9. Iteraciones

### I0 — 2026-11-15: contexto, literatura y diseño inicial

- Leídos CONTEXT.md, RESULTS.md/FIGURAS.md del estudio 1, ARCHITECTURE.md, pipeline.py, taker.py, ml.py, sdk/,
  replay.py, metrics.py, calib/extract.py, frozen.json, windows.json.
- Cifras de desarrollo (piloto, R2) en §1: la ventaja media por ida y vuelta es 10–60 veces menor que el coste.
- Literatura en `LITERATURA.md`; decisiones de diseño trazadas en su §7.
- Decidido: extraer un conjunto provisional de señales potenciales en las 97 ventanas de desarrollo (R2) para
  prototipar el buscador mientras no existe `common/READY`; sustituir/contrastar con el conjunto del arnés.

### I1 — 2026-11-15: arnés disponible, matriz de rasgos y primer colapso de la búsqueda

- El arnés de track0 (`common/mlfcommon`) define el evento como «base plana, fuera de bloqueo y señal activa» (tras una
  abstención la base espera 1 s), 31 rasgos, barras de contexto de 100 ms y etiquetas de operación virtual. Se adopta
  tal cual: el extractor propio del §3 queda descartado. Conjunto: 1 018 007 eventos (T3 37 132, T4 93 376, T5
  887 499) en 97 ventanas; P(neta VIP9 > 0 por evento) = 1,2 % / 0,1 % / 0,1 %.
- `t3d/features.py`: 19 rasgos derivados del contexto de 31 s (vol realizada 30 s/5 s y su cociente con la EWMA,
  rango, cambios de mid, volumen y operaciones 30 s, actividad del perp, base perp−spot, spread medio y fracción a
  1 tick, rachas de desequilibrio y de OFI por barra en la dirección de la señal, colas y profundidad del lado
  consumido/propio, segundos desde el evento anterior y desde el anterior de la misma dirección) + 22 alineados con la
  dirección. Total 70 rasgos en la gramática (29 del arnés sin t_s ni n_bars + 19 derivados + 22 alineados).
- Prueba `tests/test_online_offline.py`: el filtro en línea dentro de `MLF` (replay R2, 40 min) produce exactamente
  los mismos vectores que la ruta fuera de línea (diferencia máxima 0 en T3/T4/T5) y el evaluador numba reproduce
  `mlfcommon.cv.policy_pnl` (−822,92 bp, 191 aceptadas, idéntico).
- **Fracaso instructivo (corrida r1, fitness = cota inferior de la PnL neta por ventana − 2·C):** en los 5 pliegues
  de T3 y T4 la enumeración de las ~2 500 reglas de 1 predicado no encontró ninguna con cota inferior positiva y la
  mejor regla fue la vacía (`spread < 1`, fitness −2). Con el muro de coste (−4,6 bp por operación) el paisaje es
  monótono en el número de aceptadas: menos operaciones = menos pérdidas, y la búsqueda colapsa a abstenerse. Es la
  «trampa de ejecución» de GoAnt. Además, un error en la mutación «quitar condición» (hijo `None` cuando el mismo
  átomo aparece dos veces por subárboles compartidos) abortó la fase de PG; corregido.
- **Cambio (corrida r2):** fitness por capas = media neta por operación aceptada contraída hacia la media de la base
  (k = 100 pseudo-eventos) − 0,25·C; es neutra para la regla vacía y premia la ventaja por operación; la rotación
  queda como descriptor del archivo MAP-Elites y la cota inferior de la PnL neta por ventana se usa solo para
  validar las élites a posteriori.

### I2 — 2026-11-15: corrida r2 (fitness por capas), tope de la ejecución tomadora y extensión a acciones

**Resultado de r2 (solo entrada, orden de mercado; archivo MAP-Elites, corrida «all», ventanas de desarrollo):**

| Base | acc/ventana | bruta/op (bp) | neta VIP9/ventana | regla (forma canónica) |
|---|---|---|---|---|
| T3 | 161 | 0,96 | −585 | d_imb5 > 0,947 |
| T3 | 69 | 1,40 | −223 | depth_cons < 4 784 |
| T3 | 18,5 | 1,95 | −49 | d_imb5 > 0,9969 |
| T3 | 11 | 2,1–2,3 | −22 a −27 | d_imb5 > 0,9969 ∧ depth5_ask < 2 754 (y variantes con d_ret10) |
| T3 | 2 | 2,6–2,8 | −4 a −7 | d_imb5 > 0,995 ∧ d_ret60 > 10,6 |
| T4 | 191 | 0,84 | −719 | depth_cons < 10 170 |
| T4 | 48 | 1,53 | −147 | depth_cons < 2 097 |
| T4 | 13,5 | 1,81 | −38 | depth_cons < 2 097 ∧ d_ti5 > 0,92 |
| T4 | 3,4 | 2,1–2,2 | −8 | depth_cons < 2 097 ∧ d_ti5 > 0,98 ∧ d_ret1 > 0,47 |

- Fuera de pliegue la ventaja bruta por operación de la mejor regla se mantiene (T3: 1,6–2,3 bp frente a 1,8–2,1 en
  entrenamiento; T4: 1,0–1,9 frente a 1,4–1,6): la ventaja condicional es real, no un artefacto de selección.
- **Tope:** la ventaja satura en ≈ 2,5–2,8 bp por operación en la cola extrema (≤ 2 operaciones/ventana) y nunca
  alcanza el muro de 4,6 bp. Coincide con el hallazgo independiente de track0 (LightGBM, top 0,1 % ≈ 1 bp bruto):
  **un filtro de entrada con ejecución tomadora está acotado en ≈ 0 con VIP9** y solo recorta pérdidas (T3: de
  −1 237 a −49 bp/ventana; T4: de −4 196 a −147).
- Mecanismos que emergen de la búsqueda ciega (coinciden con M1/M3): profundidad fina del lado que consume la orden
  (`depth_cons`, `q_cons_rel`), desequilibrio de 5 niveles extremo y alineado (`d_imb5`), y confirmación de
  momento (`d_ret10`, `d_ret60`) o de flujo (`d_ti5`). Con costes maker/maker (2,2 bp) estas colas quedarían cerca
  del equilibrio y con lp_rebate (−1,6 bp) serían positivas: la ejecución pasiva es la única vía.
- Corrección de la PG: la parada por paciencia miraba solo el máximo global y detenía la fase antes de explorar
  reglas compuestas; ahora cuenta inserciones en cualquier celda del archivo.

**Extensión (arnés v2, anunciado por el autor el 15 nov):** el filtro podrá elegir también la salida
(horizonte o barrera) y el tipo de ejecución por pata (límite pasiva al toque con TTL frente a orden de mercado).
Los llenados pasivos siguen las reglas de cada entorno (cola de R2, motor de casado de R3), de modo que la selección
adversa se mide. Costes VIP9: tomador/tomador 4,6 bp; creador/tomador 3,4; creador/creador 2,2; con lp_rebate
creador/creador −1,6 (cobra 0,8 bp por pata). El spread de BTCUSDT (1 tick ≈ 0,001 bp) es irrelevante: la ejecución
pasiva es una cuestión de comisión frente a selección adversa y riesgo de no llenado.

Gramática extendida (se concreta cuando llegue `common/READY.v2`):

```
Programa := [(Regla_1, Acción_1), …, (Regla_K, Acción_K)]     -- K ≤ 3; decide la primera regla verdadera; si ninguna, abstenerse
Acción   := (entrada ∈ {M, L(τ_e)}, salida ∈ {M@H, L(τ_x)@H, barrera(m·σ, H)}, H ∈ menú del arnés, tamaño 1)
```

La fitness sigue siendo por capas (media neta por operación contraída, con la tabla de comisión de la pata que
corresponda), el archivo añade el tipo de acción como descriptor, y se informa con VIP9 **y con comisión cero**.
Un resultado nulo bien documentado es válido: no se fuerza la rentabilidad.

**Hipótesis de mecanismo sobre la ejecución pasiva (fijadas antes de ver etiquetas pasivas):**

- **M7 (cola propia fina):** una entrada pasiva al toque del lado de la señal (compra en el bid) conserva la ventaja
  cuando la cola propia (`q_same_rel`) es fina, porque se llena pronto con el flujo normal; con cola gruesa se llena
  sobre todo cuando el precio está a punto de moverse en contra (selección adversa) y la ventaja pasiva es menor que
  la tomadora.
- **M8 (estado del spread):** con spread ≥ 2 ticks la orden pasiva al toque no compite en cola y la ventaja pasiva
  supera a la tomadora (T3/T4; T5 tiene spread = 1 por construcción).
- **M9 (frescura de la señal):** el adelanto del perp (T4) se consume en ≈ 0,3 s: la entrada pasiva con TTL ≥ 1 s
  pierde el movimiento o se llena en la reversión; la pasiva solo conserva la ventaja en señales lentas (T3, H = 5 s)
  o cuando la señal lleva tiempo activa (`ofi_streak`, `imb_streak` altos).
- **M10 (salida pasiva):** la salida pasiva a H evita la comisión tomadora y conserva la ventaja cuando la cola del
  lado contrario es fina y la volatilidad relativa (`vol_ratio`) es baja; con volatilidad alta el coste de no
  llenarse domina.

Criterio: igual que M1–M6 (Romano–Wolf en desarrollo y signo conservado en la evaluación oficial), comparando la
ventaja neta por operación de la ejecución pasiva frente a la tomadora dentro de cada grupo.

### I3 — 2026-11-15: horizonte, recorrido del libro y por qué la ejecución pasiva es la vía

- **Perfil por horizonte (desarrollo):** el markout del mid crece con el horizonte en todas las bases y grupos
  (T3 total: 0,16 bp a 0,5 s → 0,57 a 5 s → 0,86 a 30 s; grupo cola fina: 0,85 → 1,22; T5 cola fina + flujo: 0,86 →
  1,11), mientras que las salidas de las bases (1–5 s) realizan 0,07–0,5 bp. Un horizonte de 30–60 s dobla
  aproximadamente la ventaja bruta media por operación, pero sigue en ≈ 1 bp (≈ 1,4 bp en la cola de T3 con 18
  operaciones/ventana).
- **Recorrido del libro:** dentro de las reglas de «profundidad consumida fina» el markout del mid a 5 s es ≈ el doble
  de la bruta realizada por la orden de mercado de 0,1 BTC (T3: 0,96 frente a 0,52 bp; T4: 0,68 frente a ≈ 0): la
  orden recorre el libro fino y paga de entrada buena parte del movimiento que predice. La búsqueda optimiza la
  bruta realizada (correcto), pero el mecanismo queda claro: la profundidad fina señala movimientos del mid que un
  tomador de 0,1 BTC no puede capturar; una entrada pasiva evitaría el recorrido y la comisión tomadora, si se llena
  sin selección adversa. Es la pregunta que mide el arnés v2 (M7–M10).
- **PBO/DSR (prueba del cauce con r2/all):** con criterio «media de PnL» la CSCV es degenerada aquí (la mejor regla
  dentro de muestra es siempre una casi vacía con PnL ≈ 0, PBO = 0 trivial). Se añade el criterio «edge» (la misma
  media neta por operación contraída con que selecciona la búsqueda) y se informan N_total, N por razón de
  participación (muy pequeño: todas las pruebas comparten el factor −4,6·aceptadas) y N por agrupamiento a ρ = 0,7
  (132–190 de ≈ 2 500 pruebas). El DSR de la mejor regla tomadora es 0 (SR por ventana negativo), como corresponde.
- Diseño para v2 (pragmático): la **regla** de entrada sale de la búsqueda rápida fuera de línea (etiquetas
  tomadoras) y la **acción** (entrada/salida pasiva o de mercado, TTL, horizonte) de un menú pequeño y
  preregistrado evaluado con la reproducción real en R2 (`devreplay`) sobre las 97 ventanas de desarrollo; todas las
  entradas (regla × acción) de un JSON corren en una sola pasada por ventana, así que el coste es ≈ 40 s por ventana
  por entorno. Se registra cada (regla, acción, ventana) para la PBO.

### I4 — 2026-11-15: piloto de acciones v2 en R2 (primera ventana) y plan de búsqueda (regla, acción)

- Driver `t3d/replay_actions.py`: 80 entradas (T3/T4 × 5 reglas de r2 × 8 acciones) en una pasada R2 por ventana
  (≈ 250 s/ventana), con sondas por evento (vector de rasgos del evento aceptado y `TradeOutcome`: bruto, neto por
  tabla, cuota maker por pata, llenado). Menú de acciones A0–A7: mercado/base; pasiva 1 s y 5 s (cancelar); pasiva 5 s
  (a mercado al vencer); mercado con salida a 30 s; mercado con salida pasiva 5 s a 30 s; pasiva 5 s + salida pasiva a
  30 s; pasiva 10 s + salida pasiva a 60 s.
- **Primera ventana (20260921T12Z; una sola ventana, orientativo):**
  - *Selección adversa generalizada.* T3 sin filtrar: a mercado +0,25 bp/op; entrada pasiva 5 s: se llena el 46 % y
    las llenadas rinden −1,71 bp/op, mientras que las NO llenadas habrían rendido +1,78 a mercado. Con 1 s: 13 %
    llenadas, −2,11. El patrón se repite en todas las reglas de T3 y en T4 (−0,5 frente a +0,1). La pasiva con paso a
    mercado al vencer (A3) es peor que el mercado directo (ejecuta tarde).
  - *Con comisión cero* la base a mercado gana (+40 T3, +85 T4 bp/ventana) y todas las variantes pasivas pierden: la
    selección adversa destruye la ventaja bruta; la pasiva solo recorta pérdidas con VIP9 porque opera menos.
  - *M7 y M9 en la dirección prevista (T4, pasiva 5 s + salida pasiva 30 s):* con cola propia fina (q_same_rel < 0,5)
    se llena el 68 % con bruto −0,14 bp/op; con cola gruesa (> 1,5) el 30 % y −1,99. Señal fresca (racha ≤ 1): −0,69
    frente a −3,44 con racha ≥ 5. En T3 las llenadas pasivas son adversas en todos los grupos.
  - *lp_rebate:* pasiva/pasiva 60 s en T4 sin filtrar da +0,50 bp/op llenada (+71 bp/ventana); con VIP9 −2,81.
- **Plan** (`t3d/actions_offline.py`, `t3d/search_actions.py`, a la espera del parquet v2 con `pe_*`/`px_*`):
  etiquetas offline por acción (entrada pasiva: se llena si `pe_R2_full_s ≤ τ`, bruto = retorno del mid hasta
  t_llenado + H; sin llenado: ocupa el TTL con PnL 0), validación offline frente al replay del piloto, evaluación del
  menú con las reglas élite de r3 y búsqueda de reglas específicas por acción (incluidas las condiciones M7–M10 como
  predicados de la gramática), todo registrado para la PBO. Selección final por cota inferior de la PnL neta VIP9 por
  ventana; informe también con comisión cero y lp_rebate.

### I5 — 2026-11-15: corrida r3 (PG con parada corregida) y multiplicidad de la búsqueda de entrada

- r3 evaluó 5 170 / 5 279 / 4 899 reglas distintas (T3 / T4 / T5) en la corrida «all» (≈ 2× r2); las mejores reglas
  no cambian: `d_imb5 > 0,9969` (T3), `depth_cons < 2 097` (T4), `depth_cons < 2 477` (T5). En los pliegues aparecen
  compuestos con más ventaja en entrenamiento que no se sostienen en prueba (T3 pliegue 4: `d_imb5 > 0,9969 ∧
  d_ret300 > 8,86`, 3,05 bp/op en entrenamiento y 1,95 en prueba): la contracción y la cota inferior hacen su trabajo.
- **PBO (CSCV, S = 16, criterio «edge») = 0,000 en las tres bases:** la regla elegida dentro de muestra queda en la
  mitad superior fuera de muestra en todas las particiones y su ventaja neta por operación fuera de muestra (≈ −2,6
  bp/op) supera la media de la base (−3,9 a −4,4) en el 100 % de las particiones. Las ventajas condicionales
  descubiertas **generalizan**; lo que no alcanzan es el nivel del muro de comisión (SR por ventana negativo, DSR = 0).
- N efectivo: por agrupamiento (ρ = 0,7) 480 / 441 / 249 de ≈ 5 000 pruebas; por razón de participación 3–6 (todas
  las pruebas comparten el factor −4,6·aceptadas). Para el DSR de los programas finales se informarán los tres N.

### I6 — 2026-11-15: arnés v2 disponible (READY.v2 21:10Z), gramática con colas del toque

- Dataset v2 (mismas filas que v1): `tick_bp`, `spread_ticks`, `q_touch_same`, `q_touch_opp`, y tiempos de llenado
  pasivo `pe_/px_{R1,R2}_{full,first}_s` (NaN si no se llena en 5 s). Hechos (desarrollo): spread = 1 tick en el
  99,9 % de los pasos; cola propia del toque 5–9 BTC de mediana frente a 0,1 BTC de clip; cola opuesta 0,25–0,67 BTC
  (el lado que consume la señal es el fino); P(entrada pasiva llena en 5 s) = 12,6 % / 23,2 % / 11,0 % (T3/T4/T5) con
  las reglas de R2 frente a 69–75 % con las de R1; P(salida pasiva llena en 5 s, R2) = 42–51 %.
- Gramática: se añaden `q_same_lots` y `q_opp_lots` (cola absoluta del toque propio y opuesto, en lotes; en línea del
  libro de decisión, fuera de línea de las columnas v2). Total 72 rasgos (21 derivados). El desequilibrio de colas
  q_opp/q_same ya estaba como `d_imb1`. La prueba online = offline sigue exacta.
- Las columnas `pe_*`/`px_*` y `forward_path` son solo etiquetas: alimentan `t3d/actions_offline.py` (PnL por acción)
  y nunca la gramática.

### I7 — 2026-11-15: validación de las etiquetas offline de acciones frente al replay (piloto, 6 ventanas)

- El piloto se detuvo en 6/8 ventanas por un error propio: edité `t3d/filter_rule.py` mientras corría y el arnés fija
  el sha256 del módulo al lanzar (el mismo mecanismo que protegerá la evaluación oficial). Lección: no tocar el módulo
  del filtro durante una campaña; con 6 ventanas (240 pares entrada × ventana por base) basta para validar.
- `t3d.search_actions --validate`: correlación offline–replay de la PnL neta VIP9 por (entrada, ventana) de 0,992 (T3)
  y 0,995 (T4). Por acción (media de 30 pares, replay frente a offline, bp/ventana):
  - mercado A0: −395 / −381 (T3), −1 231 / −1 206 (T4): sesgo ≈ 3 % (aproximación del recorrido del libro);
  - pasiva 1 s y 5 s con cancelación (A1, A2): −22 / −22, −82 / −80 (T3); −104 / −106, −225 / −229 (T4): exactas;
  - salida a 30 s a mercado (A4): −283 / −272, −503 / −484: ≈ 4 %;
  - pasiva 5 s + salida pasiva 30 s (A6): −68 / −62, −182 / −168: ≈ 8 %;
  - **optimistas:** pasiva con paso a mercado al vencer (A3: −402 / −323, −968 / −787), salida pasiva tras entrada a
    mercado (A5: −278 / −229, −476 / −375) y TTL 10 s + 60 s (A7: −105 / −55, −185 / −129): la aproximación de la
    salida pasiva (etiqueta `px_*` del instante de salida de la base) y la conversión a mercado subestiman el coste.
- Decisión: la búsqueda offline (ra1) usa solo las acciones fiables {A0, A1, A2, A4, A6}; A3/A5/A7 se evalúan solo
  por replay. Toda regla final se confirma por replay R2 (y R1) en las 97 ventanas antes de congelar.

### I8 — 2026-11-15: piloto de acciones con 6 ventanas (R2): selección adversa robusta a los regímenes probados

Bruto por operación (bp) de la ejecución a mercado frente a la pasiva condicionada al llenado (6 ventanas, R2):

| Entrada | acción | aceptadas | P(llenado) | bruto/op mercado | bruto/op pasiva (llenadas) | bruto que habrían dado las no llenadas a mercado |
|---|---|---|---|---|---|---|
| T3 sin filtrar | pasiva 1 s | 2 075 | 0,05 | +0,52 | −1,67 | +0,55 |
| T3 sin filtrar | pasiva 5 s | 1 818 | 0,21 | +0,52 | −1,36 | +0,77 |
| T3 sin filtrar | mercado, salida 30 s | 1 202 | 1,00 | +0,52 | +0,61 | — |
| T4 sin filtrar | pasiva 5 s | 4 811 | 0,31 | +0,07 | −0,50 | +0,08 |
| T4 sin filtrar | mercado, salida 30 s | 2 190 | 1,00 | +0,07 | +0,49 | — |
| T4 sin filtrar | pasiva 5 s + salida pasiva 30 s | 3 241 | 0,28 | +0,07 | −1,63 | +0,06 |

- La selección adversa de las entradas pasivas es sistemática: las llenadas pierden 1–2 bp (T3) y 0,5 bp (T4) donde el
  mercado gana; las no llenadas eran las buenas. Es el mecanismo de Huth–Abergel y Gould–Bonart al revés: la cola
  propia (5–9 BTC) se consume solo cuando el precio va a cruzar en contra.
- **M7 (cola propia fina):** triplica la probabilidad de llenado en T4 (0,66 frente a 0,22 con cola gruesa) pero no
  elimina la selección adversa (−0,61 frente a −0,45 bp/op). En T3 el grupo fino es minúsculo (35 eventos). Sobrevive
  como mecanismo de *llenado*, no de *ventaja*.
- **M8 (spread > 1):** en T4 empeora (−1,11 frente a −0,50): dirección contraria a la hipótesis.
- **M9 (racha larga = señal vieja):** menos llenado (0,14) y pérdida algo menor (−0,38) en T4; sin efecto en T3.
- **M10 (volatilidad baja):** ligera mejora en T3 con salida pasiva (−1,62 frente a −2,15); nada en T4.
- Horizonte: la salida a 30 s a mercado mejora la bruta de T4 siete veces (+0,49 frente a +0,07) y poco la de T3
  (+0,61 frente a +0,52); sigue a un orden de magnitud del muro.
- Con lp_rebate la pasiva/pasiva recorta la pérdida por operación a −1,6/−2,2 (frente a −4 a mercado) pero no la
  vuelve positiva en estas 6 ventanas. Siguiente paso: M7–M10 con etiquetas offline en las 97 ventanas y la
  búsqueda ra1 de reglas por acción.

### I9 — 2026-11-15: segundo modo de colapso (acciones pasivas) y corrección del objetivo

- Primera corrida ra1 (descartada; conservada en `runs/ra1_flawed`): con las entradas pasivas no llenadas contadas
  como «operaciones» de PnL 0, la media neta por operación se diluye hacia 0 y la búsqueda converge a reglas que
  seleccionan eventos **que no se llenan** (T3, pasiva 1 s: `lots30 < 141 963`, −0,4 bp/ventana con 35 aceptadas y casi
  ningún llenado). Es el colapso a la regla vacía disfrazado: PnL ≈ 0 > negativo.
- Corrección: la ocupación se carga a todo evento aceptado (TTL + lockout) pero la **media neta por operación se
  calcula solo sobre operaciones ejecutadas** (bandera `traded` en el evaluador), la contracción apunta a la media de
  las ejecutadas, la tasa de llenado queda como descriptor y la PnL por ventana valida a posteriori. Además, la acción
  de la base (A0) usa las etiquetas exactas del arnés en vez de la re-etiquetación offline.
- Registro: la corrida descartada evaluó ≈ 112 000 reglas (T3) + 23 000 (T4); se cuentan en el total de pruebas
  declarado en el PREREG aunque su criterio de selección fuera defectuoso.

### I10 — 2026-11-15: M7–M11 con etiquetas offline en las 97 ventanas: resultado nulo riguroso

Entrada pasiva al toque, TTL 5 s, reglas de R2 (`pe_R2_full_s ≤ 5`), bruto por operación (bp):

| Base | P(llenado) | mercado (todas) | pasiva (llenadas) | mercado de las que se llenan | mercado de las que NO se llenan | pasiva − mercado (t) |
|---|---|---|---|---|---|---|
| T3 | 0,125 | +0,49 | −1,29 | −1,16 | +0,72 | −1,74 (−33) |
| T4 | 0,234 | +0,07 | −0,64 | −0,11 | +0,13 | −0,68 (−40) |
| T5 | 0,108 | +0,19 | −0,91 | +0,12 | +0,19 | −1,05 (−39) |

- La selección adversa es universal: la orden pasiva (0,1 BTC detrás de 5–9 BTC) se llena casi solo cuando un barrido
  cruza el toque en contra de la señal; las señales que no se llenan eran las buenas (T3: +0,72 a mercado).
- **Ningún grupo invierte el signo** (Romano–Wolf unilateral «pasiva > mercado», p = 1,000 en los 32 contrastes):
  cola propia fina/gruesa (M7), spread > 1 (M8), señal fresca/vieja (M9), volatilidad baja/alta (M10), desequilibrio
  extremo de colas, flujo reciente a favor o en contra, adelanto grande del perp (M11, propuestos por el
  autor). M7 sobrevive solo como mecanismo de **llenado** (T4: 0,55 frente a 0,09; T3: 0,22 frente a 0,08),
  no de ventaja.
- Implicación: con VIP9 la ejecución pasiva de la entrada no rescata a T3/T4/T5; su único efecto neto es operar menos.
  Lo que queda por explotar es la salida (horizonte 30 s a mercado mejora la bruta de T4) y el filtrado de entrada.
  La búsqueda ra1 (corregida) lo cuantifica por acción; el programa final se elegirá por cota inferior de la PnL neta
  VIP9 por ventana y se declarará la expectativa de H3 (rentabilidad) según lo que salga en desarrollo.

### I11 — 2026-11-15: la búsqueda explotó la ausencia de etiqueta («operaciones no valorables»); corrección del registro

- **Hallazgo (gracias a la validación por replay):** el bruto de la operación virtual es NaN cuando la orden de 0,1 BTC
  no cabe en los 20 niveles visibles del libro (entrada o salida). Con la convención «neto NaN = 0» (la mía en r1–r3 y
  la de `mlfcommon.cv.policy_pnl`) esas operaciones valen implícitamente +4,6 bp de bruto. Dentro de las reglas de
  «profundidad consumida fina» el 41–60 % de las operaciones son no valorables: **la búsqueda aprendió a seleccionar
  eventos sin etiqueta**. El replay R2 (libro completo) en 6 ventanas lo desmonta:

| Regla (T3) | bruto/op replay | bruto finito offline | % NaN | bruto con la convención r3 |
|---|---|---|---|---|
| sin filtrar | +0,52 | +0,53 | 12,6 | +1,05 |
| d_imb5 > 0,9969 | +0,46 | +0,50 | 41,2 | +2,19 |
| depth_cons < 4 784 | +0,52 | +0,54 | 41,3 | +2,22 |
| d_imb5 > 0,9969 ∧ depth5_ask < 2 754 | +0,39 | +0,41 | 42,1 | +2,18 |
| T4: depth_cons < 2 097 | −0,07 | −0,02 | 44,9 | +2,06 |

- Las reglas de r2/r3 **no mejoran la ventaja bruta por operación** (T3 ≈ 0,4–0,5 bp como la base; T4 ≈ 0): solo
  recortan pérdidas porque operan menos. Quedan invalidadas la tabla de I2 (bruta/op 1,9–2,8), la lectura del
  «recorrido del libro» de I3 (la diferencia markout–bruto era en gran parte el sesgo de los NaN) y la selección de
  reglas de r3 y ra1. Las hipótesis M1–M6 (markout del mid, sin NaN) no se ven afectadas; M7–M11 tampoco.
- **Corrección:** `search.patch_labels` imputa bruto = 0 (neto = −comisión) a las operaciones no valorables y las
  mantiene como operaciones (ocupación y conteo); el bruto real de esas operaciones en replay es ≈ el de las
  valorables (0,4 bp en T3), así que la imputación es conservadora en ≈ 0,4 bp/op. Para las acciones, el recorrido no
  valorable se imputa con la mediana del valorable. Se repiten la búsqueda de entrada (r4) y la de acciones (ra2).
- Multiplicidad: las corridas r1–r3 y ra1 se conservan como registro (sus pruebas cuentan en el total declarado); la
  selección final solo usará r4/ra2.

### I12 — 2026-11-15: r4 (etiquetas corregidas), T3

- Con la imputación conservadora, la mejor regla de entrada de T3 pasa a ser de **volatilidad/momento**
  (`vol > 0,84 bp/√s`; en los pliegues también `ret300 > 20,8`, `d_ret60 > 10,6`, `d_ret300 > 14,7`): bruta por
  operación 0,70 bp en entrenamiento (base 0,47) y 0,38–0,84 fuera de pliegue, con 13–16 operaciones/ventana. La
  ganancia de ventaja por operación es real pero pequeña (+0,2–0,3 bp); la reducción de pérdidas (−58 frente a
  −1 213 bp/ventana) viene de operar 20 veces menos. Las reglas de profundidad fina desaparecen del podio.
- Multiplicidad r4 T3: 5 189 reglas distintas en «all» (31 805 contando los pliegues).

### I13 — 2026-11-15: candidatos corregidos de T3 (r4 + ra2, fitness recalculada con etiquetas corregidas)

| fitness | acción | ejec/v | bruta/op | VIP9/ventana [IC] | cero | regla |
|---|---|---|---|---|---|---|
| −3,57 | mercado, salida 30 s | 5,9 | +1,60 | −15,7 [−19,8; −11,6] | +11,6 | gap2 < −0,52 ∧ ret300 > 14,0 |
| −3,62 | mercado, salida 30 s | 3,0 | +1,82 | −7,7 [−10,4; −5,1] | +6,2 | gap2 < −0,52 ∧ ret300 > 20,8 |
| −3,73 | mercado, salida 30 s | 17,1 | +1,15 | −59,3 | +19,6 | d_imb5 > 0,9969 |
| −3,80 | mercado, salida 30 s | 101 | +1,00 | −360 | +106 | depth_cons < 19 384 |
| −3,99 | pasiva 5 s + salida pasiva 30 s | 2,2 | −0,95 | −7,2 | −1,2 | d_imb5 > 0,9969 |
| (r4) | mercado, salida base 5 s | 14,8 | +0,70 | −58 | +10 | vol > 0,84 |

- El horizonte de 30 s multiplica por 2–3 la ventaja realizada de T3 (d_imb5: +1,15 frente a +0,34 con la salida de
  la base; sin filtrar: +1,0 a 101 operaciones/ventana con `depth_cons < 19 384`), coherente con el perfil del markout
  (I3). La regla ganadora es de **régimen**: spot adelantado al perp en 2 s (gap2 = retorno perp − retorno spot < −0,5
  bp) con momento de 5 min fuerte (ret300 > 14 bp, sin alinear con el lado): las señales OFI tienen más continuación
  a 30 s. Riesgo declarado: `ret300 > 14` puede depender de la tendencia del periodo de desarrollo; la evaluación lo
  pondrá a prueba.
- Con VIP9 ningún programa es positivo; con comisión cero los de 30 s ganan 6–106 bp/ventana (menos que la base sin
  filtrar con salida de 30 s, que opera 150 veces más). La ejecución pasiva no entra en el podio (bruta negativa).
- Validación offline (A4) frente a replay: optimista ≈ 7 % (I7); los números finales se confirman por replay.

### I14 — 2026-11-15: candidatos corregidos de T4

| fitness | acción | ejec/v (acept/v, llenado) | bruta/op | VIP9/ventana [IC] | cero | lp_rebate | regla |
|---|---|---|---|---|---|---|---|
| −3,09 | pasiva 5 s + salida pasiva 30 s | 3,3 (24,8; 0,63) | −1,03 | −5,5 [−11,4; +0,3] | +3,2 | +4,7 | spread_frac1 < 0,9933 ∧ vol_ratio > 1,21 |
| −3,22 | ídem | 2,0 (16,8; 0,70) | −1,39 | −1,4 [−5,2; +2,4] | +3,7 | +5,1 | range30 > 12,7 ∧ spread_frac1 < 0,9933 ∧ vol_ratio > 1,44 |
| −3,48 | mercado, salida 30 s | 4,2 (22,7; 1,00) | +0,44 | −9,9 [−14,7; −5,1] | +9,2 | −9,9 | spread_frac1 < 0,9933 ∧ vol_ratio > 1,44 |
| (r4) | mercado, salida base 1 s | 42,8 | +0,16 | −190 | +7 | −190 | mid_chg30 > 41 |

- T4 como tomadora es inviable (bruta ≤ 0,46 bp/op a cualquier rotación). El programa que mejor puntúa es pasivo en
  las dos patas bajo un régimen de **spread recientemente ancho y volatilidad realizada alta** (`spread_frac1 <
  0,9933`: en los últimos 30 s el spread fue > 1 tick al menos el 0,7 % del tiempo; `vol_ratio > 1,2`): el llenado
  pasivo sube a 0,63–0,70 (frente a 0,23 en general) y, aunque la bruta sigue siendo adversa (−1,0 bp), la comisión
  maker/maker (2,2 bp) deja la PnL cerca de cero con VIP9 y positiva con lp_rebate. Es un hallazgo de **régimen de
  llenado**, no de ventaja direccional, y depende de la etiqueta de salida pasiva (la menos exacta, I7): la
  confirmación por replay decide si se mantiene en el PREREG con esa expectativa.

### I15 — 2026-11-15: r4 T5 (etiquetas corregidas)

- Mejor regla de entrada: `perp_n30 > 478` (actividad del perp alta en los últimos 30 s): bruta 0,62 bp/op a 265
  operaciones/ventana (base 0,19 a ≈ 5 000). Compuestas: `d_ret1 < 0 ∧ perp_n30 > 478` (0,74 bp/op, 57/v: la señal de
  desequilibrio paga más cuando va contra el movimiento del último segundo y el perp está activo), `d_ti900 > 0,41 ∧
  range30 > 9,8` (0,65, 9,6/v). Tope ≈ 0,7–0,75 bp/op: el más bajo de las tres bases en relación con el muro de 4,6.
- Los rasgos de régimen que emergen con etiquetas honestas en las tres bases son de **actividad** (perp_n30, trades30,
  mid_chg30, rv30, vol, range30): el flujo informado llega agrupado, y la ventaja condicional de las señales de
  microestructura es mayor en episodios activos; pero su magnitud (≤ 1,5 bp) queda muy por debajo del coste tomador.

### I16 — 2026-11-15: confirmación por replay R2 (parcial, 12 ventanas de calibración)

| Programa | acción | replay VIP9 | offline VIP9 | corr por ventana | replay cero | replay lp_rebate | acept/v | llenado |
|---|---|---|---|---|---|---|---|---|
| t3_T3 (gap2 < −0,52 ∧ ret300 > 14) | mercado, salida base | −34,5 | −35,1 | 1,00 | +11,2 | −34,5 | 9,9 | — |
| t3_T3 | mercado, salida 30 s (final) | −23,5 | −22,7 | 1,00 | +14,2 | −23,5 | 8,2 | — |
| t3_T4 (spread_frac1 < 0,9933 ∧ vol_ratio > 1,21) | mercado, salida base | −141 | −136 | 0,99 | +2,5 | −141 | 31 | — |
| t3_T4 | pasiva 5 s + salida pasiva 30 s (final) | −20,5 | −15,7 | 0,93 | −6,3 | −5,3 | 9,8 | 0,53 |

- El programa de T3 es fiel (optimismo offline < 4 %). El de T4 es ≈ 30 % peor en replay (llenado 0,53 frente a 0,63
  previsto; la salida pasiva es la etiqueta menos exacta): con lp_rebate pasa de +4,7 (offline, 97 ventanas) a −5,3
  (replay, 12 ventanas). Sigue recortando la pérdida de T4 unas 60 veces, pero la lectura «casi en equilibrio» no se
  sostiene. El criterio de elección preregistrado no se revisa con el replay; la expectativa para H3 es nula en las
  tres bases y se declara así.

### I17 — 2026-11-15: candidatos corregidos de T5 y elección final

| fitness | acción | ejec/v (acept/v) | bruta/op | VIP9/ventana [IC] | cero | regla |
|---|---|---|---|---|---|---|
| −3,74 | mercado, salida 30 s | 73,6 (457) | +1,01 | −257 [−325; −193] | +82 | basis_bp > −3,40 |
| −3,79 | mercado, salida 30 s | 187 (457) | +1,04 | −661 | +199 | bq_rel < 0,025 |
| −3,83 | mercado, salida 30 s | 20,4 (323) | +0,97 | −73 [−123; −30] | +21 | vpin < 0,26 |
| −3,92 | mercado, salida 30 s | 2,3 (3,2) | +1,00 | −6,6 [−11,2; −2,7] | +3,9 | basis_bp > −3,40 ∧ depth5_bid < 14 549 |

- Con salida a 30 s la bruta de T5 sube de 0,19 a ≈ 1,0 bp/op (base sin filtrar con 30 s: 0,86 bp/op, ≈ 500 op/v
  por la ocupación). La regla elegida por el criterio, `basis_bp > −3,40` (base perp−spot no muy negativa; acepta
  el 5 % de las señales), es de **régimen lento**: la distribución de la base en la evaluación puede ser distinta y la
  regla aceptar casi todo o casi nada. Se mantiene el criterio preregistrado y se declara el riesgo.
- Programas finales (uno por base): t3_T3 = `gap2 < −0,52 ∧ ret300 > 14,0` + mercado/30 s; t3_T4 = `spread_frac1
  < 0,9933 ∧ vol_ratio > 1,21` + pasiva 5 s/salida pasiva 30 s; t3_T5 = `basis_bp > −3,40` + mercado/30 s.
  Expectativa declarada para H3 (rentabilidad VIP9 en R3): no se confirma en ninguna base.

### I18 — 2026-11-15: multiplicidad de la selección final (finalize)

| Programa | pruebas registradas r4 + ra2 | distintas | PBO(edge) | PBO(media) | SR por ventana | DSR |
|---|---|---|---|---|---|---|
| t3_T3 | 140 984 | 82 722 | 0,370 | 0,000 | −0,77 | 0 |
| t3_T4 | 143 424 | 85 844 | 0,203 | 0,000 | — | 0 |
| t3_T5 | 138 116 | 84 748 | 0,171 | 0,000 | −0,93 | 0 |

- La PBO con el criterio de selección (edge) es 0,17–0,37: en una de cada 3–6 particiones CSCV el programa elegido
  dentro de muestra cae por debajo de la mediana fuera de muestra. Es la cifra honesta de sobreajuste de la *elección*
  (la PBO «media» es 0 por la degeneración de la regla vacía). Con SR por ventana negativo el DSR es 0 por
  construcción: ningún programa es significativamente rentable.
- `official.json` sha256 c5eee8d3…; artefactos en `artifacts/t3_T{3,4,5}.json`; el módulo del filtro no cambia desde
  la validación online = offline del contexto v2.

### I19 — 2026-11-15: confirmación por replay R2 en las 97 ventanas (T3 y T4; T5 en curso)

| Programa | acción | replay VIP9 [IC 95 % por días] | replay cero | replay lp_rebate | offline VIP9 | acept/v | llenado |
|---|---|---|---|---|---|---|---|
| t3_T3 | mercado, salida base (A0) | −29,3 [−34,9; −23,6] | +5,2 | −29,3 | — | 7,5 | — |
| t3_T3 | **mercado, salida 30 s (final)** | **−16,4 [−20,5; −12,3]** | **+11,0** | −16,4 | −15,7 | 5,9 | — |
| t3_T4 | mercado, salida base (A0) | −99,3 [−123,5; −74,5] | +1,4 | −99,3 | — | 21,9 | — |
| t3_T4 | **pasiva 5 s + salida pasiva 30 s (final)** | **−8,9 [−15,0; −2,9]** | **−0,2** | **+1,2** | −5,5 | 6,1 | 0,54 |

- T3: la etiqueta offline es fiel (−15,7 frente a −16,4). T4: el replay es un 60 % peor que la etiqueta offline en
  VIP9 (−8,9 frente a −5,5) y con lp_rebate queda en +1,2 (offline +4,7): el programa pasivo de T4 está en el entorno
  del equilibrio con comisión cero o rebate, y pierde ≈ 9 bp/ventana con VIP9 (frente a −4 110 sin filtrar).
- En ningún caso la PnL con VIP9 es positiva: expectativa de H3 nula, confirmada en desarrollo con el replay.

### I20 — 2026-11-16: cierre de la fase 3 (confirmación completa, multiplicidad de toda la búsqueda, congelación)

- Confirmación por replay en las 97 ventanas de desarrollo, completa para los tres programas y en R2 y R1
  (`runs/confirm_R2`, `runs/confirm_R2_T5`, `runs/confirm_R1`; resumen en `runs/final/confirm_summary.json`):

| Programa | VIP9 R2 [IC] | VIP9 R1 [IC] | cero R2 / R1 | lp_rebate R2 / R1 | llenado pasivo R2 / R1 |
|---|---|---|---|---|---|
| t3_T3 | −16,4 [−20,5; −12,3] | −15,7 [−19,7; −11,7] | +11,0 / +11,8 | −16,4 / −15,7 | — |
| t3_T4 | −8,9 [−14,9; −3,0] | −5,3 [−11,3; +0,7] | −0,2 / +4,3 | +1,2 / +9,2 | 0,54 / 0,78 |
| t3_T5 | −264,1 [−334,1; −198,3] | −255,8 [−323,3; −192,2] | +76,6 / +84,8 | −264,1 / −255,8 | — |

  T5: la etiqueta offline es fiel (−256,8 frente a −264,1 en R2). T4 depende del modelo de llenado (toque de R1 frente
  a cola de R2): con lp_rebate pasa de +1,2 a +9,2.
- Multiplicidad sobre **toda** la búsqueda (`t3d/multiplicity_all.py`): 1 005 149 pruebas registradas en r1–r4,
  ra1_flawed, ra1_nanbias y ra2 (con menús), 459 440 pares distintos (regla, acción), todos re-puntuados con las
  etiquetas corregidas. PBO(edge) 0,383 / 0,177 / 0,175 (T3 / T4 / T5; con solo r4 + ra2: 0,370 / 0,203 / 0,171);
  PBO(media) 0; DSR 0 con los tres N. Incluir las corridas descartadas no cambia la lectura.
- Se añade una hipótesis confirmatoria de mecanismo comprobable con las salidas oficiales (H5: PnL sin comisión > 0 en
  R3 para t3_T3 y t3_T5), porque el arnés oficial no produce rasgos por evento en la evaluación y M1–M11 solo podrán
  recalcularse si se genera un conjunto de eventos de evaluación.
- PREREG.md final escrito y congelado (FROZEN). Coste oficial esperado: 249 sesiones R3 (3 entradas × 83 ventanas; no
  hay ninguna entrada `reject_all`).
