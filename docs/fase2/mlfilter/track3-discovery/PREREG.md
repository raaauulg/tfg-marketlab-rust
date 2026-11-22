# Prerregistro de track3-discovery: filtros interpretables descubiertos por búsqueda de programas

Este prerregistro se congela con su sha256 en `FROZEN` antes de la evaluación oficial. Después no cambia nada de este
documento ni de los ficheros que fija; cualquier desviación se declara en RESULTS.md con su motivo.

- Fecha de congelación: 16 nov 2026.
- `official.json`, sha256 **`c5eee8d37c9be3718305cf177549c99520628a76794c594ed60d33375b91f713`**.
- Datos usados para todo lo que sigue: solo desarrollo (BTCUSDT, 21 sep–15 oct 2026, 97 ventanas de 6 h: 58 de
  calibración y 39 del piloto). Ninguna cinta, etiqueta ni resultado por ventana del periodo de evaluación (16 oct–7 nov)
  se ha usado para elegir ni ajustar nada. Declaraciones: (i) el periodo de evaluación ya se usó en el estudio 1 (sus
  agregados de las bases sin filtrar son públicos); (ii) tras elegir los programas (DISENO.md I17, 15 nov) y antes de
  esta congelación se leyó RESULTS.md de track0, que contiene agregados de evaluación de las bases sin filtrar y de
  track0 (≡ 0). Nada de este documento (programas, umbrales, acciones, artefactos, hipótesis, criterios) se cambió por
  esa lectura; las predicciones de §6 se basan solo en desarrollo.

## 1. Pregunta y alcance

¿Puede un filtro **interpretable** (un programa booleano sobre rasgos del libro y del flujo, más una acción de
ejecución) hacer rentables con VIP9 las señales T3, T4 y T5 en R1, R2 y R3, y qué mecanismos de microestructura
concentran la ventaja condicional?

Se congelan tres programas (uno por base), el módulo del filtro y sus dependencias, los artefactos JSON,
`official.json`, las hipótesis y los criterios de éxito.

## 2. Programas finales

| Entrada | Base | Regla de entrada (predicados sobre el vector de rasgos; NaN = falso) | Acción (`mlfcommon.actions.Decision`, tamaño 1) |
|---|---|---|---|
| t3_T3 | T3 | `ret300 > 14,00711` ∧ `gap2 < −0,519453` | entrada a mercado; salida por tiempo a 30 s a mercado (`exit="time"`, `hold_s=30`) |
| t3_T4 | T4 | `spread_frac1 < 0,993333` ∧ `vol_ratio > 1,20762` | entrada pasiva en el toque, TTL 5 s, cancelar al vencer (`entry_expiry="cancel"`); salida por tiempo a 30 s, pasiva con TTL 5 s (a mercado al vencer) |
| t3_T5 | T5 | `basis_bp > −3,402671` | entrada a mercado; salida por tiempo a 30 s a mercado |

Si la regla es falsa, el filtro devuelve 0 (abstenerse) y la base aplica su bloqueo de 1 s. Si es verdadera, devuelve
el `Decision` de la tabla, que ejecuta la máquina `ManagedTrade` del envoltorio `MLF` (HARNESS.md §2 bis).
`size_max` = 1. Parámetros de las bases: los congelados del estudio 1 (T3: D_s 1, H_s 5, z 4; T4: D_s 0,3, H_s 1,
β 0,7156, k 5; T5: H_s 1, θ 0,8).

Lectura:

- **t3_T3:** señal OFI de T3 solo cuando el retorno del mid a 5 min es > 14 bp (momento fuerte, sin alinear con el
  lado de la señal) y el perp ha rendido al menos 0,52 bp menos que el spot en los últimos 2 s (`gap2` = retorno del
  perp − retorno del spot a 2 s: el spot va por delante). Se mantiene 30 s en lugar de los 5 s de la base.
- **t3_T4:** señal de adelanto del perp de T4 solo cuando en los últimos 30 s el spread ha sido > 1 tick al menos el
  0,67 % del tiempo (`spread_frac1` = fracción de pasos de 100 ms con spread de 1 tick) y la volatilidad realizada a
  30 s supera en un 21 % a su EWMA de 5 min. Ejecución pasiva en las dos patas con horizonte de 30 s. Es un régimen
  de **llenado**, no de ventaja direccional.
- **t3_T5:** señal de desequilibrio de T5 solo cuando la base perp−spot (`basis_bp` = 1e4·(último precio del perp /
  mid − 1)) es > −3,40 bp; acepta ≈ 5 % de las señales en desarrollo. Horizonte de 30 s. Es una condición de régimen
  lento.

Rasgos: los 31 del arnés (`mlfcommon.events.FEATURES`, sin `t_s` ni `n_bars`), 21 derivados del contexto de 31 s y
del libro de decisión y 22 alineados con el lado, en el orden fijo `t3d.features.ALL`, que el artefacto repite y el
filtro comprueba al cargar. Todo se calcula solo con `SignalEvent` (`x`, `book`, `context`) y el estado de sesión del
propio filtro; `tests/test_online_offline.py` comprueba igualdad exacta en línea / fuera de línea en un replay R2.

### 2.1 Ficheros congelados (sha256)

| Fichero (en `/data/scratch-operator/mlfilter/track3-discovery/`) | sha256 |
|---|---|
| `official.json` | `c5eee8d37c9be3718305cf177549c99520628a76794c594ed60d33375b91f713` |
| `t3d/filter_rule.py` (módulo del filtro, clase `RuleFilter`; fijado en `official.json`) | `e0c9a5219d05b0453464aebee0ecd2afbfa0cb90710762c5ecd1ff0033f023d0` |
| `t3d/features.py` (rasgos; lo importa el módulo) | `1de78a5ef4f5607094691cc2609ee6dcfd3544d97623875319f6325b985b4c38` |
| `t3d/rules.py` (gramática y evaluación de reglas; lo importa el módulo) | `9615ae778c052605a7185ccb826179459c5f07f3a95e9c539e7a185e7cdb9a34` |
| `artifacts/t3_T3.json` (regla + acción de t3_T3; fijado en `official.json`) | `4297c5275d5fcdc3fb00e438b0fcb8e781450ff18a58a3a4e43688676d1e11d3` |
| `artifacts/t3_T4.json` (ídem t3_T4) | `4212d348a6b68cb250bd69e893e0c4b47c74f906ad3246fb62e480b8a1b3cf58` |
| `artifacts/t3_T5.json` (ídem t3_T5) | `93bf58e071cd019ff13e42511b4ecb368eb00e008752e784f156b97b40665a97` |

`official.json` sigue el contrato de HARNESS.md §6: `python` =
`/data/scratch-operator/mlfilter/track3-discovery/.venv/bin/python`; tres entradas `t3_T3`, `t3_T4` y `t3_T5`, cada
una con `base`, `filter` = {`module`, `sha256`, `class` = `RuleFilter`, `params` = {}, `artifacts` = {`rule`:
{`path`, `sha256`}}} y `size_max` = 1,0. Se comprobó que `mlfcommon.filter.load_filter` carga las tres entradas con
los sha256 fijados. El lanzador no verifica `t3d/features.py` ni `t3d/rules.py`; quedan fijados aquí y RESULTS.md
comprobará que no cambiaron. Los artefactos usados en los replays de confirmación (`runs/confirm_*/artifacts/`) tienen
el mismo contenido (regla, acción, rasgos, tamaño) que los congelados y el mismo módulo.

## 3. Cómo se eligieron (solo desarrollo)

Etiquetas: las del conjunto de desarrollo v2 del arnés (1 018 007 eventos), con una corrección documentada
(DISENO.md I11): las operaciones virtuales «no valorables» (salida existente pero bruto NaN porque la orden de 0,1 BTC
no cabe en los 20 niveles visibles) se imputan con bruto 0 (neto = −comisión), en vez de neto 0. El replay R2 muestra
que su bruto real es ≈ el de las valorables, así que la imputación es conservadora. Las etiquetas de ejecución pasiva
(`pe_*`, `px_*`) y de horizontes alternativos (barras de contexto) se usan como describe HARNESS.md §1 y se validaron
frente al replay (DISENO.md I7).

1. **Regla de entrada (corrida r4):** enumeración exhaustiva de 1 predicado (≈ 1 540 átomos: 70 rasgos × ≤ 11
   cuantiles × 2 sentidos) y programación genética tipada con archivo MAP-Elites (celdas = operaciones por ventana ×
   complejidad; ≤ 4 átomos). Fitness por capas = media neta VIP9 por operación ejecutada, contraída hacia la media de
   la base (k = 100 pseudo-operaciones), − 0,25 × complejidad. Cinco pliegues por bloques de días (purga de 1 ventana,
   embargo de 1 día) y una corrida con las 97 ventanas.
2. **Acción (corrida ra2):** para cada acción del menú {A0 mercado/salida de la base; A1 pasiva 1 s; A2 pasiva 5 s;
   A4 mercado con salida a 30 s; A6 pasiva 5 s con salida pasiva a 30 s} se repite la búsqueda de reglas con las
   etiquetas de esa acción (la ocupación de las entradas pasivas no llenadas se carga; la media por operación cuenta
   solo las ejecutadas), más la evaluación de las reglas élite de r4 con cada acción. El menú salió de un piloto de 8
   acciones en 6 ventanas (I4, I7, I8): A3, A5 y A7 se descartaron porque su etiqueta offline era optimista frente al
   replay.
3. **Criterio de elección (uno por base), fijado antes de ver los candidatos de ra2:** el programa (regla, acción) con
   mayor fitness recalculada con las etiquetas corregidas entre los que ejecutan ≥ 1 operación por ventana en
   desarrollo. No se revisó con los replays de confirmación.
4. **Confirmación por replay (97 ventanas de desarrollo, R2 y R1):** cada programa, y la misma regla con otras
   acciones del menú como contraste, se reproducen con el módulo congelado (`t3d/replay_actions.py`, el mismo camino
   que `devreplay`). Resultados en §5.

Corridas descartadas, conservadas como registro (sus pruebas cuentan en §4): r1 (fitness = cota inferior por ventana:
colapso a la regla vacía), r2 y r3 (convención neto NaN = 0: la búsqueda seleccionó la ausencia de etiqueta), ra1 en
dos versiones (`ra1_flawed`: no llenadas contadas como PnL 0; `ra1_nanbias`: convención NaN).

## 4. Control de multiplicidad

**Registro completo.** Cada regla evaluada (forma canónica) se guardó con su PnL por ventana y sus aceptadas por
ventana en `runs/<corrida>/<base>/[<acción>/]<pliegue>/{pnl.npy,cnt.npy,meta.jsonl}`, y los menús élite × acción en
`menu.json`. `t3d/multiplicity_all.py` reúne **todas** las corridas (r1, r2, r3, r4, ra1_flawed, ra1_nanbias, ra2 y
sus menús), reduce a pares distintos (regla, acción) y los **vuelve a puntuar con las etiquetas corregidas** (VIP9),
de modo que todas las pruebas se miden con la misma vara que el programa elegido. Salida:
`runs/final/multiplicity_all_<base>.json`.

| Base | Pruebas registradas (todas las corridas) | Pares distintos (regla, acción) | Reglas distintas | Registradas r4 + ra2 | Distintas r4 + ra2 |
|---|---|---|---|---|---|
| T3 | 419 938 | 175 413 | 164 092 | 140 984 | 82 722 |
| T4 | 382 186 | 166 907 | 156 582 | 143 424 | 85 844 |
| T5 | 203 025 | 117 120 | 109 104 | 138 116 | 84 748 |
| Total | 1 005 149 | 459 440 | | 422 524 | |

Además: 80 programas (regla, acción) del piloto de acciones en 6 ventanas (T3 y T4; 30 de ellos con acciones fuera del
menú) y 53 contrastes de mecanismo (21 de M1–M6 y 32 de M7–M11), que tienen su propio control (Romano–Wolf). No entran
en la matriz CSCV porque no cubren las 97 ventanas; cambian N en < 0,1 %.

**PBO por CSCV** (Bailey, Borwein, López de Prado y Zhu, 2017): S = 16 bloques de ventanas contiguas, 12 870
particiones. Criterio «edge» = el estadístico de selección de la búsqueda (media neta por operación contraída con
k = 100; sin la penalización de complejidad ni la restricción de ≥ 1 operación/ventana) y criterio «media» (PnL media
por ventana). **Sharpe deflactado** (Bailey y López de Prado, 2014) del programa elegido, con SR por ventana, la
varianza de los SR de todas las pruebas y tres N: todos los pares distintos, N por agrupamiento jerárquico (ρ ≥ 0,7)
y N por razón de participación de los autovalores.

| Programa | PBO(edge) todas | PBO(edge) r4 + ra2 | PBO(media) todas / r4 + ra2 | SR por ventana | SR₀ (N todos / N agrup. / N r.p.) | DSR (tres N) |
|---|---|---|---|---|---|---|
| t3_T3 | 0,383 | 0,370 | 0,000 / 0,000 | −0,77 | 4,08 / 3,82 / 2,67 (N = 175 413 / 48 304 / 357) | 0 / 0 / 0 |
| t3_T4 | 0,177 | 0,203 | 0,000 / 0,000 | −0,20 | 4,18 / 3,87 / 2,62 (N = 166 907 / 36 507 / 240) | 0 / ≈ 0 / ≈ 0 (< 10⁻¹³⁰) |
| t3_T5 | 0,175 | 0,171 | 0,000 / 0,000 | −0,93 | 5,51 / 4,97 / 3,09 (N = 117 120 / 17 252 / 87) | 0 / 0 / 0 |

Lectura: con el criterio de selección, la PBO es 0,18–0,38; es decir, en esa fracción de las particiones la
elección dentro de muestra cae por debajo de la mediana fuera de muestra. Incluir las corridas descartadas apenas la
cambia. La PBO «media» es 0 por la degeneración hacia las reglas que casi no operan. Con SR negativo el DSR es 0 por
construcción: ningún programa es significativamente rentable en desarrollo, y no se afirma que lo sea.

**Hipótesis confirmatorias:** Holm (α = 0,05) dentro de la familia {H1, H2, H3} × {T3, T4, T5} (9 contrastes) y,
por separado, dentro de {H5-T3, H5-T5} (2 contrastes). Mecanismos en desarrollo: Romano–Wolf dentro de cada familia
(M1–M6, 21 contrastes; M7–M11, 32 contrastes).

## 5. Resultados de desarrollo de los programas finales (declarados antes de la evaluación)

PnL neta media por ventana (bp del nocional del clip de 0,1 BTC), 97 ventanas de desarrollo, IC 95 % bootstrap por
días (B = 10 000, semilla 20261111). «Offline» = etiquetas corregidas; «replay» = módulo congelado dentro de `MLF`.

| Programa | Entorno | VIP9 | cero | lp_rebate | retail | aceptadas/v | llenado pasivo |
|---|---|---|---|---|---|---|---|
| t3_T3 | offline | −15,7 [−19,8; −11,6] | +11,6 | −15,7 | — | 5,9 ejec. | — |
| t3_T3 | replay R2 | −16,4 [−20,5; −12,3] | +11,0 [+8,1; +14,4] | −16,4 | −108,3 | 5,95 | — |
| t3_T3 | replay R1 | −15,7 [−19,7; −11,7] | +11,8 [+8,7; +15,2] | −15,7 | −107,6 | 5,95 | — |
| t3_T4 | offline | −5,5 [−11,4; +0,3] | +3,2 | +4,7 | — | 3,3 ejec. (24,8 acept.) | 0,63 |
| t3_T4 | replay R2 | −8,9 [−14,9; −3,0] | −0,2 [−5,3; +5,2] | +1,2 [−3,9; +6,8] | −65,9 | 6,06 | 0,54 |
| t3_T4 | replay R1 | −5,3 [−11,3; +0,7] | +4,3 [−1,2; +10,3] | +9,2 [+3,4; +15,7] | −77,0 | 5,43 | 0,78 |
| t3_T5 | offline | −256,8 [−325,2; −192,7] | +81,8 | −256,8 | — | 73,6 ejec. | — |
| t3_T5 | replay R2 | −264,1 [−334,1; −198,3] | +76,6 [+55,0; +99,4] | −264,1 | −1 404,4 | 74,0 | — |
| t3_T5 | replay R1 | −255,8 [−323,3; −192,2] | +84,8 [+61,3; +109,7] | −255,8 | −1 396,1 | 74,0 | — |

Contrastes de la misma regla con otra acción (replay R2, VIP9): t3_T3 con la salida de la base −29,3; t3_T4 a mercado
con la salida de la base −99,3 y a mercado con salida a 30 s −16,2; t3_T5 con la salida de la base −1 225,1.

Referencias de desarrollo (R2, 97 ventanas, VIP9): T3 sin filtrar −1 213 bp/ventana (294 op/v, bruta +0,47 bp/op);
T4 −4 110 (907 op/v, +0,07); T5 −22 384 (5 081 op/v, +0,19). track0: 0 (abstenerse siempre).

Advertencias declaradas: (i) la etiqueta offline de t3_T4 es optimista frente al replay R2 (llenado 0,54 frente a
0,63; la salida pasiva es la etiqueta menos exacta), por eso se dan las dos cifras; (ii) `ret300 > 14` y
`basis_bp > −3,40` son condiciones de régimen cuya distribución puede cambiar en la evaluación (en particular, la regla
de T5 puede aceptar casi todo o casi nada); (iii) en desarrollo ningún programa tiene PnL media positiva con VIP9 en
ningún entorno; (iv) en R3 el llenado pasivo lo decide el motor de casamiento, que en la sesión R3 de desarrollo de
track2 llenó menos que la cola de R2 (PREREG de track2, H4).

## 6. Hipótesis y predicciones

**Configuración común.** Métrica: PnL neta media por ventana (bp del nocional del clip) sobre las 83 ventanas de
evaluación. Titular: R3 con VIP9. IC 95 % y p = P_bootstrap(diferencia ≤ 0) por bootstrap de bloques de días
(B = 10 000, semilla 20261111), tal como los produce `mlfcommon.official report` (`tab_pnl.csv`, `tab_delta.csv`).
Contrastes unilaterales en el sentido indicado; Holm según §4.

**Confirmatorias:**

- **H1 (frente a la señal sin filtrar), por base B ∈ {T3, T4, T5}:** media(t3_B − B sin filtrar) > 0, diferencia
  emparejada por ventana, VIP9, R3. *Predicción: se confirma en las tres bases* (desarrollo: −16 frente a −1 213; −9
  frente a −4 110; −264 frente a −22 384).
- **H2 (frente a la línea base track0), por base:** media(t3_B − t0_B) > 0, emparejada, VIP9, R3. track0 congeló
  `reject_all` en las tres bases (FROZEN de track0 `dad39d02…`), así que t0_B ≡ 0 y H2 coincide numéricamente con H3;
  se mantiene como contraste propio porque es el que pide el estudio. *Predicción: no se confirma en ninguna base;* se
  predice además que t3_B queda **por debajo** de track0 en las tres (IC de la diferencia por debajo de 0 en T3 y T5;
  en T4 puede contener 0).
- **H3 (rentabilidad), por base:** media(t3_B) > 0 con VIP9 en R3 (IC 95 % por encima de 0 tras Holm). *Predicción
  declarada: no se confirma en ninguna base.*
- **H5 (mecanismo de horizonte y régimen: ventaja bruta capturable), para t3_T3 y t3_T5:** media(t3_B) > 0 **sin
  comisión** (tabla `zero`) en R3. *Predicción: se confirma en las dos* (desarrollo, replay R2: +11,0 [8,1; 14,4] y
  +76,6 [55,0; 99,4]). Si se confirma, la regla y el horizonte de 30 s seleccionan fuera de muestra señales con ventaja
  bruta positiva, aunque inferior al coste tomador; si no, la ventaja condicional de desarrollo era del periodo.

**Descriptivas (sin prueba):**

- **H4 (concordancia):** ρ de Spearman y τ_b entre R2 y R3 (y entre todos los pares de entornos) del orden de las 6
  entradas {t3_T3, t3_T4, t3_T5, T3, T4, T5} con VIP9, con su IC (`tab_rho.csv`). Predicción: alta (≥ 0,8), porque el
  orden lo fijan sobre todo la rotación y la base.
- **H6 (régimen de llenado de t3_T4):** llenado pasivo de la entrada (`passive_entry_fill`) por entorno y PnL con
  lp_rebate. Predicción: llenado R1 > R2 ≥ R3 y PnL con lp_rebate más alta en R1 que en R2 y R3 (desarrollo: 0,78
  frente a 0,54; +9,2 frente a +1,2).
- PnL por entorno (R1, R2, R3sh1, R3sh2, R3) y tabla de comisión (retail, VIP9, lp_rebate, cero) con IC; tasa de
  aceptación, tamaño medio, entradas gestionadas, llenado pasivo y conversiones (`tab_accept.csv`); diferencias frente
  a la base sin filtrar y a track0 en todos los entornos y tablas.

**Mecanismos (estado al congelar).** En desarrollo, sobre el markout del mid a 5 s en la dirección de la señal (M1–M6)
o sobre el bruto condicionado al llenado (M7–M11), con Romano–Wolf (DISENO.md I2, I10; `runs/hypotheses*/`):

| Mecanismo | Base | Estado en desarrollo |
|---|---|---|
| M1 cola/profundidad consumida fina | T3 | sobrevive (Δ +0,26 / +0,32 bp; p RW < 0,001) |
| M3 cola fina + flujo | T5 | sobrevive (Δ +0,30; p < 0,001) |
| M4 confirmación cruzada (el perp confirma en T3/T5; el libro confirma el adelanto del perp en T4) | T3, T4, T5 | sobrevive (Δ +0,14 / +0,93 / +0,13; p < 0,001) |
| M2 ráfaga de volatilidad | T4 | rechazado (signo contrario) |
| M5 novedad, M6 volumen alto, M2x vol_ratio alto | T5 | sobreviven solo en T5 (p < 0,001); en T3 y T4 nulos (p ≥ 0,99) |
| M7–M11 ejecución pasiva no adversa (cola propia fina, spread > 1, señal fresca, volatilidad, desequilibrio, flujo, adelanto grande) | T3, T4, T5 | **nulos** en los 32 contrastes (pasiva − mercado = −0,5 a −1,8 bp por operación llenada; p RW = 1,000); M7 solo sube el llenado |
| Nuevo, de la búsqueda: régimen de actividad y horizonte de 30 s | T3, T5 | la bruta por operación sube de 0,2–0,5 a 1,0–1,6 bp; se contrasta con H5 |

Advertencia: el markout del mid de M1/M3 no es capturable por un tomador de 0,1 BTC en los regímenes de profundidad
fina (I11): su ventaja realizada es ≈ la de la base. En la evaluación, M1–M11 solo se recalculan (mismo código y
definiciones; sobrevive si conserva el signo en las 83 ventanas) si el coordinador genera, después de esta congelación,
un conjunto de eventos de evaluación con el código del arnés; si no, se informan como «no evaluados» y la prueba de
mecanismo fuera de muestra es H5 (más H6, descriptiva).

## 7. Criterios de éxito

- **Éxito pleno:** H3 confirmada en al menos una base, con H1 confirmada en esa base. (No se espera.)
- **Éxito parcial:** H1 confirmada en las tres bases y H5 confirmada en al menos una; H3 no. (Es lo que se predice.)
- **Resultado nulo:** H1 no confirmada en alguna base, o H5 no confirmada en ninguna. Se informa igualmente con IC.
- Respecto a la pregunta del estudio (rentabilidad con VIP9): éxito solo si H3 se confirma; la predicción es que no.

## 8. Protocolo de evaluación y atajo «nunca opera»

- Ninguna de las tres entradas es `{"builtin": "reject_all"}`: todas operan en desarrollo (≈ 6, 6 y 74 aceptadas por
  ventana). Por tanto **el atajo «nunca opera» no se aplica**: cada entrada corre completa en R1, R2, R3sh1, R3sh2 y
  R3 en las 83 ventanas (3 × 83 = 249 sesiones R3, ≈ 11 min cada una). Si en la evaluación un programa no acepta ningún
  evento en alguna ventana (posible con la regla de régimen de T5), esa ventana se evalúa igual y cuenta con su PnL
  realizada; no se sustituye nada.
- Regla general, que se suscribe tal como la aprobó la coordinación (HARNESS.md §6): el atajo solo vale para una
  entrada cuyo filtro sea literalmente `reject_all`; corre R3 en 5 ventanas de verificación (índices 0, 17, 34, 51 y
  68), exige `log_hash` igual al de la sombra, PnL exactamente 0 y ningún llenado, y si algo falla se añaden las 83
  sesiones R3. Cualquier filtro que opere, aunque sea raramente, corre completo.
- Las referencias (T3, T4 y T5 sin filtrar; track0) son las del evaluador común. Cada trabajo verifica `FROZEN`, el
  sha256 de `official.json` en este documento, el módulo y los artefactos.

## 9. Riesgos y desviaciones posibles

- Deriva de régimen (`ret300`, `basis_bp`): puede cambiar la tasa de aceptación en un orden de magnitud. Se informa la
  aceptación por entorno; no se reajusta nada.
- Llenado pasivo de t3_T4 en R3 distinto del de R1 y R2: se informa con H6.
- Cualquier fallo del lanzador o sesión no reproducible se declara en RESULTS.md con su motivo.
