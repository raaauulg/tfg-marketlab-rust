# RESULTS.md — track1-deep (evaluación oficial, 83 ventanas, 16 oct – 7 nov 2026)

> **Nota:** tablas oficiales generadas por el evaluador común.
>
> - La evaluación la corrió track0 con `mlfcommon.official`, en el lote `b3_track1`: 83 ventanas en R1, R2, R3sh1, R3sh2 y R3, y 332 sesiones R3 completas, sin atajo, como fija PREREG §2.3.
> - Este documento se redactó a partir de las tablas oficiales del evaluador común, siguiendo `RESULTS-template.md` y el PREREG.

**Fuente:** `common/runs/official/track1-deep/report/`, con los ficheros `tab_pnl.csv`, `tab_delta.csv`, `tab_envdiff.csv`, `tab_rho.csv`, `tab_accept.csv`, `RESULTS_tables.md` y `meta.json`.

**Congelación**, comprobada antes de lanzar:

- PREREG congelado: sha256 `1575e3e3e7de6a6ca217f1bb74919a3f0f8cc0cc291cc8b0b2d56b80b34c10d2`, que coincide con `FROZEN`;
- `official.json`: sha256 `c37aa6200433efb181f0c76f3e7248f45d38efc3ce7066653aa5072143a0df78`, fijado en el PREREG;
- cada trabajo verificó además el módulo y los artefactos.

**Método:**

- 83 ventanas del 16 oct al 7 nov de 2026.
- IC 95 % y p = P_bootstrap(diferencia ≤ 0): bootstrap de bloques de días, B = 10 000, semilla 20261111.
- Unidad: pb del nocional del clip base por ventana de 6 h.
- No falta ninguna celda.

**Referencias:**

- T3, T4 y T5 sin filtrar, del estudio 1 (mismo código, binario y semillas);
- track0 (`reject_all`, con su atajo verificado: 15 de 15 sesiones).

## 1. Veredictos

| Hipótesis | Estadístico (VIP9, R3 salvo que se indique) | IC 95 % | Veredicto |
|---|---|---|---|
| H1: filtro > base sin filtrar, por entrada | t1_T3 +1302,8; t1_T4 +3103,8; t1_T5 +8670,4; t1_T4_gap +3109,8 (Δ emparejada, p < 10⁻⁴ en las 4) | [1194,7; 1403,8]; [2927,2; 3278,1]; [7523,5; 9792,6]; [2934,2; 3283,8] | **confirmada en las 4** tras Holm (como se predijo); también en R1, R2, R3sh1 y R3sh2 |
| H2a: no inferioridad frente a track0 (límite inferior > −10) | t1_T3/T4/T5: 0; t1_T4_gap +6,04 | [0; 0] ×3; [2,54; 10,24] | **se cumple en las 4** (como se predijo) |
| H2b: superioridad frente a track0 | t1_T3/T4/T5: 0 (p = 1); t1_T4_gap +6,04 (p < 10⁻⁴) | ídem | **no se confirma** para las profundas; **sí** para t1_T4_gap tras Holm (como se predijo, por H4b) |
| H3: PnL neta > 0 | t1_T3/T4/T5: 0 (no operan); t1_T4_gap R3 +6,04, R3sh1 +7,71, R3sh2 +5,44; R1 −1,36, R2 −1,50 | R3 [2,54; 10,24], R3sh1 [3,53; 12,84], R3sh2 [1,87; 9,63]; R1 [−2,89; 0,06], R2 [−3,10; −0,07] | **no se confirma** para las profundas. t1_T4_gap se confirma en R3, R3sh1 y R3sh2 y no en R1 ni R2, exactamente como se predijo. **Lectura prerregistrada: artefacto de fidelidad del simulador, no rentabilidad** |
| H4a (descriptiva): ρ(R2, R3) ≥ 0,8 y ρ(R3sh2, R3) ≥ 0,9 | ρ(R2, R3) = 0,68; ρ(R3sh2, R3) = 1,00 (10 entradas del informe) | `tab_rho.csv` | la primera **no se cumple** y la segunda sí; véase §4 |
| H4b: t1_T4_gap, comisión cero, R3 − R2 > 0 | +37,10 | [22,26; 54,09], p < 10⁻⁴ | **confirmada** (como se predijo). Secundario: R3sh2 − R2 = +37,15 [22,15; 54,52], p < 10⁻⁴ |
| H5: bruta por operación aceptada > la de la base, comisión cero (t1_T4_gap) | R1 2,02 frente a 0,14; R2 1,75 frente a 0,06; R3sh1 5,69 frente a 0,62; R3sh2 5,37 frente a 0,55; R3 5,47 frente a 0,56 (pb por operación) | diferencia R1 +1,88 [−0,35; 4,60]; R2 +1,69 [−0,56; 4,36]; R3 +4,91 [4,47; 5,36] | **se cumple en estimación puntual en los 5 entornos** (como se predijo). En la cinta real (R1/R2) el IC de la diferencia contiene 0. Para las profundas **no es evaluable**: 0 operaciones en todos los entornos |
| H6 (descriptiva): profundas < 0,1 operaciones por ventana | 0 operaciones en las 83 ventanas y en los 5 entornos, para las 3 | — | **se cumple** (como se predijo) |

**Pruebas:**

- **Holm** dentro de cada hipótesis, sobre las 4 entradas (α = 0,05):
  - H1: se rechazan las 4 (p < 10⁻⁴).
  - H2b y H3: solo se rechaza t1_T4_gap (p < 10⁻⁴); las profundas tienen p = 1.
- **H5:** el PREREG no fija prueba. Se informan la estimación puntual y el IC bootstrap por días de la diferencia de cocientes.

**Criterio de éxito (PREREG §4):**

- **Mínimo: alcanzado.** H1 se confirma en las 4 entradas y H2a se cumple en las 4. El nulo de H3 para las profundas queda documentado: PnL exactamente 0 con IC [0; 0]. H4b se evaluó y se confirma.
- **Pleno: no alcanzado**, como se predijo. Ninguna entrada profunda opera.

## 2. PnL neta media por ventana (pb del nocional del clip base)
#### Comisión vip9

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t1_T3 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T5 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4_gap | −1,36 [−2,89; 0,06] | −1,50 [−3,10; −0,07] | 7,71 [3,53; 12,84] | 5,44 [1,87; 9,63] | 6,04 [2,54; 10,24] |
| T3 sin filtrar | −1 175,4 | −1 202,8 | −1 308,5 | −1 338,0 | −1 302,8 |
| T4 sin filtrar | −4 007,3 | −4 082,4 | −3 033,4 | −3 084,7 | −3 103,8 |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9 438,3 | −9 836,4 | −8 670,4 |

#### Comisión zero

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t1_T3 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T5 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4_gap | 1,07 [−0,11; 2,34] | 0,92 [−0,25; 2,15] | 40,35 [23,75; 59,68] | 38,07 [22,67; 56,09] | 38,02 [22,74; 55,38] |
| T3 sin filtrar | 167,5 | 140,2 | 231,9 | 202,4 | 205,4 |
| T4 sin filtrar | 128,5 | 53,4 | 471,7 | 420,3 | 428,3 |
| T5 sin filtrar | 1 362,8 | 1 046,9 | 1 306,8 | 907,2 | 1 010,7 |

#### Comisión lp_rebate

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t1_T3 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T5 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4_gap | −1,36 [−2,89; 0,06] | −1,50 [−3,10; −0,07] | 7,71 [3,53; 12,84] | 5,44 [1,87; 9,63] | 6,04 [2,54; 10,24] |
| T3 sin filtrar | −1 175,4 | −1 202,8 | −1 308,5 | −1 338,0 | −1 302,8 |
| T4 sin filtrar | −4 007,3 | −4 082,4 | −3 033,4 | −3 084,7 | −3 103,8 |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9 438,3 | −9 836,4 | −8 670,4 |

#### Comisión retail

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| t1_T3 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] |
| t1_T4 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] |
| t1_T5 | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] | 0,0 [0,0; 0,0] |
| t1_T4_gap | −9,5 [−15,0; −4,9] | −9,6 [−15,2; −5,0] | −101,5 [−149,8; −60,1] | −103,8 [−153,6; −61,2] | −101,0 [−147,9; −60,4] |
| T3 sin filtrar | −5 671,5 | −5 698,8 | −6 465,5 | −6 495,0 | −6 352,0 |
| T4 sin filtrar | −17 853,2 | −17 928,4 | −14 767,6 | −14 818,9 | −14 928,7 |
| T5 sin filtrar | −104 321,2 | −104 637,1 | −45 411,0 | −45 804,1 | −41 080,7 |


### 2.1 Diferencias emparejadas frente a la base sin filtrar y frente a track0 (VIP9)

| Entrada | Frente a | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|---|
| t1_T3 | sin filtrar | 1 175,43 [1 101,96; 1 249,55] | 1 202,80 [1 129,83; 1 276,38] | 1 308,53 [1 201,69; 1 410,39] | 1 338,02 [1 228,37; 1 442,62] | 1 302,82 [1 194,68; 1 403,79] |
| t1_T3 | track0 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4 | sin filtrar | 4 007,28 [3 753,88; 4 271,05] | 4 082,43 [3 825,86; 4 350,12] | 3 033,35 [2 861,27; 3 207,41] | 3 084,69 [2 908,95; 3 261,44] | 3 103,80 [2 927,20; 3 278,13] |
| t1_T4 | track0 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T5 | sin filtrar | 22 944,53 [20 852,49; 24 836,82] | 23 260,45 [21 109,52; 25 228,82] | 9 438,31 [8 494,72; 10 359,41] | 9 836,40 [8 819,49; 10 830,22] | 8 670,35 [7 523,50; 9 792,63] |
| t1_T5 | track0 | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] | 0,00 [0,00; 0,00] |
| t1_T4_gap | sin filtrar | 4 005,92 [3 751,79; 4 269,80] | 4 080,93 [3 823,67; 4 348,90] | 3 041,06 [2 869,00; 3 214,23] | 3 090,13 [2 914,42; 3 266,61] | 3 109,84 [2 934,18; 3 283,84] |
| t1_T4_gap | track0 | −1,36 [−2,89; 0,06] | −1,50 [−3,10; −0,07] | 7,71 [3,53; 12,84] | 5,44 [1,87; 9,63] | 6,04 [2,54; 10,24] |


Sin comisión (R3), las profundas quedan a 0, mientras la base gana +205,4 (T3), +428,3 (T4) y +1010,7 (T5): es el coste de oportunidad de abstenerse. t1_T4_gap gana +38,0 [22,7; 55,4] frente a track0, pero queda −390,3 por debajo de la base T4.

## 3. Tasa de aceptación, horizontes elegidos y latencia

| Entrada | Entorno | Eventos/ventana | Aceptados/ventana | Tasa de aceptación | Entradas pasivas/ventana | Llenado pasivo |
|---|---|---|---|---|---|---|
| t1_T3 | R1 | 376,7 | 0,00 | 0,000 % | 0,00 | — |
| t1_T3 | R2 | 376,7 | 0,00 | 0,000 % | 0,00 | — |
| t1_T3 | R3sh1 | 432,5 | 0,00 | 0,000 % | 0,00 | — |
| t1_T3 | R3sh2 | 432,5 | 0,00 | 0,000 % | 0,00 | — |
| t1_T3 | R3 | 432,5 | 0,00 | 0,000 % | 0,00 | — |
| t1_T4 | R1 | 951,6 | 0,00 | 0,000 % | 0,00 | — |
| t1_T4 | R2 | 951,6 | 0,00 | 0,000 % | 0,00 | — |
| t1_T4 | R3sh1 | 804,4 | 0,00 | 0,000 % | 0,00 | — |
| t1_T4 | R3sh2 | 804,4 | 0,00 | 0,000 % | 0,00 | — |
| t1_T4 | R3 | 804,4 | 0,00 | 0,000 % | 0,00 | — |
| t1_T5 | R1 | 9 591,0 | 0,00 | 0,000 % | 0,00 | — |
| t1_T5 | R2 | 9 591,0 | 0,00 | 0,000 % | 0,00 | — |
| t1_T5 | R3sh1 | 3 649,4 | 0,00 | 0,000 % | 0,00 | — |
| t1_T5 | R3sh2 | 3 649,4 | 0,00 | 0,000 % | 0,00 | — |
| t1_T5 | R3 | 3 649,4 | 0,00 | 0,000 % | 0,00 | — |
| t1_T4_gap | R1 | 951,0 | 0,53 | 0,079 % | 0,00 | — |
| t1_T4_gap | R2 | 951,0 | 0,53 | 0,079 % | 0,00 | — |
| t1_T4_gap | R3sh1 | 794,7 | 7,13 | 1,187 % | 0,00 | — |
| t1_T4_gap | R3sh2 | 794,7 | 7,13 | 1,187 % | 0,00 | — |
| t1_T4_gap | R3 | 794,0 | 6,99 | 1,156 % | 0,00 | — |


**Entradas profundas:**

- **No aceptaron ningún evento** en ninguna de las 83 ventanas ni en ningún entorno: 0 operaciones, 0 entradas gestionadas.
- No hay distribución de `hold_s` que informar: la regla `h* = argmax_h (μ̂_h − 4,6)` nunca superó 0.
- Sus 249 sesiones R3 (3 × 83) reproducen exactamente la sombra de cada ventana: `log_hash` idéntico en las 249 y ningún llenado. Es la comprobación del atajo, hecha aquí después de la evaluación, sobre sesiones que corrieron completas.

**t1_T4_gap:** horizonte fijo de 10 s con salida a mercado, sin entradas pasivas.

- Acepta 0,53 eventos por ventana en la cinta real (R1/R2).
- Acepta ≈ 7 en el mercado simulado (R3 6,99; R3sh 7,13). En R3 hay 14 de 83 ventanas sin ninguna aceptación.
- La diferencia de 13 veces en la tasa de dislocaciones perp→spot > 5 pb entre la cinta real y el mercado simulado es el mecanismo de H4b: el spot simulado sigue al perp real con retardo.

**Latencia:** medida en desarrollo (PREREG §2.1), con p50 de 0,7–1,3 ms por llamada. No afecta a los llenados, porque todos los entornos avanzan en lock-step.

### 3.1 Bruta por operación (comisión cero; H5)

La bruta por operación es la suma de la PnL a comisión cero dividida por las operaciones de ida y vuelta, con operaciones = volumen negociado / (2 × nocional del clip). El IC es un bootstrap por días del cociente.

| Entrada | Entorno | bruta/op entrada [IC] | op/ventana | bruta/op base [IC] | op/ventana base |
|---|---|---|---|---|---|
| t1_T3 | R1 | no evaluable (0 op.) | 0 | 0,57 [0,53; 0,63] | 292,0 |
| t1_T3 | R2 | no evaluable (0 op.) | 0 | 0,48 [0,44; 0,52] | 292,0 |
| t1_T3 | R3sh1 | no evaluable (0 op.) | 0 | 0,69 [0,64; 0,75] | 334,9 |
| t1_T3 | R3sh2 | no evaluable (0 op.) | 0 | 0,60 [0,55; 0,66] | 334,9 |
| t1_T3 | R3 | no evaluable (0 op.) | 0 | 0,63 [0,57; 0,69] | 327,9 |
| t1_T4 | R1 | no evaluable (0 op.) | 0 | 0,14 [0,13; 0,16] | 899,1 |
| t1_T4 | R2 | no evaluable (0 op.) | 0 | 0,06 [0,05; 0,07] | 899,1 |
| t1_T4 | R3sh1 | no evaluable (0 op.) | 0 | 0,62 [0,55; 0,69] | 762,0 |
| t1_T4 | R3sh2 | no evaluable (0 op.) | 0 | 0,55 [0,49; 0,61] | 762,0 |
| t1_T4 | R3 | no evaluable (0 op.) | 0 | 0,56 [0,50; 0,62] | 767,9 |
| t1_T5 | R1 | no evaluable (0 op.) | 0 | 0,26 [0,21; 0,30] | 5 284,2 |
| t1_T5 | R2 | no evaluable (0 op.) | 0 | 0,20 [0,16; 0,23] | 5 284,2 |
| t1_T5 | R3sh1 | no evaluable (0 op.) | 0 | 0,56 [0,49; 0,62] | 2 335,9 |
| t1_T5 | R3sh2 | no evaluable (0 op.) | 0 | 0,39 [0,33; 0,44] | 2 335,6 |
| t1_T5 | R3 | no evaluable (0 op.) | 0 | 0,48 [0,43; 0,53] | 2 104,6 |
| t1_T4_gap | R1 | 2,02 [−0,20; 4,74] | 0,53 | 0,14 [0,13; 0,16] | 899,1 |
| t1_T4_gap | R2 | 1,75 [−0,49; 4,42] | 0,53 | 0,06 [0,05; 0,07] | 899,1 |
| t1_T4_gap | R3sh1 | 5,69 [5,22; 6,15] | 7,09 | 0,62 [0,55; 0,69] | 762,0 |
| t1_T4_gap | R3sh2 | 5,37 [4,91; 5,85] | 7,09 | 0,55 [0,49; 0,61] | 762,0 |
| t1_T4_gap | R3 | 5,47 [5,04; 5,90] | 6,95 | 0,56 [0,50; 0,62] | 767,9 |

## 4. Concordancia entre entornos

**Sobre las 10 entradas del informe** (t1 ×4, t0 ×3 y bases ×3; `tab_rho.csv`, VIP9):

- ρ(R1, R3) = ρ(R2, R3) = 0,68, con τ_b = 0,60;
- ρ(R3sh1, R3) = ρ(R3sh2, R3) = 1,00.

**Lo que baja la ρ** con la cinta real es exactamente la entrada de la predicción específica de T4:

- t1_T4_gap es negativa en R1 y R2 (−1,4 y −1,5) y queda por debajo de los seis empates a 0 (tres profundas y tres de track0);
- en R3 y las sombras es positiva, +5 a +8, y queda por encima.

Sin t1_T4_gap, el orden (bases < empates a 0) es idéntico en todos los entornos.

**Otros conjuntos:**

- **Con retail**, ρ = 1 en todos los pares.
- **Sin comisión**, ρ(R2, R3) = 0,985.
- **Sobre las 7 entradas propias más sus bases** (VIP9), ρ(R2, R3) = 0,77 y ρ(R3sh2, R3) = 1.

**Predicción específica de T4** (`tab_envdiff.csv`, t1_T4_gap):

| Diferencia | VIP9 | Comisión cero |
|---|---|---|
| R1 − R2 | +0,15 [0,03; 0,28] | +0,15 [0,03; 0,28] |
| R3 − R2 | +7,54 [3,24; 12,69] | +37,10 [22,26; 54,09] |
| R3 − R1 | +7,40 [3,15; 12,48] | +36,95 [22,21; 53,87] |
| R3 − R3sh2 | +0,60 [−2,25; 3,47] | −0,06 [−2,92; 3,27] |
| R3 − R3sh1 | −1,67 [−4,84; 0,99] | −2,33 [−5,80; 1,10] |

R3 y las dos sombras coinciden entre sí. Las tres difieren de la cinta real en el sentido predicho, con una bruta ≈ 40 veces mayor (R3 +38,0 frente a R2 +0,9).

## 5. Comparación con el desarrollo

| Entrada | Fuente | Operaciones/ventana | PnL VIP9 | PnL a comisión cero |
|---|---|---|---|---|
| t1_T3, t1_T4, t1_T5 | OOF, CV purgada (DISENO §2–§3.1) | < 0,6 | [−0,8; +0,05] (medias de 7 modelos o pérdidas) | — |
| t1_T3, t1_T4, t1_T5 | piloto, 39 ventanas, fuera de línea y `devreplay` R1/R2 | 0 | 0 | 0 |
| t1_T3, t1_T4, t1_T5 | **oficial, 83 ventanas, los 5 entornos** | **0** | **0** | **0** |
| t1_T4_gap | CV en calibración | ≈ 0,7 eventos | +0,13 [−2,93; +3,99] | — |
| t1_T4_gap | piloto fuera de línea / R1 / R2 | — | +1,37 / +0,99 / +0,91 | +3,72 [+1,19; +6,43] |
| t1_T4_gap | sombras de desarrollo (5 ventanas) R3sh1 / R3sh2 | — | +14,1 / +12,1 | bruta R3sh2 +70,7 frente a R2 +1,7 |
| t1_T4_gap | **oficial R1 / R2** | **0,53** | **−1,36 / −1,50** | **+1,07 / +0,92** |
| t1_T4_gap | **oficial R3sh1 / R3sh2 / R3** | **7,1 / 7,1 / 7,0** | **+7,71 / +5,44 / +6,04** | **+40,3 / +38,1 / +38,0** |

**Lectura:**

- Las profundas reproducen el desarrollo: abstención total.
- La regla de dislocación es algo peor en la cinta real que en el piloto: −1,4 frente a +1,0 con VIP9, con un IC que contiene 0 o queda justo debajo.
- En el mercado simulado da la mitad que en las sombras de desarrollo: +6 frente a +12–14. La dirección de la diferencia es la predicha.

## 6. Desviaciones y advertencias

- **Ninguna desviación** de las entradas: no cambió ningún modelo, política, parámetro, artefacto ni código.
- **Operativas:**
  1. La evaluación la corrió el evaluador común en paralelo con la de track3 (lotes b3/b4, 8 ranuras en total). No hubo fallos ni reintentos.
  2. RESULTS.md se redactó a partir de las tablas oficiales del evaluador común.
- **Advertencias de cálculo:**
  - H5 se calculó con el volumen negociado como denominador. Coincide con las operaciones aceptadas para entradas a mercado.
  - El IC de H5 es un bootstrap por días de la diferencia de cocientes. El PREREG no fijaba prueba para H5.

## 7. Conclusiones

1. **Resultado principal, nulo, como se prerregistró.** El filtro profundo (TCN con rama tabular y regla de valor esperado con costes taker de VIP9) no encuentra en 83 ventanas ningún evento en T3, T4 o T5 con ventaja predicha mayor que la comisión.
   - Abstenerse equivale exactamente a track0: PnL 0 con IC [0; 0], y las sesiones R3 son idénticas a la sombra.
   - Mejora trivialmente a la base sin filtrar, en +1303, +3104 y +8670 pb por ventana.
2. **Estructura temporal de la ventaja.** La ventaja bruta de las señales base es de 0,06–0,7 pb por operación según el entorno, frente a 4,6 pb de ida y vuelta taker. Ni la selección por modelo ni el horizonte de hasta 60 s la acercan a la comisión. El único bolsillo con bruta por operación alta en la cinta real, el de las dislocaciones grandes en T4 (≈ 2 pb por operación en R1/R2), es demasiado raro (0,5 por ventana) y sigue por debajo del coste.
3. **Fidelidad sim/real.** La ablación t1_T4_gap confirma la predicción falsable H4b. En el mercado simulado (R3 y sombras), el spot sigue al perp real con retardo, lo que crea dislocaciones explotables que la cinta real no tiene: 13 veces más eventos y ≈ 5,5 pb de bruta por operación. El resultado es una PnL positiva con VIP9 en R3 (+6,0) que no existe en R1 ni R2. Es un sesgo del simulador para estrategias de arbitraje perp→spot y debe tenerse en cuenta al leer cualquier R3 positivo de reglas de ese tipo.
4. **Qué haría falta** para que un filtro de este tipo fuese rentable:
   - comisiones de ida y vuelta ≤ 1 pb, donde la base ya gana sin filtrar;
   - o señales con ventaja bruta por operación ≥ 5 pb en la cinta real.

   La selección adversa de los llenados pasivos (DISENO §2) cierra la vía de ejecutar como maker.
