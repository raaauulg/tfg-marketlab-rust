# Resultados de track2-rl (evaluación oficial, 83 ventanas, 16 oct – 7 nov 2026)

> **Nota:** tablas oficiales generadas por el evaluador común.
>
> - La evaluación la corrió track0 con `mlfcommon.official`, en el lote `b2_track2`: 83 ventanas en R1, R2, R3sh1, R3sh2 y R3, y 415 sesiones R3 completas.
> - Este documento se redactó a partir de las tablas oficiales del evaluador común, siguiendo el formato del PREREG de track2.
> - Fuente: `common/runs/official/track2-rl/report/`, con los ficheros tab_pnl, tab_delta, tab_envdiff, tab_rho, tab_accept y meta.json.
> - IC 95 %: bootstrap de bloques de días, B = 10 000, semilla 20261111.
> - Unidad: pb del nocional del clip por ventana de 6 h.
> - Las 83 sombras reprodujeron el `log_hash` del estudio 1 y no falta ninguna celda.
> - Las referencias de track0, que nunca opera, usan su atajo verificado: 15 de 15 sesiones R3 iguales a la sombra; véase track0/RESULTS.md §2.

## 0. Qué se evaluó

- **PREREG.md congelado:** sha256 `e4af1a5ee93ff5c485c3826f9f00a4e70bc37292701a5add1891a5b3077d7acd`, que coincide con FROZEN; `official.json` 9e17fe90…, fijado en el PREREG; ambas cosas se comprobaron antes de lanzar.
- **Cinco entradas:**
  - t2_T3, t2_T4 y t2_T5: la política principal, ridge por brazo sobre el espacio v2 con margen de 2 pb;
  - t2_T5_x: la misma política sin margen, aprendida con el modelo de cola de R2;
  - t2_T5_r1: sin margen, aprendida con el modelo de toque de R1.
- **Referencias:** las bases sin filtrar (estudio 1), track0 y «nunca operar», que vale 0.

## 1. Veredictos de las hipótesis (PREREG §3)

| Hipótesis | Predicción preregistrada | Resultado (VIP9, R3 salvo que se indique) | Veredicto |
|---|---|---|---|
| H1: neto > 0 con IC que excluye 0 (t2_T3/T4/T5) | no se cumple | t2_T3 −0,06 [−0,37; 0,34]; t2_T4 +0,57 [−0,07; 1,42]; t2_T5 +0,12 [0,00; 0,37] (1 operación en 83 ventanas) | **no se cumple** (como se predijo) |
| H2: mejor que la base y no inferior a track0 (margen −10) | se cumple en los 6 contrastes | frente a la base: +1302,8 / +3104,4 / +8670,5, p < 10⁻⁴; frente a track0: −0,06 [−0,37; 0,34] / +0,57 [−0,07; 1,42] / +0,12 [0,00; 0,37], límite inferior > −10 | **se cumple en los 6** tras Holm (como se predijo) |
| H3: IC dentro de [−10, +10] | se cumple | los tres IC de H1 están dentro | **se cumple** (como se predijo) |
| H4a (t2_T5_x): neto(R1) − neto(R2) < 0 | se cumple | −428,7 [−482,1; −368,8], p < 10⁻⁴ | **se cumple** tras Holm (como se predijo) |
| H4b (t2_T5_x): neto(R3) − neto(R2) < 0 | NO se cumple; además neto(R3) ≈ neto(R2) ±20 | +23,4 [17,9; 28,9]: R3 pierde menos que R2 | **no se cumple** (como se predijo), pero la diferencia supera los ±20 pb previstos |
| H4, llenado pasivo | R3 ≤ R2 ≪ R1 | R3 0,23 %, R2 1,00 %, R1 44,7 % | se cumple |
| H5 (t2_T5_r1): IC de R2 − R1 y de R3 − R1 dentro de [−10, +10] | se cumple | R2 − R1 = +5,6 [2,5; 9,1] (dentro); R3 − R1 = +7,5 [3,0; 12,5] (sale por arriba) | **no se cumple** (la mitad R3 − R1 falla) |
| H6: ρ(R2, R3) del ranking de las 5 entradas | ≥ 0,8 (descriptivo) | ρ = 0,67, τ_b = 0,53, con empates a 0 en R2 de t2_T3 y t2_T5 | por debajo de lo previsto (descriptivo) |

**Pruebas:**

- Holm sobre H2 (6 contrastes unilaterales, α = 0,05):
  - superioridad frente a la base: p_bootstrap < 10⁻⁴ en los tres;
  - no inferioridad frente a track0: P_bootstrap(diferencia ≤ −10) = 0 en los tres.
- Holm sobre H4–H5:
  - H4a: p < 10⁻⁴, se rechaza;
  - H4b: p = P(diferencia ≥ 0) = 1, no se rechaza;
  - H5 se juzga por inclusión del IC 95 %, como fija el PREREG.

## 2. PnL neta por entorno y comisión (media por ventana, pb del nocional del clip, IC 95 % por días)

### Comisión vip9

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t2_T3 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | −0,5 [−1,2; 0,3] | −0,3 [−0,8; 0,3] | −0,1 [−0,4; 0,3] |
| t2_T4 | −0,0 [−0,7; 0,7] | −0,0 [−0,6; 0,7] | 0,5 [−0,8; 1,7] | 0,1 [−0,6; 0,9] | 0,6 [−0,1; 1,4] |
| t2_T5 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,4 [0,0; 1,3] | 0,1 [0,0; 0,4] | 0,1 [0,0; 0,4] |
| t2_T5_x | −461,5 [−517,8; −397,9] | −32,9 [−38,5; −27,1] | −352,3 [−390,6; −309,1] | −13,9 [−17,2; −10,9] | −9,4 [−12,3; −6,9] |
| t2_T5_r1 | −13,1 [−19,6; −7,2] | −7,4 [−12,0; −3,4] | −32,3 [−43,0; −22,0] | −8,6 [−13,3; −4,8] | −5,6 [−10,2; −1,9] |
| T3 sin filtrar | −1 175,4 | −1 202,8 | −1 308,5 | −1 338,0 | −1 302,8 |
| T4 sin filtrar | −4 007,3 | −4 082,4 | −3 033,4 | −3 084,7 | −3 103,8 |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9 438,3 | −9 836,4 | −8 670,4 |

### Comisión zero

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t2_T3 | 0,0 [0,0; 0,1] | 0,0 [0,0; 0,0] | 0,3 [−0,3; 1,0] | 0,2 [−0,2; 0,7] | 0,3 [−0,0; 0,7] |
| t2_T4 | 0,2 [−0,4; 1,0] | 0,2 [−0,4; 1,0] | 1,0 [−0,2; 2,3] | 0,3 [−0,3; 1,2] | 0,8 [−0,0; 1,7] |
| t2_T5 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,5 [0,0; 1,5] | 0,2 [0,0; 0,5] | 0,2 [0,0; 0,5] |
| t2_T5_x | 115,8 [95,6; 134,2] | −10,5 [−13,4; −7,6] | 170,6 [151,1; 189,7] | −5,8 [−8,2; −3,9] | −3,1 [−5,1; −1,2] |
| t2_T5_r1 | 5,3 [0,6; 10,3] | −2,4 [−5,3; 0,3] | 58,4 [44,4; 73,9] | −4,2 [−7,0; −2,0] | −2,7 [−6,0; −0,2] |
| T3 sin filtrar | 167,5 | 140,2 | 231,9 | 202,4 | 205,4 |
| T4 sin filtrar | 128,5 | 53,4 | 471,7 | 420,3 | 428,3 |
| T5 sin filtrar | 1 362,8 | 1 046,9 | 1 306,8 | 907,2 | 1 010,7 |

### Comisión lp_rebate

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t2_T3 | 0,1 [0,0; 0,2] | 0,0 [0,0; 0,0] | 0,2 [−0,4; 1,0] | −0,3 [−0,8; 0,3] | −0,0 [−0,3; 0,4] |
| t2_T4 | 0,1 [−0,4; 0,8] | 0,0 [−0,5; 0,8] | 0,7 [−0,5; 2,0] | 0,1 [−0,6; 0,9] | 0,6 [−0,1; 1,5] |
| t2_T5 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,4 [0,0; 1,3] | 0,1 [0,0; 0,4] | 0,1 [0,0; 0,4] |
| t2_T5_x | 171,6 [136,6; 207,7] | −17,5 [−21,4; −13,6] | 255,0 [220,5; 287,4] | −8,2 [−10,7; −6,0] | −5,3 [−7,6; −3,4] |
| t2_T5_r1 | 6,2 [0,4; 12,2] | −4,3 [−7,7; −1,4] | 71,5 [61,9; 80,6] | −5,7 [−9,2; −2,8] | −3,6 [−7,3; −0,7] |
| T3 sin filtrar | −1 175,4 | −1 202,8 | −1 308,5 | −1 338,0 | −1 302,8 |
| T4 sin filtrar | −4 007,3 | −4 082,4 | −3 033,4 | −3 084,7 | −3 103,8 |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9 438,3 | −9 836,4 | −8 670,4 |

### Comisión retail

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t2_T3 | −0,2 [−0,6; 0,0] | 0,0 [0,0; 0,0] | −5,0 [−7,5; −2,8] | −2,2 [−3,7; −0,9] | −1,2 [−2,2; −0,3] |
| t2_T4 | −1,2 [−2,4; −0,2] | −0,8 [−1,9; 0,1] | −1,9 [−4,1; −0,1] | −0,7 [−1,7; 0,1] | −0,2 [−0,9; 0,3] |
| t2_T5 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,2 [0,0; 0,7] | −0,1 [−0,2; 0,0] | −0,1 [−0,2; 0,0] |
| t2_T5_x | −4 132,9 [−4 664,0; −3 540,8] | −149,7 [−173,1; −127,0] | −3 770,3 [−4 164,3; −3 328,3] | −56,7 [−67,7; −46,0] | −42,1 [−52,9; −32,0] |
| t2_T5_r1 | −127,8 [−183,6; −74,1] | −33,2 [−55,3; −15,3] | −620,8 [−746,9; −501,0] | −31,7 [−47,3; −17,6] | −20,7 [−33,2; −10,2] |
| T3 sin filtrar | −5 671,5 | −5 698,8 | −6 465,5 | −6 495,0 | −6 352,0 |
| T4 sin filtrar | −17 853,2 | −17 928,4 | −14 767,6 | −14 818,9 | −14 928,7 |
| T5 sin filtrar | −104 321,2 | −104 637,1 | −45 411,0 | −45 804,1 | −41 080,7 |


## 3. Comparación con la base sin filtrar y con track0 (diferencias emparejadas, VIP9, R3)

| Entrada | Frente a la base sin filtrar | Frente a track0 (= 0) |
|---|---|---|
| t2_T3 | +1302,8 [1194,6; 1403,9] | −0,06 [−0,37; 0,34] |
| t2_T4 | +3104,4 [2927,3; 3279,2] | +0,57 [−0,07; 1,42] |
| t2_T5 | +8670,5 [7523,6; 9792,7] | +0,12 [0,00; 0,37] |
| t2_T5_x | +8660,9 [7513,4; 9783,3] | −9,45 [−12,33; −6,86] |
| t2_T5_r1 | +8664,8 [7519,8; 9785,2] | −5,59 [−10,17; −1,94] |

Las mismas diferencias para el resto de entornos y comisiones están en `tab_delta.csv`.

Las tres entradas principales están a menos de 1 pb por ventana de no operar, en cualquier entorno, porque casi no operan:

- t2_T3: de 0,06 a 0,47 aceptaciones por ventana;
- t2_T4: de 0,10 a 0,23;
- t2_T5: una sola operación en las 83 ventanas, que da +9,9 pb en R3.

## 4. Concordancia entre entornos

**H6, sobre las 5 entradas de track2 (VIP9):**

- ρ(R2, R3) = 0,67 y τ_b = 0,53.
- ρ(R1, R3) = 0,60.

El orden de las dos sondas (t2_T5_x por debajo de t2_T5_r1, ambas por debajo de las principales) se mantiene en todos los entornos. Lo que baja la ρ es el orden de las tres principales, que están casi empatadas cerca de 0 y que en R2 empatan exactamente (t2_T3 y t2_T5 valen 0).

**ρ sobre las 11 entradas del informe** (track2, track0 y bases sin filtrar), con IC 95 % en `tab_rho.csv`:

| Comisión | R2~R3 | R1~R3 | R3sh2~R3 | R3sh1~R3 |
|---|---|---|---|---|
| VIP9 | 0,82 | 0,75 | 0,99 | 1,00 |
| Sin comisión | 0,95 | 0,52 | 1,00 | 0,54 |

Sin comisión, R1 y R3sh1 (reglas de toque) rompen el orden, porque premian la sonda pasiva t2_T5_x.

## 5. Actividad, llenados pasivos y transferencia

| Entrada | Entorno | Eventos/ventana | Aceptados/ventana | Tasa de aceptación | Entradas pasivas/ventana | Llenado pasivo |
|---|---|---|---|---|---|---|
| t2_T3 | R1 | 376,6 | 0,06 | 0,015 % | 0,06 | 20,00 % |
| t2_T3 | R2 | 376,7 | 0,06 | 0,015 % | 0,06 | 0,00 % |
| t2_T3 | R3sh1 | 431,8 | 0,47 | 0,109 % | 0,35 | 42,00 % |
| t2_T3 | R3sh2 | 432,2 | 0,47 | 0,109 % | 0,35 | 0,00 % |
| t2_T3 | R3 | 431,6 | 0,40 | 0,094 % | 0,33 | 0,00 % |
| t2_T4 | R1 | 951,3 | 0,10 | 0,014 % | 0,06 | 60,00 % |
| t2_T4 | R2 | 951,3 | 0,10 | 0,014 % | 0,06 | 20,00 % |
| t2_T4 | R3sh1 | 801,5 | 0,20 | 0,032 % | 0,18 | 70,83 % |
| t2_T4 | R3sh2 | 803,7 | 0,23 | 0,034 % | 0,19 | 8,33 % |
| t2_T4 | R3 | 804,1 | 0,19 | 0,028 % | 0,17 | 16,67 % |
| t2_T5 | R1 | 9 591,0 | 0,00 | 0,000 % | 0,00 | — |
| t2_T5 | R2 | 9 591,0 | 0,00 | 0,000 % | 0,00 | — |
| t2_T5 | R3sh1 | 3 649,1 | 0,01 | 0,000 % | 0,00 | — |
| t2_T5 | R3sh2 | 3 649,1 | 0,01 | 0,000 % | 0,00 | — |
| t2_T5 | R3 | 3 648,9 | 0,01 | 0,000 % | 0,00 | — |
| t2_T5_x | R1 | 5 423,5 | 494,71 | 21,619 % | 494,71 | 44,68 % |
| t2_T5_x | R2 | 7 773,7 | 1715,11 | 31,905 % | 1715,11 | 1,00 % |
| t2_T5_x | R3sh1 | 1 970,6 | 411,18 | 42,949 % | 411,17 | 46,22 % |
| t2_T5_x | R3sh2 | 2 967,8 | 1009,63 | 48,537 % | 1009,61 | 0,37 % |
| t2_T5_x | R3 | 2 962,8 | 1002,06 | 48,240 % | 1002,04 | 0,23 % |
| t2_T5_r1 | R1 | 9 377,7 | 27,49 | 0,298 % | 27,49 | 22,17 % |
| t2_T5_r1 | R2 | 9 523,5 | 29,49 | 0,310 % | 29,49 | 6,48 % |
| t2_T5_r1 | R3sh1 | 3 169,3 | 159,86 | 5,092 % | 159,86 | 20,89 % |
| t2_T5_r1 | R3sh2 | 3 552,7 | 184,39 | 5,145 % | 184,39 | 0,57 % |
| t2_T5_r1 | R3 | 3 547,8 | 182,76 | 5,104 % | 182,76 | 0,37 % |

**Diferencias entre entornos de las sondas** (VIP9, emparejadas; `tab_envdiff.csv`):

| Sonda | R1 − R2 | R3 − R2 | R3 − R1 | R3 − R3sh2 |
|---|---|---|---|---|
| t2_T5_x | −428,7 [−482,1; −368,8] | +23,4 [17,9; 28,9] | +452,1 [389,5; 507,4] | +4,5 [1,7; 7,3] |
| t2_T5_r1 | −5,6 [−9,1; −2,5] | +1,9 [−0,8; 4,7] | +7,5 [3,0; 12,5] | +3,0 [0,7; 5,3] |

**Lectura de la transferencia:**

1. **La política aprendida con la cola de R2 (t2_T5_x) es la que más depende de las reglas de llenado.**
   - Con las reglas de toque se llena el 45 % de sus entradas pasivas y pierde −461,5 en R1 y −352,3 en R3sh1.
   - Con el modelo de cola o el motor de casamiento se llena el 0,2–1 % y pierde −32,9 en R2, −13,9 en R3sh2 y −9,4 en R3.
   - Sin comisión, el toque la hace parecer rentable (+115,8 en R1 y +170,6 en R3sh1). Es el artefacto de llenado que el PREREG anticipaba.
2. **R3 se parece a R2/R3sh2, no a R1, en llenados pasivos:** 0,23 % frente a 1,0 % y 0,37 %. Es lo que preveía H4b. La diferencia R3 − R2 de t2_T5_x (+23,4) sale mayor que los ±20 previstos porque en R3 hay menos eventos (2963 frente a 7774 por ventana: la señal T5 dispara menos sobre el mercado simulado) y aún menos llenados.
3. **La política aprendida con R1 (t2_T5_r1) transfiere mejor**, con diferencias de un solo dígito entre entornos, pero no lo bastante para H5: R3 − R1 = +7,5 con límite superior 12,5.
   - Su tasa de aceptación sube del 0,3 % en R1/R2 al 5,1 % en R3 y R3sh: sus rasgos se distribuyen distinto sobre el mercado simulado.
   - Aun así, la pérdida en R3 es pequeña (−5,6) porque casi no se llena (0,37 %).

## 6. Lo aprendido (adelanto del desarrollo; se contrasta con lo anterior)

1. Las señales T3/T4/T5 llevan ≈ 0,5–1,4 pb de bruto por operación en cualquier horizonte, frente a 4,6 pb de
   comisión taker/taker (2,2 maker/maker). Ningún brazo del espacio v2 tiene esperanza positiva a VIP9; la mejor
   política aprendida es abstenerse. Resultado nulo, coincidente con track0.
2. Las entradas pasivas en el lado de la señal se llenan poco (R2: 11–23 % en 5 s) y, cuando se llenan, el precio
   ya ha ido en contra (−0,7 a −2,2 pb por operación llenada): selección adversa que las hace negativas incluso sin
   comisión.
3. Transferencia: un filtro aprendido con el modelo de cola de R2 explota la rareza de los llenados pasivos (órdenes
   casi gratis) y pierde más de un orden de magnitud más donde las órdenes pasivas se llenan (R1: −566 frente a −40
   pb/ventana en desarrollo). El aprendido con R1 ve la selección adversa y transfiere. El entorno de entrenamiento
   importa más que el aprendiz.
4. Metodología: en R1/R2 el «bandido» es un problema de información completa (todas las alternativas se valoran desde
   la cinta); el método directo con margen y la selección por cota inferior bastan y son transparentes; los árboles
   sufren la maldición del optimizador en los horizontes largos.

**Contraste con la evaluación oficial** (añadido por track0):

- Los puntos 1 y 2 se confirman: la PnL de las principales es ≈ 0, y el llenado pasivo en R2 y R3 es ≤ 1 %.
- El punto 3 se confirma en R1 frente a R2: −461,5 frente a −32,9. Pero el motor de agentes (R3) castiga aún menos que R2 a la política «pasiva barata», porque llena todavía menos.
- La transferencia R1 → R3 de la política aprendida con R1 es aceptable pero no cumple el margen de ±10 pb de H5.
