# track0: resultados de la evaluación oficial (meta-etiquetado con GBM, línea base)

**Evaluación:**

- 83 ventanas del 16 oct al 7 nov de 2026.
- Entornos R1, R2, R3sh1, R3sh2 y R3; las 4 tablas de comisión.
- PREREG congelado, sha256 `dad39d02f1046f738b0b2dd0a29480f0508994b07ada716d07e613ede8449acc` (FROZEN); `official.json` con sha256 `cbc601cc…`.
- Lote `b1_track0` del evaluador común: tablas en `common/runs/official/track0-metalabel/report/`.
- IC 95 % por bootstrap de bloques de días, B = 10 000, semilla 20261111.
- Unidad: bp del nocional del clip por ventana de 6 h.

## 1. Qué se evaluó

**Entradas.** Tres entradas, t0_T3, t0_T4 y t0_T5, con el filtro congelado «abstenerse siempre» (`reject_all`). Es la decisión que salió de la selección en desarrollo (PREREG §2): de 78 configuraciones de meta-etiquetado, ninguna tenía en la CV purgada un IC 95 % con límite inferior > 0 con VIP9.

**Referencias:** T3, T4 y T5 sin filtrar, tomadas del estudio 1 (mismo código, binario y semillas).

## 2. Verificación del atajo «nunca opera» (PREREG §5)

- R1, R2, R3sh1 y R3sh2 corrieron en las 83 ventanas.
- R3 corrió en las 5 ventanas de verificación para cada entrada: 20261016T00Z, 20261021T00Z, 20261025T06Z, 20261031T00Z y 20261104T06Z.

**Resultado: 15 de 15 verificaciones correctas.** En cada sesión R3:

- el `log_hash` es idéntico al de la sombra de la misma ventana y semilla;
- la PnL es exactamente 0 en las 4 tablas;
- no hay ningún llenado.

Por eso se sustituyeron por 0 las 78 ventanas R3 restantes de cada entrada (`meta.json`, apartado `never_shortcut`). No hizo falta la vuelta atrás.

Además, las 83 sombras reprodujeron el `log_hash` del estudio 1.

## 3. PnL neta media por ventana con VIP9 (bp)

| Entrada | R1 | R2 | R3sh1 | R3sh2 | R3 [IC 95 %] |
|---|---|---|---|---|---|
| t0_T3 | 0 | 0 | 0 | 0 | 0 [0; 0] |
| t0_T4 | 0 | 0 | 0 | 0 | 0 [0; 0] |
| t0_T5 | 0 | 0 | 0 | 0 | 0 [0; 0] |
| T3 sin filtrar | −1175,4 | −1202,8 | −1308,5 | −1338,0 | −1302,8 [−1403,8; −1194,7] |
| T4 sin filtrar | −4007,3 | −4082,4 | −3033,4 | −3084,7 | −3103,8 [−3278,1; −2927,2] |
| T5 sin filtrar | −22 944,5 | −23 260,4 | −9438,3 | −9836,4 | −8670,4 [−9792,6; −7523,5] |

**Otras tablas de comisión, en R3.** Las entradas de track0 dan 0 en todas.

| Base sin filtrar | Retail | lp_rebate (= VIP9 para un taker) | Sin comisión |
|---|---|---|---|
| T3 | −6352,0 | −1302,8 | +205,4 [186,6; 225,3] |
| T4 | −14 928,7 | −3103,8 | +428,3 [368,7; 489,2] |
| T5 | −41 080,7 | −8670,4 | +1010,7 [777,1; 1255,6] |

## 4. Hipótesis (PREREG §4)

**H-a, filtrar mejora a la señal sin filtrar** (VIP9, R3; diferencia emparejada t0_b − b sin filtrar):

| Base | Diferencia (bp) | IC 95 % | p bootstrap |
|---|---|---|---|
| T3 | +1302,8 | [1194,7; 1403,8] | < 10⁻⁴ |
| T4 | +3103,8 | [2927,2; 3278,1] | < 10⁻⁴ |
| T5 | +8670,4 | [7523,5; 9792,6] | < 10⁻⁴ |

Tras Holm (α = 0,05, 3 contrastes): **confirmada en las tres bases**, como se predijo. También se cumple en R1, R2, R3sh1 y R3sh2 (`tab_delta.csv`).

**H-b, el filtro vuelve la señal rentable con VIP9:** la PnL es 0 con IC [0; 0], así que **no se confirma en ninguna base**, como se predijo.

**Criterio de éxito de la pregunta del estudio para track0** (H-b en al menos una base): **no se cumple.** El meta-etiquetado con GBM no vuelve rentables con VIP9 las señales T3, T4 y T5. La mejor política que encuentra es no operar.

## 5. ρ entre entornos

Sobre las 6 entradas del informe, ρ = 1 en todos los pares (R1, R2, R3sh1 y R3sh2 frente a R3, con VIP9; `tab_rho.csv`).

No se interpreta: lo fijan las tres entradas de track0 empatadas a 0, por encima de las tres bases sin filtrar, cuyo orden T3 > T4 > T5 se conserva en todos los entornos. Como se declaró en el PREREG, esto no es una prueba de concordancia del filtro.

## 6. Lectura

1. **Con VIP9, abstenerse domina a operar en las tres bases y en todos los entornos.** El coste de oportunidad, visible en la columna «sin comisión», es renunciar a la ventaja bruta: +205 (T3), +428 (T4) y +1011 (T5) bp por ventana en R3. La comisión de ida y vuelta (4,6 bp por operación taker) multiplica por 6–9 esa ventaja.
2. **La desventaja no es solo cosa de ejecutar como taker.** En desarrollo, el menú v2 (entradas pasivas, horizontes de hasta 30 s, salidas pasivas) reduce la pérdida de operar siempre en un factor de 10 a 75 sin llegar a ser positivo, por la selección adversa de los llenados pasivos (DISENO.md §4). La evaluación oficial no contrasta esto, porque la decisión congelada es no operar.
3. **Para las demás pistas, comparar con track0 es comparar con 0.** Una pista solo supera a la línea base si su PnL con VIP9 es positiva.

## 7. Desviaciones

No hay desviaciones respecto del PREREG.

La regla de elección «límite inferior del IC > 0» se fijó antes de congelar, tras ver la CV, y está declarada en PREREG §2. El autor la considera una elección del prerregistro y no una desviación. Se mantiene la nota por transparencia.
