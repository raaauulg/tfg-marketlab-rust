# Resultados de track3-discovery (evaluación oficial, 83 ventanas, 16 oct – 7 nov 2026)

> **Nota:** tablas oficiales generadas por el evaluador común.
>
> - La evaluación la corrió track0 con `mlfcommon.official`, en el lote `b4_track3`: 83 ventanas en R1, R2, R3sh1, R3sh2 y R3, y 249 sesiones R3 completas, sin atajo.
> - Este documento se redactó a partir de las tablas oficiales del evaluador común, siguiendo el PREREG de track3 (§6–§7) y la estructura de `RESULTS_borrador.md`.
> - Las secciones de desarrollo (§2, §4 en su parte de desarrollo, §5 y §6) se copian del borrador sin cambios.
> - Fuente: `common/runs/official/track3-discovery/report/`, con los ficheros tab_pnl, tab_delta, tab_envdiff, tab_rho, tab_accept y meta.json.
> - IC 95 % y p = P_bootstrap(diferencia ≤ 0): bootstrap de bloques de días, B = 10 000, semilla 20261111.
> - Unidad: bp del nocional del clip (0,1 BTC) por ventana de 6 h.
> - No falta ninguna celda. Las 83 sombras son las comunes, verificadas contra el `log_hash` del estudio 1.
> - Las referencias de track0 (`reject_all`) usan su atajo verificado: 15 de 15 sesiones; véase track0/RESULTS.md §2.

**Congelación.** Antes de lanzar se comprobó:

- que FROZEN coincide con el sha256 de PREREG.md: `dd58d081fa4fc1433a7b7d00e499553a5123319065ea3106ee160d96c378969d`;
- que el PREREG fija el sha256 de `official.json`: `c5eee8d37c9be3718305cf177549c99520628a76794c594ed60d33375b91f713`.

Cada trabajo verificó además el módulo y los artefactos.

## 1. Resumen

- **Pregunta:** ¿puede un filtro interpretable (programa booleano más acción de ejecución) hacer rentables con VIP9 las señales T3, T4 y T5 en R1, R2 y R3? ¿Y qué mecanismos concentran la ventaja?
- **Respuesta de la evaluación oficial:** no. Las tres entradas pierden con VIP9 en todos los entornos.
  - t3_T3: −24,9 [−30,8; −19,2] en R3.
  - t3_T4: −10,6 [−16,4; −5,6].
  - t3_T5: −681,2 [−835,5; −526,5].
- **Lo que sí ocurre:**
  - Las tres recortan la pérdida de la base sin filtrar entre uno y dos órdenes de magnitud (H1).
  - Las reglas de régimen con horizonte de 30 s (t3_T3 y t3_T5) conservan fuera de muestra una ventaja bruta positiva sin comisión (H5): 1,2 y 1,4 pb por operación en R3, frente a 0,6 y 0,5 de su base. Pero esa ventaja es inferior a los 4,6 pb de comisión taker.
- **Criterio de éxito (PREREG §7): éxito parcial**, que es lo que se predijo. H1 se confirma en las tres bases y H5 en las dos en que se contrasta; H3 no se confirma.

## 2. Programas finales (PREREG §2)

Desarrollo (97 ventanas, R2; bp del nocional del clip por ventana; IC 95 % por días):

| Programa | Regla | Acción | op/ventana | VIP9 replay | cero replay | lp_rebate replay | PBO(edge) |
|---|---|---|---|---|---|---|---|
| t3_T3 | gap2 < −0,52 ∧ ret300 > 14,0 | mercado, salida 30 s | 5,9 | −16,4 [−20,5; −12,3] | +11,0 | −16,4 | 0,38 |
| t3_T4 | spread_frac1 < 0,9933 ∧ vol_ratio > 1,21 | pasiva 5 s, salida pasiva 30 s | 6,1 acept., 0,54 llenado | −8,9 [−14,9; −3,0] | −0,2 | +1,2 | 0,18 |
| t3_T5 | basis_bp > −3,40 | mercado, salida 30 s | 74,0 | −264,1 [−334,1; −198,3] | +76,6 | −264,1 | 0,17 |

Bases sin filtrar (desarrollo, R2, VIP9): T3 −1 213, T4 −4 110, T5 −22 384 bp/ventana.

## 3. Evaluación oficial (83 ventanas, 16 oct – 7 nov)

### 3.1 Veredictos de las hipótesis (PREREG §6)

| Hipótesis | Predicción preregistrada | Resultado (VIP9, R3 salvo que se indique) | Veredicto |
|---|---|---|---|
| H1-T3: t3_T3 − T3 sin filtrar > 0 | se confirma | +1277,9 [1168,7; 1379,3], p < 10⁻⁴ | **confirmada** tras Holm |
| H1-T4 | se confirma | +3093,2 [2917,1; 3266,9], p < 10⁻⁴ | **confirmada** |
| H1-T5 | se confirma | +7989,1 [6981,7; 9000,6], p < 10⁻⁴ | **confirmada** |
| H2-T3: t3_T3 − t0_T3 > 0 | no se confirma; además, por debajo de track0 | −24,9 [−30,8; −19,2], p = 1 | **no se confirma**; por debajo de track0 (como se predijo) |
| H2-T4 | no se confirma (el IC puede contener 0) | −10,6 [−16,4; −5,6], p = 1 | **no se confirma**; el IC queda entero por debajo de 0 |
| H2-T5 | no se confirma; por debajo de track0 | −681,2 [−835,5; −526,5], p = 1 | **no se confirma**; por debajo de track0 (como se predijo) |
| H3-T3/T4/T5: PnL > 0 | no se confirma | −24,9 / −10,6 / −681,2; todos los IC por debajo de 0 | **no se confirma** en ninguna base (como se predijo) |
| H5-T3: PnL sin comisión > 0 | se confirma | +8,94 [5,31; 12,87], p < 10⁻⁴ | **confirmada** tras Holm (2 contrastes) |
| H5-T5 | se confirma | +306,5 [240,8; 370,9], p < 10⁻⁴ | **confirmada** |
| H4 (descriptiva): ρ(R2, R3) ≥ 0,8 | alta | ρ = 1,00 y τ_b = 1,00 sobre las 6 entradas (t3_T3/T4/T5 y T3/T4/T5) | se cumple |
| H6 (descriptiva): llenado R1 > R2 ≥ R3 y lp_rebate más alto en R1 | se cumple | llenado 78,0 % / 67,1 % / 27,2 %; lp_rebate −2,89 / −6,81 / −4,42 | se cumple |

**Pruebas:**

- **Holm sobre la familia {H1, H2, H3} × {T3, T4, T5}** (9 contrastes unilaterales, α = 0,05):
  - se rechazan los tres H1 (p < 10⁻⁴);
  - ninguno de H2 ni H3 (p = 1). Como t0_B ≡ 0, H2 y H3 coinciden numéricamente, tal como se declaró.
- **Holm sobre {H5-T3, H5-T5}:** se rechazan ambos (p < 10⁻⁴).

**Criterio de la pregunta del estudio:** rentabilidad con VIP9, es decir, H3. **No se cumple.**

### 3.2 PnL neta por entorno y comisión (media por ventana, IC 95 % por días)
#### Comisión vip9

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t3_T3 | −19,39 [−23,91; −15,05] | −20,11 [−24,83; −15,58] | −25,84 [−31,95; −20,08] | −26,81 [−33,13; −20,80] | −24,87 [−30,85; −19,22] |
| t3_T4 | −12,42 [−17,91; −7,82] | −14,51 [−20,19; −9,41] | −7,98 [−12,12; −4,30] | −12,63 [−18,28; −7,64] | −10,58 [−16,40; −5,59] |
| t3_T5 | −554,50 [−785,72; −350,50] | −570,36 [−807,61; −360,62] | −620,36 [−759,54; −482,72] | −676,98 [−826,02; −528,55] | −681,25 [−835,45; −526,54] |
| T3 sin filtrar | −1 175,4 | −1 202,8 | −1 308,5 | −1 338,0 | −1 302,8 |
| T4 sin filtrar | −4 007,3 | −4 082,4 | −3 033,4 | −3 084,7 | −3 103,8 |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9 438,3 | −9 836,4 | −8 670,4 |

#### Comisión zero

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t3_T3 | 5,93 [2,49; 10,10] | 5,21 [1,90; 9,29] | 8,03 [4,80; 11,93] | 7,07 [3,98; 10,84] | 8,94 [5,31; 12,87] |
| t3_T4 | −5,97 [−9,73; −2,77] | −8,16 [−12,16; −4,60] | −0,24 [−3,58; 3,07] | −7,47 [−12,05; −3,55] | −5,21 [−9,65; −1,41] |
| t3_T5 | 153,09 [104,15; 204,87] | 137,24 [93,58; 183,30] | 361,23 [284,74; 435,11] | 304,45 [239,97; 367,53] | 306,52 [240,76; 370,88] |
| T3 sin filtrar | 167,5 | 140,2 | 231,9 | 202,4 | 205,4 |
| T4 sin filtrar | 128,5 | 53,4 | 471,7 | 420,3 | 428,3 |
| T5 sin filtrar | 1 362,8 | 1 046,9 | 1 306,8 | 907,2 | 1 010,7 |

#### Comisión lp_rebate

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t3_T3 | −19,39 [−23,91; −15,05] | −20,11 [−24,83; −15,58] | −25,84 [−31,95; −20,08] | −26,81 [−33,13; −20,80] | −24,87 [−30,85; −19,22] |
| t3_T4 | −2,89 [−6,08; 0,01] | −6,81 [−10,23; −3,68] | 4,52 [1,19; 8,29] | −6,78 [−11,19; −3,00] | −4,42 [−8,52; −0,76] |
| t3_T5 | −554,50 [−785,72; −350,50] | −570,36 [−807,61; −360,62] | −620,36 [−759,54; −482,72] | −676,98 [−826,02; −528,55] | −681,25 [−835,45; −526,54] |
| T3 sin filtrar | −1 175,4 | −1 202,8 | −1 308,5 | −1 338,0 | −1 302,8 |
| T4 sin filtrar | −4 007,3 | −4 082,4 | −3 033,4 | −3 084,7 | −3 103,8 |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9 438,3 | −9 836,4 | −8 670,4 |

#### Comisión retail

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t3_T3 | −104,2 [−128,6; −80,8] | −104,9 [−129,5; −81,2] | −139,3 [−171,0; −108,9] | −140,2 [−172,2; −109,7] | −138,1 [−166,9; −109,5] |
| t3_T4 | −60,2 [−81,8; −41,1] | −56,9 [−77,6; −38,5] | −68,2 [−88,9; −49,0] | −46,0 [−61,8; −31,6] | −45,5 [−62,3; −30,6] |
| t3_T5 | −2 923,4 [−4 088,8; −1 877,8] | −2 939,3 [−4 110,2; −1 887,6] | −3 906,5 [−4 752,1; −3 056,5] | −3 962,6 [−4 818,7; −3 101,8] | −3 988,1 [−4 873,8; −3 100,2] |
| T3 sin filtrar | −5 671,5 | −5 698,8 | −6 465,5 | −6 495,0 | −6 352,0 |
| T4 sin filtrar | −17 853,2 | −17 928,4 | −14 767,6 | −14 818,9 | −14 928,7 |
| T5 sin filtrar | −104 321,2 | −104 637,1 | −45 411,0 | −45 804,1 | −41 080,7 |


### 3.3 Diferencias frente a la base sin filtrar y frente a track0 (VIP9, emparejadas)

| Entrada | Frente a | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|---|
| t3_T3 | sin filtrar | 1 156,05 [1 082,09; 1 231,13] | 1 182,69 [1 108,64; 1 257,76] | 1 282,69 [1 176,86; 1 382,96] | 1 311,22 [1 202,56; 1 413,94] | 1 277,95 [1 168,71; 1 379,31] |
| t3_T3 | track0 | −19,39 [−23,91; −15,05] | −20,11 [−24,83; −15,58] | −25,84 [−31,95; −20,08] | −26,81 [−33,13; −20,80] | −24,87 [−30,85; −19,22] |
| t3_T4 | sin filtrar | 3 994,86 [3 744,49; 4 255,41] | 4 067,92 [3 813,44; 4 332,38] | 3 025,37 [2 853,10; 3 199,46] | 3 072,06 [2 897,07; 3 247,83] | 3 093,23 [2 917,13; 3 266,90] |
| t3_T4 | track0 | −12,42 [−17,91; −7,82] | −14,51 [−20,19; −9,41] | −7,98 [−12,12; −4,30] | −12,63 [−18,28; −7,64] | −10,58 [−16,40; −5,59] |
| t3_T5 | sin filtrar | 22 390,02 [20 446,95; 24 161,51] | 22 690,09 [20 673,86; 24 531,59] | 8 817,95 [7 991,49; 9 630,38] | 9 159,42 [8 269,70; 10 035,12] | 7 989,11 [6 981,72; 9 000,65] |
| t3_T5 | track0 | −554,50 [−785,72; −350,50] | −570,36 [−807,61; −360,62] | −620,36 [−759,54; −482,72] | −676,98 [−826,02; −528,55] | −681,25 [−835,45; −526,54] |


**Sin comisión** (R3), el filtro deja de igualar a la base, porque renuncia a la mayor parte de su ventaja bruta total:

| Base | Frente a la base sin filtrar | Frente a track0 |
|---|---|---|
| T3 | −196,4 [−214,5; −179,2] | +8,9 [5,3; 12,9] |
| T4 | −433,5 [−495,3; −372,2] | −5,2 [−9,7; −1,4] |
| T5 | −704,2 [−901,0; −522,8] | +306,5 [240,8; 370,9] |

### 3.4 Ventaja bruta por operación (sin comisión)

Se calcula como la suma de la PnL a comisión cero dividida por las operaciones de ida y vuelta, con operaciones = volumen negociado / (2 × nocional del clip). El IC es un bootstrap por días del cociente. Es lo que contrasta H5 a nivel de operación y lo que el borrador llamaba «ventaja condicional»:

| Entrada | Entorno | bruta/op entrada [IC] | op/ventana | bruta/op base [IC] | op/ventana base |
|---|---|---|---|---|---|
| t3_T3 | R1 | 1,08 [0,52; 1,61] | 5,50 | 0,57 [0,53; 0,63] | 292,0 |
| t3_T3 | R2 | 0,95 [0,39; 1,48] | 5,50 | 0,48 [0,44; 0,52] | 292,0 |
| t3_T3 | R3sh1 | 1,09 [0,73; 1,48] | 7,36 | 0,69 [0,64; 0,75] | 334,9 |
| t3_T3 | R3sh2 | 0,96 [0,60; 1,36] | 7,36 | 0,60 [0,55; 0,66] | 334,9 |
| t3_T3 | R3 | 1,22 [0,77; 1,63] | 7,35 | 0,63 [0,57; 0,69] | 327,9 |
| t3_T4 | R1 | −2,20 [−3,25; −1,15] | 2,71 | 0,14 [0,13; 0,16] | 899,1 |
| t3_T4 | R2 | −3,34 [−4,48; −2,20] | 2,44 | 0,06 [0,05; 0,07] | 899,1 |
| t3_T4 | R3sh1 | −0,07 [−1,04; 0,89] | 3,40 | 0,62 [0,55; 0,69] | 762,0 |
| t3_T4 | R3sh2 | −3,87 [−5,77; −2,15] | 1,93 | 0,55 [0,49; 0,61] | 762,0 |
| t3_T4 | R3 | −2,59 [−4,10; −0,84] | 2,01 | 0,56 [0,50; 0,62] | 767,9 |
| t3_T5 | R1 | 1,00 [0,88; 1,13] | 153,83 | 0,26 [0,21; 0,30] | 5 284,2 |
| t3_T5 | R2 | 0,89 [0,77; 1,03] | 153,83 | 0,20 [0,16; 0,23] | 5 284,2 |
| t3_T5 | R3sh1 | 1,69 [1,63; 1,76] | 213,39 | 0,56 [0,49; 0,62] | 2 335,9 |
| t3_T5 | R3sh2 | 1,43 [1,38; 1,48] | 213,35 | 0,39 [0,33; 0,44] | 2 335,6 |
| t3_T5 | R3 | 1,43 [1,38; 1,49] | 214,73 | 0,48 [0,43; 0,53] | 2 104,6 |

**Lectura:**

- En **t3_T3 y t3_T5**, la regla de régimen con salida a 30 s duplica o triplica la bruta por operación de la base en todos los entornos: de 0,9 a 1,7 pb frente a 0,2–0,7. Queda siempre por debajo de los 4,6 pb del ida y vuelta taker a VIP9.
- En **t3_T4**, pasiva/pasiva, la bruta por operación llenada es negativa en R1, R2, R3sh2 y R3: es la selección adversa de los llenados pasivos (M7–M11). En R3sh1 (toque sobre la sombra) es ≈ 0.

### 3.5 Actividad, llenado pasivo y H6

| Entrada | Entorno | Eventos/ventana | Aceptados/ventana | Tasa de aceptación | Entradas pasivas/ventana | Llenado pasivo |
|---|---|---|---|---|---|---|
| t3_T3 | R1 | 366,8 | 5,49 | 1,866 % | 0,00 | — |
| t3_T3 | R2 | 366,8 | 5,49 | 1,866 % | 0,00 | — |
| t3_T3 | R3sh1 | 418,1 | 7,35 | 2,231 % | 0,00 | — |
| t3_T3 | R3sh2 | 418,1 | 7,35 | 2,231 % | 0,00 | — |
| t3_T3 | R3 | 418,7 | 7,34 | 2,123 % | 0,00 | — |
| t3_T4 | R1 | 933,8 | 3,43 | 0,476 % | 3,43 | 77,97 % |
| t3_T4 | R2 | 933,9 | 3,65 | 0,496 % | 3,65 | 67,10 % |
| t3_T4 | R3sh1 | 784,7 | 6,02 | 0,877 % | 6,02 | 58,36 % |
| t3_T4 | R3sh2 | 786,9 | 7,04 | 1,009 % | 7,04 | 25,79 % |
| t3_T4 | R3 | 786,9 | 6,60 | 0,944 % | 6,60 | 27,20 % |
| t3_T5 | R1 | 7 010,2 | 153,89 | 4,151 % | 0,00 | — |
| t3_T5 | R2 | 7 010,2 | 153,89 | 4,151 % | 0,00 | — |
| t3_T5 | R3sh1 | 2 111,3 | 213,57 | 12,719 % | 0,00 | — |
| t3_T5 | R3sh2 | 2 111,3 | 213,57 | 12,719 % | 0,00 | — |
| t3_T5 | R3 | 2 126,2 | 214,98 | 13,056 % | 0,00 | — |


**H6 (t3_T4):**

- El llenado pasivo ordena **R1 78,0 % > R2 67,1 % > R3 27,2 %**, como se predijo; R3sh2 da 25,8 % y R3sh1 58,4 %.
- La PnL con lp_rebate es más alta en R1 (−2,89 [−6,08; 0,01]) que en R2 (−6,81) y que en R3 (−4,42), como se predijo. Pero ninguna es positiva, al contrario que en desarrollo con R1 (+9,2).
- Diferencias emparejadas (`tab_envdiff.csv`, lp_rebate):
  - R1 − R2 = +3,9 [1,6; 6,5];
  - R3 − R2 = +2,4 [−2,2; 6,7];
  - R3 − R1 = −1,5 [−6,4; 3,1].
- El motor de casamiento (R3) llena menos de la mitad que la cola de R2. Aun así, R3 pierde algo menos que R2 con VIP9: R3 − R2 = +3,9 [−0,9; 8,7].

**Deriva de régimen,** declarada como riesgo en PREREG §5 y §9:

- La regla de T5, `basis_bp > −3,40`, acepta el 4,2 % de los eventos en R1/R2 y el 13 % en R3/R3sh. Son 154 operaciones por ventana en la cinta real (74 en desarrollo) y 215 en el mercado simulado. Por eso la pérdida de t3_T5 (−555 en R1, −681 en R3) es más del doble que en desarrollo (−256 a −264).
- t3_T3 acepta 5,5 por ventana en la cinta real (5,95 en desarrollo) y 7,3 en R3.
- Ventanas sin ninguna aceptación en R3: 9 de 83 en t3_T3, 15 de 83 en t3_T4 y ninguna en t3_T5. Se evaluaron con su PnL realizada (0) y no se sustituyó nada.

### 3.6 Concordancia entre entornos (H4)

**Sobre las 6 entradas de H4** (VIP9): ρ y τ_b valen 1,00 en todos los pares de entornos frente a R3. El orden es T5 < T4 < T3 < t3_T5 < t3_T3 < t3_T4, y lo fijan la rotación y la base, como se predijo.

**Sobre las 9 entradas del informe** (añadiendo track0 a 0; `tab_rho.csv`):

- con VIP9 y con retail, ρ = 1 en todos los pares;
- sin comisión, ρ(R2, R3) = ρ(R1, R3) = 0,93 y ρ(R3sh2, R3) = 1.

**Diferencias emparejadas entre entornos con VIP9** (`tab_envdiff.csv`):

- **R3 − R2:**
  - t3_T3: −4,8 [−8,7; −1,3];
  - t3_T4: +3,9 [−0,9; 8,7];
  - t3_T5: −110,9 [−222,5; +12,0].
- **R3 − R3sh2:** +1,9 / +2,1 / −4,3, con todos los IC conteniendo 0. La sombra con cola reproduce R3 en las tres entradas.

## 4. Mecanismos (desarrollo → evaluación)

Desarrollo (97 ventanas; markout del mid a 5 s en la dirección de la señal; Romano–Wolf en la familia de 21):

| Mecanismo | Base | Δ markout 5 s (bp) | t | p RW | Veredicto en desarrollo |
|---|---|---|---|---|---|
| M1 cola/profundidad consumida fina | T3 | +0,26 / +0,32 | 6,2 / 12,8 | < 0,001 | sobrevive |
| M3 cola fina + flujo | T5 | +0,30 | 48 | < 0,001 | sobrevive |
| M4 el perp confirma | T3 / T5 | +0,14 / +0,13 | 5,3 / 23 | < 0,001 | sobrevive |
| M4 el libro confirma el adelanto del perp | T4 | +0,93 | 19,6 | < 0,001 | sobrevive |
| M2 ráfaga de volatilidad | T4 | −0,08 | −2,7 | 1,0 | rechazado (signo contrario) |
| M5 novedad | T3 / T4 / T5 | +0,01 / −0,16 / +0,11 | 0,3 / −1,3 / 16 | 0,99 / 1,0 / < 0,001 | solo T5 |
| M6 volumen alto | T3 / T4 / T5 | +0,01 / −0,01 / +0,15 | 0,2 / −0,3 / 17 | 0,99 / 1,0 / < 0,001 | solo T5 |

Advertencia: el markout del mid en los regímenes de profundidad fina no es capturable por una orden de mercado de
0,1 BTC (DISENO I11): la **ventaja realizada** de esas reglas es ≈ la de la base. Los mecanismos describen el mid, no
la PnL de un tomador.

Ejecución pasiva (M7–M11; 97 ventanas, etiquetas offline validadas con replay): llenados adversos en todas las bases y
grupos (pasiva − mercado = −1,7 / −0,7 / −1,0 bp por operación llenada, t ≈ −33 a −40; p RW = 1,000 en los 32
contrastes unilaterales «pasiva mejor»). M7 (cola propia fina) multiplica el llenado (T4: 0,55 frente a 0,09) sin
cambiar su signo. Evaluación oficial: véase el párrafo siguiente.

**Evaluación oficial de los mecanismos.**

- **M1–M11:** según PREREG §6, solo se recalculaban si el autor generaba un conjunto de eventos de evaluación con el código del arnés. No se generó, así que **no se han evaluado**.
- **Lo que sí se contrasta fuera de muestra:**
  - **H5**, confirmada: la regla de régimen con horizonte de 30 s selecciona señales con ventaja bruta positiva, 1,2–1,4 pb por operación en R3, en T3 y T5.
  - **H6**, descriptiva: en t3_T4 la pasiva sigue adversa. La bruta por operación llenada es negativa en R1, R2 y R3; M7 sube el llenado pero no cambia el signo.

## 5. Lo aprendido sobre el método (fracasos incluidos)

1. Fitness = cota inferior de la PnL por ventana ⇒ colapso a la regla vacía (muro de coste). Solución: objetivo por
   capas (ventaja por operación ejecutada, rotación como descriptor).
2. Operaciones pasivas no llenadas contadas como PnL 0 ⇒ colapso a «seleccionar lo que no se llena».
3. Etiquetas NaN (orden que no cabe en 20 niveles) contadas como neto 0 ⇒ la búsqueda selecciona la ausencia de
   etiqueta y «descubre» una ventaja de 2 bp inexistente; solo el replay lo reveló. Imputación conservadora.
4. PBO(edge) ≈ 0 en todas las búsquedas: las ventajas condicionales generalizan; el problema es su nivel, no el
   sobreajuste.

## 6. Multiplicidad

Desarrollo (PREREG §4): 1 005 149 pruebas registradas en todas las corridas, 459 440 pares distintos (regla, acción)
re-puntuados con las etiquetas corregidas. PBO(edge) 0,383 / 0,177 / 0,175 (T3 / T4 / T5); PBO(media) 0; DSR 0 con
N total, N por agrupamiento y N por razón de participación.

Evaluación oficial: Holm sobre las familias fijadas en PREREG §4 (véase §3.1).

## 7. Desviaciones

- **Ninguna en las entradas:** no cambió ningún programa, acción, módulo ni artefacto después de congelar.
- **Operativas:**
  1. La evaluación la corrió el evaluador común en paralelo con la de track1 (lotes b3/b4, 8 ranuras en total). No hubo fallos ni reintentos.
  2. RESULTS.md se redactó a partir de las tablas oficiales del evaluador común.
  3. Los mecanismos M1–M11 no se recalcularon en la evaluación (véase §4).
