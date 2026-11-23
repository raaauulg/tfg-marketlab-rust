# Resultados del estudio de cruce de rankings (evaluación, 16 oct – 7 nov 2026)

**Análisis según el PREREG congelado:**

- `docs/PREREG.md`: sha256 `2d176c9502b415925f8432496932ab97f08ee1eaf8cf5328cc0a7ba282e143a0`, etiqueta `prereg-freeze`, commit a3364ea.
- `runs/calib/frozen.json`: sha256 `d9bd51b0…`.
- Los dos sha256 se verificaron antes del análisis. Ningún fichero congelado (PREREG, FROZEN, `configs/`, `runs/calib/`) ha cambiado desde la etiqueta.

**Campaña:**

- 3 647 trabajos: 83 sombras, 83 reproducciones reales, 3 421 sesiones R3 y 60 del anexo.
- Todos terminaron con rc 0, sin reintentos ni STOP.
- La regla de parada de §2.6 se cumplió en las 83 ventanas: P0 idéntico bit a bit en R1, R2, R2lo, R2hi, R3sh1, R3sh2 y R3, y `perp_late` = 0.

**Ventanas:**

- 83 ventanas de evaluación elegibles, más las 9 excluidas del tramo según las reglas E1–E6 preregistradas.
- 22 días de bloque.

**Métrica principal:**

- PnL neta en bp del nocional del clip, con la comisión VIP9 (en el resto del documento, «bp» significa esto mismo).
- Conjunto titular S = 17, sin anclas ni réplicas.

**Ficheros:**

- Números: `runs/eval/analysis.json`, generado por `tools/analyze.py`, que es el código congelado.
- Resultados descriptivos y exploratorios: `runs/eval/extra.json`, generado por `tools/analyze_extra.py`, escrito después de la congelación (ver §8).
- Figuras: `docs/results/`.

## 1. Veredictos de las hipótesis confirmatorias (Holm sobre H1–H4, α = 0,05)

| Hipótesis | Estadístico (punto) | IC 95 % bootstrap por días | p (Holm) | Veredicto |
|---|---|---|---|---|
| **H1** ρ(R2, R3) > 0,5 | 0,941 | [0,931; 0,963] | < 10⁻⁴ | **Confirmada** |
| **H2** ρ(R2, R3) − ρ(R1, R3) > 0 | 0,103 | [0,078; 0,103] | < 10⁻⁴ | **Confirmada** |
| **H3** ρ(R3sh2, R3) < 0,9 **y** alguna Δ_end < 0 significativa y relevante | ρ = 0,971; Δ_end(P2) = −123 bp | ρ: [0,958; 0,978] | 1,0 | **No confirmada** |
| **H4** regret de la elección de R1 en R3 > 25 % del rango de R3 | −2 139 bp | [−2 420; −1 852] | 1,0 | **No confirmada** |

Notas sobre cada hipótesis:

- **H1:**
  - El IC poblacional de Fisher, que generaliza a otros conjuntos de estrategias, es [0,836; 0,980]. Con S = 17 tiene poca potencia, como se declaró.
  - El IC bootstrap solo recoge el muestreo de ventanas, condicionado al conjunto de 17 estrategias. Por eso es mucho más estrecho.
  - Los percentiles de un estadístico de rangos con S = 17 son discretos. El punto queda cerca de un extremo del intervalo, como ocurre también en H2.
- **Informatividad (§6):**
  - Fiabilidad entre mitades de la evaluación: 0,996 en R2, 0,999 en R3 y 1,000 en R3sh2.
  - Techo de atenuación: 0,998 para (R2, R3) y 0,999 para (R3sh2, R3). Los dos superan 0,7, así que **H1 y H3 son informativas**.
  - ρ desatenuados: 0,943 y 0,971.
- **H3:** la parte de Romano–Wolf sí se cumple. P2 tiene Δ_end = R3 − R3sh2 = −123 bp, con p ajustado < 10⁻⁴ y por encima del margen de 6 bp. Pero ρ(R3sh2, R3) = 0,971 ≥ 0,9, así que la prueba intersección–unión no rechaza.
- **H4:** la estrategia que elige R1, T1b, es la tercera de R3. Su regret es de 29 bp sobre un rango de 8 670 bp.

**Predicciones de dos patas (familia propia, Holm):** ninguna se confirma.

| Predicción | Punto | IC 95 % | p (Holm) | Veredicto |
|---|---|---|---|---|
| **D1** var(P1a)/var(M2) mayor en R3 que en R2 | −0,245 | [−0,341; −0,112] | 1,0 | **No confirmada.** El cociente es *menor* en R3. |
| **D2** P2 sube en el ranking de R3 respecto al de R2 | −2 puestos | [−3; −2] | 1,0 | **No confirmada.** P2 *baja* del 5.º al 7.º. |
| **D3** (P1b − P1a) mayor en R3 que en R2 | −104 bp | [−355; 128] | 1,0 | **No confirmada** |

Nota sobre D2: el PREREG (§6.1) la escribe como rango(P2, R3) − rango(P2, R2) > 0. Con el puesto 1 como el mejor, esa
diferencia positiva significaría que P2 baja, lo contrario del enunciado «P2 sube». Se evalúa el enunciado: la columna
da los puestos ganados (negativo = baja). El PREREG no se modifica.

**Sensibilidad exploratoria sin T2 ni T6** (declarada en §9 antes de la congelación; S = 15):

- ρ(R2, R3) = 0,946 [0,932; 0,975].
- Δρ = 0,150 [0,118; 0,154].
- ρ(R3sh2, R3) = 0,957 [0,939; 0,968].
- Los veredictos son los mismos: H1 y H2 se confirman, H3 y H4 no.

## 2. Concordancia de rankings por tabla de comisión (descriptivo)

Los IC son percentiles del mismo bootstrap por días (B = 10 000, semilla 20261111). El PREREG pide informar τ_b y ρ por tabla sin prueba; estos intervalos se añaden como complemento descriptivo.

| Comisión | Par | ρ Spearman [IC 95 %] | τ_b [IC 95 %] | Jaccard top-3 |
|---|---|---|---|---|
| retail | R1 vs R3 | 0,833 [0,828; 0,843] | 0,647 [0,632; 0,676] | 0,50 |
| retail | R2 vs R3 | 0,946 [0,931; 0,953] | 0,809 [0,779; 0,838] | 0,50 |
| retail | R3sh2 vs R3 | 0,980 [0,968; 0,983] | 0,912 [0,882; 0,926] | 1,00 |
| retail | R3sh1 vs R3 | 0,811 [0,794; 0,821] | 0,662 [0,647; 0,676] | 1,00 |
| vip9 | R1 vs R3 | 0,838 [0,836; 0,870] | 0,676 [0,662; 0,735] | 0,50 |
| vip9 | R2 vs R3 | 0,941 [0,931; 0,963] | 0,794 [0,765; 0,853] | 0,50 |
| vip9 | R3sh2 vs R3 | 0,971 [0,958; 0,978] | 0,882 [0,853; 0,912] | 1,00 |
| vip9 | R3sh1 vs R3 | 0,853 [0,836; 0,868] | 0,706 [0,691; 0,750] | 1,00 |
| lp_rebate | R1 vs R3 | 0,836 [0,826; 0,860] | 0,647 [0,632; 0,721] | 0,00 |
| lp_rebate | R2 vs R3 | 0,887 [0,860; 0,926] | 0,721 [0,676; 0,809] | 0,20 |
| lp_rebate | R3sh2 vs R3 | 0,922 [0,900; 0,956] | 0,809 [0,779; 0,868] | 0,50 |
| lp_rebate | R3sh1 vs R3 | 0,792 [0,789; 0,831] | 0,647 [0,647; 0,721] | 0,00 |
| zero | R1 vs R3 | 0,951 [0,939; 0,958] | 0,838 [0,809; 0,868] | 0,50 |
| zero | R2 vs R3 | 0,949 [0,939; 0,956] | 0,838 [0,809; 0,853] | 0,50 |
| zero | R3sh2 vs R3 | 0,978 [0,968; 0,990] | 0,912 [0,897; 0,941] | 0,50 |
| zero | R3sh1 vs R3 | 0,931 [0,917; 0,958] | 0,809 [0,779; 0,853] | 0,50 |

**Otros pares con VIP9:**

- Factorial 2×2 de real/simulado por reglas de R1/R2:
  - ρ(R1, R2) = 0,890 y ρ(R3sh1, R3sh2) = 0,841: el cambio de reglas, sobre mercado real y sobre mercado simulado.
  - ρ(R1, R3sh1) = 0,931 y ρ(R2, R3sh2) = 0,934: el cambio de mercado, con reglas de R1 y con reglas de R2.
- Robustez del impacto: ρ(R2lo, R3) = ρ(R2hi, R3) = 0,941, idéntico a R2. Escalar Y × 0,7 o × 1,3 cambia las medias menos del 0,2 % y no altera ningún rango. **A estos tamaños, el impacto de R2 es irrelevante para el ranking.**

Con comisión cero, ρ(R1, R3) = 0,951 y ρ(R2, R3) = 0,949. **La ventaja de R2 sobre R1 (H2) solo aparece con comisiones.** Con comisión cero no hay ventaja.

![rangos](results/fig1_rangos.png)

![bootstrap](results/fig3_bootstrap_rho.png)

## 3. Rankings (VIP9, media de 83 ventanas, bp)

| Estrategia | R1 | R2 | R3sh2 | R3 | rango R1 | rango R2 | rango R3sh2 | rango R3 |
|---|---|---|---|---|---|---|---|---|
| T2 | -372 | -376 | 0 | 0 | 4 | 4 | 1 | 1 |
| T6 | -30 | -34 | -14 | -12 | 3 | 3 | 2 | 2 |
| T1b | -6 | -6 | -29 | -29 | 1 | 1 | 3 | 3 |
| T1a | -20 | -21 | -68 | -68 | 2 | 2 | 5 | 4 |
| M3a | -1 211 | -1 195 | -644 | -119 | 6 | 6 | 7 | 5 |
| M3b | -1 312 | -1 230 | -553 | -131 | 7 | 8 | 6 | 6 |
| P2 | -1 857 | -630 | -60 | -183 | 8 | 5 | 4 | 7 |
| T3 | -1 175 | -1 203 | -1 338 | -1 303 | 5 | 7 | 8 | 8 |
| M1 | -34 683 | -2 718 | -2 762 | -2 093 | 17 | 9 | 9 | 9 |
| M4 | -9 016 | -7 994 | -3 622 | -2 794 | 12 | 12 | 11 | 10 |
| T4 | -4 007 | -4 082 | -3 085 | -3 104 | 9 | 10 | 10 | 11 |
| M2 | -7 892 | -7 779 | -6 629 | -4 395 | 10 | 11 | 14 | 12 |
| M5 | -10 057 | -9 948 | -6 141 | -4 686 | 13 | 15 | 12 | 13 |
| P1b | -10 867 | -9 798 | -6 313 | -4 981 | 14 | 14 | 13 | 14 |
| P1a | -11 264 | -11 089 | -9 304 | -6 167 | 15 | 16 | 16 | 15 |
| T7 | -8 969 | -9 511 | -6 715 | -6 422 | 11 | 13 | 15 | 16 |
| T5 | -22 945 | -23 260 | -9 836 | -8 670 | 16 | 17 | 17 | 17 |

Ranking completo de R3 con las 22 entradas (descriptivo): T2, A0, A2, T6, T1b, T1a, M3a_1btc, M3a, M3b, P2, A1, T3, M1, M4, T4, T4_1btc, M2, M5, P1b, P1a, T7, T5.

**Ninguna estrategia titular gana con VIP9 en ningún entorno:** todas pierden, salvo T2, que no opera en R3 ni en sus sombras (0 bp). El orden lo marcan sobre todo cuánto pierden y cuánto rotan:

- La correlación de Spearman entre el log de la rotación (nocional negociado) y la PnL de R3 es −0,970.
- El ρ(R2, R3) parcial respecto al log de la rotación es 0,328.
- ρ(R2, R3) dentro de cada tercil de rotación:

| Tercil | Estrategias | ρ(R2, R3) |
|---|---|---|
| Bajo | M3b, T1a, T1b, T2, T6, P2 | 0,43 |
| Medio | M1, M3a, M4, T3, T4 | 0,90 |
| Alto | M2, M5, T5, T7, P1a, P1b | 0,60 |

Esto era lo que preveía el PREREG (§2.1): «el ranking mide sobre todo la rotación». La alta concordancia de H1 hay que leerla así.

**T2 encabeza R3 por inactividad.** En R3 y en la sombra no opera en ninguna ventana (0 bp, igual que A0). En R1 opera en el 63 % de las ventanas. La causa se ve en `feat_diag`:

| Diagnóstico (mediana por ventana) | Cinta real | Simulación |
|---|---|---|
| VPIN, mediana | 0,369 | 0,210 |
| VPIN, cuantil 99 | 0,458 | 0,253 |
| \|TI_5s\|, mediana | 0,82 | 0,52 |

- El umbral es VPIN > 0,428, así que en la simulación nunca se alcanza.
- El volumen simulado no es el problema: la mediana es de 4,6·10⁸ lotes por ventana, frente a 2,9·10⁸ en la cinta real (unas 1,6 veces).
- Es una propiedad de fidelidad: la agrupación del signo de las órdenes es más débil en la simulación. Así se declaró en §9 antes de congelar.
- T6 (q999) opera en el 45 % de las ventanas en R1 y en el 36 % en R3.

## 4. Descomposición R3 − R1 = (R2 − R1) + (R3sh2 − R2) + (R3 − R3sh2)

Media por estrategia en bp con VIP9. La identidad es exacta en PnL, no en rangos (§7).

- Romano–Wolf: unilateral, Δ_end < 0.
- Margen de relevancia: 10 % de la media de |R3sh2|.
- La columna «tiny» es (R3 − R3sh2) con clip de 0,001 BTC, sobre las primeras 20 ventanas.

| Estrategia | R3 − R1 | costes R2 − R1 | fidelidad R3sh2 − R2 | respuesta R3 − R3sh2 | RW p ajustado (Δ_end < 0) | relevante | R3 − R3sh2 tiny (20 v.) |
|---|---|---|---|---|---|---|---|
| M1 | 32 590 | 31 965 | -44 | 669 | 1,0000 | no | 300 |
| M2 | 3 497 | 113 | 1 150 | 2 233 | 1,0000 | no | 1 136 |
| M3a | 1 092 | 16 | 551 | 525 | 1,0000 | no | 380 |
| M3b | 1 181 | 82 | 677 | 422 | 1,0000 | no | 298 |
| M4 | 6 222 | 1 022 | 4 372 | 828 | 1,0000 | no | 242 |
| M5 | 5 371 | 109 | 3 808 | 1 454 | 1,0000 | no | 643 |
| T1a | -47 | -0 | -47 | 0 | 1,0000 | no | 0 |
| T1b | -23 | -0 | -23 | 0 | 1,0000 | no | 1 |
| T2 | 372 | -4 | 376 | 0 | 1,0000 | sí | 0 |
| T3 | -127 | -27 | -135 | 35 | 1,0000 | no | 16 |
| T4 | 903 | -75 | 998 | -19 | 0,1035 | no | -13 |
| T5 | 14 274 | -316 | 13 424 | 1 166 | 1,0000 | no | 18 |
| T6 | 19 | -4 | 20 | 2 | 1,0000 | no | -2 |
| T7 | 2 547 | -542 | 2 797 | 292 | 1,0000 | no | -15 |
| P1a | 5 096 | 174 | 1 785 | 3 137 | 1,0000 | no | 1 650 |
| P1b | 5 886 | 1 068 | 3 486 | 1 332 | 1,0000 | no | 306 |
| P2 | 1 674 | 1 227 | 570 | -123 | 0,0000 | sí | -124 |

![descomposición](results/fig2_descomposicion.png)

**Lectura (descriptiva):**

- **Costes modelados (R2 − R1):**
  - Para los creadores de mercado el término es positivo y grande; en M1 llega a +31 965 bp. El llenado al toque de R1 les asigna todos los llenados adversos, y la cola de R2 les quita muchos. El nombre «costes» engaña en este caso: el término es sobre todo la regla de llenado.
  - Para los tomadores el término es negativo, porque pagan el recorrido del libro y la latencia. Es pequeño frente a la comisión.
- **Fidelidad del mercado (R3sh2 − R2):** es el término dominante en la mayoría de las estrategias. Destacan T5 (+13 424 bp), M4, M5, P1b, T7 y P1a. El mercado simulado es más benigno que el real para casi todas.
- **Respuesta del entorno (R3 − R3sh2):**
  - Es positiva en los creadores de mercado y en P1a/P1b, de cientos a miles de bp.
  - **Solo P2 es significativamente peor en R3** (−123 bp).
  - R3-tiny explica una parte importante de este término para los creadores (por ejemplo, M2: 1 136 de 1 886 bp, ambos sobre las 20 ventanas de la columna «tiny»; sobre las 83 ventanas el término es 2 233 bp). Esa parte viene del cambio de regla de llenado (cola de R2 frente al motor de casado), no del impacto propio.
  - La parte que depende del tamaño se concentra en T5 (+1 079 bp), P1a (+1 121), P1b (+837), M2 (+751) y M5 (+651).

**Robustez del impacto:** R2lo y R2hi dan medias prácticamente iguales a R2 (por ejemplo, T5: −23 259 / −23 260 / −23 262 bp) y los mismos rangos.

**Divergencia de semilla (§7):**

- PING (orden mínima lejos del toque) **no separa** la trayectoria de la sombra en ninguna de las 10 ventanas: la diferencia de mid es 0 en todo el recorrido. Una orden que no toca el libro no cambia a los agentes.
- Toda estrategia que llega a ejecutar diverge en el 100 % de las ventanas.
- La diferencia media |mid_R3 − mid_sombra| es de unos 0,5 bp en mediana. Crece de 0,1–0,25 bp al segundo 1 hasta unos 0,35 bp a la hora.

## 5. Ranking de ejecución (E1–E5, sesiones de 2 700 s, remanente valorado a T_s + 300 s)

**10 BTC** (IS en bp, VIP9; menor es mejor)

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| E1 | 3,19 | 6,31 | 3,00 | 4,14 | 3,10 |
| E2 | 2,65 | 9,30 | 3,24 | 6,17 | 3,50 |
| E3 | 3,26 | 6,43 | 3,03 | 4,10 | 3,16 |
| E4 | 2,93 | 6,01 | 2,82 | 3,94 | 2,92 |
| E5 | 2,70 | 3,87 | 2,30 | 3,56 | 3,35 |

Orden (mejor primero): R1: E2 > E5 > E4 > E1 > E3; R2: E5 > E4 > E1 > E3 > E2; R3sh1: E5 > E4 > E1 > E3 > E2; R3sh2: E5 > E4 > E3 > E1 > E2; R3: E4 > E1 > E3 > E5 > E2

ρ con R3: R1 vs R3 = -0,60, R2 vs R3 = 0,40, R3sh2 vs R3 = 0,30

**50 BTC** (IS en bp, VIP9; menor es mejor)

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 |
|---|---|---|---|---|---|
| E1 | 3,19 | 10,19 | 3,00 | 5,54 | 3,53 |
| E2 | 2,26 | 12,48 | 2,52 | 7,45 | 2,98 |
| E3 | 3,26 | 10,37 | 3,03 | 5,43 | 3,55 |
| E4 | 2,93 | 9,86 | 2,82 | 5,34 | 3,34 |
| E5 | 2,70 | 6,21 | 2,30 | 4,34 | 3,35 |

Orden (mejor primero): R1: E2 > E5 > E4 > E1 > E3; R2: E5 > E4 > E1 > E3 > E2; R3sh1: E5 > E2 > E4 > E1 > E3; R3sh2: E5 > E4 > E3 > E1 > E2; R3: E2 > E4 > E5 > E1 > E3

ρ con R3: R1 vs R3 = 0,90, R2 vs R3 = -0,10, R3sh2 vs R3 = -0,20

**Lectura (descriptiva):**

- Con solo 5 entradas, los ρ no tienen precisión.
- **El ranking de ejecución no se transfiere entre entornos:** ρ con R3 va de −0,6 a 0,9 y cambia de signo entre 10 y 50 BTC.
- R2 penaliza mucho el tamaño (IS de 6 a 12 bp a 50 BTC). En R3 el IS es de unos 3–3,5 bp a los dos tamaños, cerca de R1: el mercado simulado absorbe 50 BTC en 30 min casi sin coste añadido.
- En R1 el IS no depende del tamaño, porque el llenado al toque no tiene profundidad.

## 6. Anexo exploratorio por debajo de 100 ms (solo R3; «describe solo el modelo»)

**Configuración:**

- 4 ventanas: 20261016T00Z, T06Z, T12Z y T18Z.
- Latencia constante de 1 ms por sentido.
- La columna de 100 ms es la corrida R3 principal, con **2 ms** de latencia. La comparación de 100 ms con el resto mezcla rejilla y latencia.

Media de PnL neta en bp con VIP9:

| Estrategia | 1 ms | 10 ms | 50 ms | 100 ms (R3 principal) | fills 1 ms / 100 ms | min de pared 1 ms / 100 ms |
|---|---|---|---|---|---|---|
| M1 | -2 217 | -2 246 | -2 325 | -2 310 | 3 701 / 3 848 | 52 / 16 |
| M3a | -27 | -122 | -19 | -164 | 56 / 207 | 56 / 16 |
| P1b | -6 722 | -6 178 | -5 486 | -5 172 | 9 691 / 7 366 | 58 / 16 |
| T4 | -4 524 | -4 380 | -4 378 | -3 881 | 32 060 / 35 788 | 52 / 16 |
| T5 | -12 489 | -12 009 | -10 864 | -9 990 | 140 894 / 65 942 | 50 / 16 |

**Lectura:**

- A rejillas más finas, T5 y P1b operan más y pierden más. T5 duplica sus llenados a 1 ms. T4 también pierde más, aunque llena algo menos (32 060 frente a 35 788).
- M1 apenas cambia.
- M3a pierde menos con rejillas finas, pero con 4 ventanas y unos 50–200 llenados no se distingue del ruido.
- **Coste:** unos 50–58 min de pared por ventana de 6 h a 1 ms; unos 21–23 min a 10 ms; unos 17 min a 50 ms; unos 16 min a 100 ms.
- No hay datos propios del libro por debajo de 100 ms. Es una limitación de nuestra captura, no de Binance.

## 7. Otros resultados exploratorios

**M2fa** (variantes de M2 que tienen en cuenta la comisión; media en bp con su propia tabla, M2 entre paréntesis):

| Variante | R2 | R3 |
|---|---|---|
| retail | −24 (−37 622) | −21 (−19 044) |
| vip9 | −1 265 (−7 779) | −629 (−4 395) |
| lp_rebate | −3 942 (−1 415) | −2 075 (−1 274) |
| zero | −4 084 (= M2) | −2 580 (= M2) |

- Con comisiones positivas, tener en cuenta la comisión reduce las pérdidas en un orden de magnitud, sobre todo porque reduce la rotación.
- Con rebate, R1 da +17 427 bp a M2fa[lp_rebate], pero R2 da −3 942. Es un artefacto del llenado al toque.

**Sensibilidad de P1a/P1b/P2** (solo R1, R2 y sombra, como se declaró):

- Todas las variantes pierden.
- En P2, subir c de 1 a 2 bp reduce las pérdidas en un orden de magnitud: −626 frente a −72 bp en R2 con τ = 300, T_max = 120.

**P0** (control solo perp):

- Idéntico bit a bit en los 7 entornos y las 83 ventanas.
- Media de +1,06 USDT brutos.

## 8. Desviaciones y advertencias (señaladas explícitamente)

1. **Cambios de código después de la congelación (commit f9093fe, solo operativos):**
   - El lanzador ordena la cola de los trabajos más largos a los más cortos y adopta los trabajos en curso al reiniciarse.
   - La campaña usó 10 ranuras en lugar de 8, por decisión del propietario.
   - Se añadió `tools/progress.py`.
   - Ningún cambio toca entornos, estrategias, métricas ni análisis. El binario y los parámetros son los congelados.
2. **`tools/analyze_extra.py` se escribió después de la congelación.** Todo lo que calcula es descriptivo o exploratorio. Algunas especificaciones las elegí yo porque el PREREG no las fijaba:
   - los IC bootstrap de ρ y τ_b por tabla de comisión, que el PREREG pedía informar sin prueba;
   - la rotación como log del nocional medio negociado, promediado entre R2 y R3, para el Spearman parcial y los terciles;
   - el ρ entre 5 entradas del ranking de ejecución;
   - las medias del anexo y de R3-tiny.
3. **Comparación de 100 ms en el anexo:** usa la corrida principal con 2 ms de latencia, no 1 ms (§6).
4. **«R3sh frente a R3»:** según el PREREG, la prueba usa R3sh2. R3sh1 solo se informa.
5. **Relevancia en H3:** la regla «media de Δ_end ≤ −10 % de la media de |R3sh2|» marca T2 como «relevante» con 0 ≤ −0. No tiene efecto, porque T2 no es significativa (p ajustado = 1).
6. **Nocional de referencia:** clip × mid en t = 600 s, declarado en §9. Romano–Wolf cuasi estudentizado, también declarado.
7. **Sin otras desviaciones:**
   - Ventanas, semillas, B, semilla bootstrap, Holm, umbrales y conjunto titular son los del PREREG.
   - No se leyó ningún dato sellado (BTC ≥ 8 nov ni ETH).

## 9. Conclusiones principales

1. **Los rankings concuerdan mucho entre entornos, pero sobre todo por la rotación.**
   - ρ(R2, R3) = 0,941 [0,931; 0,963]: H1 confirmada.
   - R2 se acerca a R3 más que R1 (Δρ = 0,103): H2 confirmada.
   - La rotación explica casi todo el orden: Spearman de −0,97 con la PnL de R3. El ρ parcial respecto a la rotación es solo 0,33.
   - Con comisión cero desaparece la ventaja de R2 sobre R1.
2. **R3 apenas reordena lo que ya dice su propia sombra.**
   - ρ(R3sh2, R3) = 0,971: H3 no confirmada.
   - El término dominante de la descomposición es la fidelidad del mercado simulado (R3sh2 − R2), no la respuesta del entorno.
   - Ningún rango cambia por el impacto de R2.
   - La «respuesta del entorno» favorece a los creadores de mercado, en buena parte por la regla de llenado (R3-tiny). Solo P2 es significativamente peor en R3.
   - La simulación tiene menos agrupación del signo de las órdenes que el mercado real (VPIN 0,21 frente a 0,37). Por eso desactiva T2.
3. **Ninguna predicción de dos patas se confirma, y el ranking de ejecución no se transfiere.**
   - D1, D2 y D3 van en la dirección contraria a la predicha o no son significativas.
   - El ranking de ejecución E1–E5 cambia de orden entre entornos y tamaños.
   - R3 absorbe 50 BTC casi sin coste, frente a 6–12 bp en R2.
