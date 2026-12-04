# Protocolo: líneas base triviales y diagnósticos de discriminación del estudio 2

Análisis **exploratorio posterior** a los prerregistros del estudio 2 (mlfilter). Se congela antes de calcular
nada sobre la partición de prueba; su huella y hora están en `CONGELADO.txt`. Las desviaciones posteriores se
anotan en la sección final y nunca se reescribe lo anterior.

## 0. Declaración

- La partición de prueba que aquí se usa (el **piloto**, 6–15 oct 2026) ya se vio en el estudio 2: el
  meta-etiquetado (track0) y la red (track1) la miraron una vez antes de congelar, y la política por acción
  (track2) y la búsqueda de reglas (track3) la usaron para entrenar/seleccionar (validaron por pliegues sobre
  las 97 ventanas). Para estos dos últimos, todo lo que se mida en el piloto es **dentro de muestra**.
- Las líneas base se diseñan aquí, después de conocer el resultado del estudio. Nada de este análisis es
  confirmatorio.
- Sellado: no se lee ningún dato BTCUSDT ≥ 2026-11-08 ni ETHUSDT, ni /data/capturer, holdout*, perp-sealed o
  pack-hold. Solo se leen `mlfilter/common/data/dev/` (97 ventanas, 21 sep–15 oct), los artefactos y registros de
  las cuatro pistas y las tablas oficiales ya publicadas. No se ejecuta ninguna simulación del mercado.

## 1. Preguntas

- Q1. ¿Los enfoques aprendidos ordenan los eventos mejor que líneas base triviales (filtro aleatorio, umbral
  sobre un rasgo, regresión logística) sobre los mismos eventos y particiones?
- Q2. ¿Discriminan mejor que el azar (AUC, ganancia del extremo frente a la distribución nula del filtro
  aleatorio)? ¿Están calibradas sus predicciones, y en particular en el extremo superior?
- Q3. Las correlaciones de rangos 0,16–0,32 citadas en la memoria (cap. 10): ¿dentro o fuera de muestra? IC.
- Q4. ¿Dónde está el techo con información perfecta (oráculo), en pb por operación y por ventana?
- Q5. Con la misma regla de selección que el estudio, ¿qué deciden las líneas base y cuánto ganan?

## 2. Datos, eventos y particiones

- Eventos: `common/data/dev/events.parquet` (sha256 `9736a06f…`), un evento = base plana, fuera de bloqueo y con
  señal activa. Se excluyen, como hizo track0, los eventos sin `exec_gross_bp` (orden que no cabe en el libro
  visible).
- **D (ajuste/desarrollo)**: calibración, 58 ventanas, 15 días (21 sep–5 oct). Todo umbral, hiperparámetro y
  elección de rasgo se fija aquí.
- **P (prueba)**: piloto, 39 ventanas, 10 días (6–15 oct). Se usa una vez, con todo ya fijado.
- **E (evaluación oficial)**: 83 ventanas (16 oct–7 nov), R1/R2/R3. No existen rasgos por evento en E (el
  evaluador solo guardó agregados por ventana) y construirlos exigiría reejecutar el mercado, que está fuera de
  alcance. Por eso **ninguna línea base se evalúa en E**; de E solo se citan cifras ya publicadas, rotuladas
  como tales y declaradas **no comparables** con las de P.
- Etiqueta principal: `exec_gross_bp` (operación virtual con la regla de salida de la base, entrada y salida a
  mercado, sin latencia ni impacto). Coste de ida y vuelta a mercado c = 4,6 pb (VIP9); neto = bruto − 4,6.
  Para las reglas con otra acción (salida a 30 s o a 10 s), `fwd_30s_bp` / `fwd_10s_bp` (mid a mid; el
  diferencial de un tick ≈ 0,001 pb se ignora, como en el arnés).
- Evaluador de decisión: el de selección del estudio (`mlfcommon.cv.policy_pnl` / `track0 policy_eval`): flujo
  secuencial, un evento aceptado ocupa la base su duración + 1 s.

## 3. Puntuaciones comparadas (por señal T3, T4, T5)

| Id | Puntuación | Ajuste |
|---|---|---|
| S0 | sin filtrar (aceptar todo) | — |
| S1 | filtro aleatorio con la misma tasa de aceptación | R = 2 000 réplicas, semilla 20261203 |
| S2 | umbral univariante | rasgo y sentido elegidos en D (§4) |
| S3 | regresión logística L2 | D, CV purgada (§5) |
| S4 | meta-etiquetado GBM (track0) | regeneración determinista del código publicado (§6) |
| S5 | red convolucional temporal (track1) | modelo ya entrenado en D (`tcn10_cal_*_s0`), solo inferencia |
| S6 | reglas fijas del estudio: regla de track3 (T3, T5; salida 30 s) y regla de dislocación (T4; 10 s) | artefactos congelados; dentro de muestra en P |
| S7 | oráculo: acepta solo eventos con bruto realizado > 4,6 pb | información perfecta |

La política por acción (track2) no se diagnostica: sus políticas finales se entrenaron con las 97 ventanas, no
hay partición fuera de muestra con rasgos y en P apenas operan; se declara como limitación.

## 4. Umbral univariante (S2)

Candidatos fijados a priori (los que nombra el revisor y los que definen las bases), alineados con el lado de la
señal cuando son direccionales: `sig·lado` (magnitud de la señal), `imb1·lado` (desequilibrio en el mejor
nivel), `imb5·lado` (desequilibrio a cinco niveles), `spread` (diferencial), `vol` (volatilidad reciente),
`gap1·lado` (diferencia perpetuo–contado a 1 s). Cada uno en los dos sentidos (≥ y ≤): 12 puntuaciones.
Elección por señal: la de mayor correlación de rangos de Spearman con `exec_gross_bp` en D. Las 12 se informan
en P en una tabla secundaria (no seleccionadas).

## 5. Regresión logística (S3)

Rasgos: la matriz de 51 de track0 (`features.design`: 29 rasgos sin los dos de reloj, 21 alineados con el lado y
el lado). NaN → mediana de entrenamiento; estandarización con media y desviación de entrenamiento.
Objetivo: `y_vip9` = 1[neto VIP9 > 0], la meta-etiqueta del estudio. `LogisticRegression(l2, lbfgs)`,
C ∈ {1e-4, 1e-3, 1e-2, 1e-1, 1}, elegido por log-pérdida fuera de pliegue en la misma CV que el meta-etiquetado
(5 pliegues por bloques de días en D, purga de 60 s, embargo de 1 día); en T5 se submuestrea 1 de cada 3 filas
de entrenamiento, como track0. Modelo final: toda D con el C elegido.

## 6. Modelos del estudio (S4, S5)

- S4. Track0 no guardó predicciones ni modelos (su entrada congelada es `reject_all`). Se **re-ejecuta sin
  modificar** su código publicado (`track0-metalabel/code`, importado en solo lectura, misma versión de
  LightGBM 4.7.0, mismos hiperparámetros y semilla): (a) `explore.py` (regresor Huber del bruto, OOF en D), que
  es la fuente de las correlaciones 0,16–0,32; (b) `cv_select.py v1` (regresor L2 del neto VIP9, OOF en D y la
  «mirada única» al piloto: ajuste en D, predicción en P). No es un modelo nuevo: se acepta solo si reproduce
  las cifras registradas (control C2 y conteos de `runs/cv/T*_v1_vip9.json`); si no, los diagnósticos de S4 se
  marcan como no reproducidos. Dentro de muestra = ajuste en D prediciendo D.
- S5. Se cargan los modelos TorchScript `runs-gpu/t1-finals/artifacts/tcn10_cal_T*_s0/model.pt` (entrenados
  solo con D) y se aplica la inferencia a D (dentro de muestra) y a P (fuera de muestra). Puntuación: `mu`
  (bruto previsto con la regla de la base). OOF en D: `runs/cv/tcn10_T{3,5}_s0/oof.npz` donde existan.
  Control C4: los cuantiles de la ventaja prevista en P deben coincidir con `pilot_pilot.json`.

## 7. Métricas

Unidad de remuestreo: **bloques de días** (P: 10 bloques, 6–15 oct; D: 15 bloques, 21 sep–5 oct). IC del
95 % percentil, B = 2 000 réplicas, semilla 20261111. Todas las cifras en pb del nocional del clip.

1. Nivel de decisión (P, evaluador secuencial): ofrecidos, aceptados, tasa de aceptación, bruto y neto por
   operación (cociente de sumas) y neto por ventana, con IC.
2. Discriminación (P, nivel de evento, sin flujo secuencial):
   - Spearman(puntuación, `exec_gross_bp`); AUC para `y_vip9` (bruto > 4,6) y para `y_gross` (bruto > 0).
   - Ganancia del extremo: bruto medio por operación de los eventos con la puntuación en el q superior de P,
     q ∈ {0,1; 0,3; 1; 3; 10} % (el corte usa solo la puntuación de P, no sus etiquetas; misma cobertura para
     todas las puntuaciones). Nula: k = q·N eventos al azar, R = 2 000; percentil de la puntuación.
3. Calibración (P): media prevista frente a realizada por deciles y en el 1 % y 0,1 % superiores (S4: neto
   previsto; S5: bruto previsto `mu` y max_h(`mu_h`) frente al realizado al horizonte elegido; S3: probabilidad).
4. Correlación predicción–resultado dentro de muestra (D→D), fuera de pliegue (CV en D) y fuera de muestra (P).
5. Oráculo (S7) con el evaluador secuencial, en P y en las 97 ventanas: aceptación, bruto y neto por
   operación, neto por ventana.
6. Reglas fijas (S6, P, dentro de muestra): nivel de decisión y percentil frente a un filtro aleatorio con la
   misma tasa de aceptación **y la misma acción** (misma salida), con flujo secuencial.

## 8. Contrastes y multiplicidad

Primario (q = 1 %): por señal, diferencias emparejadas del bruto por operación del extremo S4 − S3, S4 − S2,
S5 − S3 y S5 − S2 (bootstrap conjunto por días; p = 2·min(P(Δ* ≤ 0), P(Δ* ≥ 0))). Familia de 12 contrastes,
corrección de Holm, α = 0,05. Los percentiles frente al azar se informan sin contraste formal.

## 9. Reglas de decisión

- Un enfoque aprendido **supera** a una línea base en una señal si Δ > 0 y su p de Holm < 0,05.
- Una puntuación **discrimina mejor que el azar** si el límite inferior del IC de su AUC(`y_vip9`) > 0,5 y su
  extremo al 1 % está por encima del percentil 97,5 de la nula.
- Una selección **alcanza el coste** si el límite inferior del IC de su bruto por operación > 4,6 pb.
- Nivel de decisión: misma regla que track0 (máxima PnL neta media por ventana en D con límite inferior del IC
  > 0; si ninguna, abstenerse).

## 10. Controles de reproducción (antes de P)

- C1. Aceptar todo en D (evaluador secuencial): −1 142 / −3 903 / −21 750 pb por ventana (track0 PREREG §2).
- C2. `explore.py` OOF en D: Spearman 0,161 / 0,319 / 0,316; bruto del 0,1 % superior 0,978 / 0,986 / 1,134
  (`track0-metalabel/logs/explore.log`).
- C3. Oráculo en las 97 ventanas: +7,7 / +1,8 / +10,3 pb por ventana con 4,1 / 0,5 / 7,1 operaciones por ventana
  (`track1-deep/DISENO.md` §2.0).
- C4. Red: cuantiles de la ventaja prevista en P (`pilot_pilot.json`).

## 11. Verificación cruzada

Segundo camino independiente y breve para: bruto por operación sin filtrar, extremo al 1 % de S4 y S5, AUC y
oráculo (pandas/scikit-learn en lugar del código principal); revisión a mano de al menos cinco eventos.

## 12. Desviaciones

(Se añaden aquí, con fecha, después de la congelación.)

- **D1 (3 dic, antes de calcular sobre P).** S4: además de las salidas de `cv_select.py v1` (regresor L2 del neto),
  se conserva el regresor Huber de `explore.py` solo para las correlaciones en D (es la fuente de 0,16–0,32); la
  puntuación S4 en P es la del regresor L2 (el único ajustado en D y aplicado al piloto por el propio estudio).
  La comprobación de la regeneración L2 es débil: el estudio solo guardó conteos (ninguna predicción ≥ −1 pb en D
  ni en P), que se reproducen; la de `explore.py` es fuerte (Spearman y medias del extremo a tres decimales).
- **D2 (3 dic, antes de P).** Selección del univariante: en T5 el diferencial es constante en D (1 tick en todos
  los eventos) y su Spearman no está definido; queda fuera de la elección. En T5 `sig·lado` e `imb1·lado` son el
  mismo rasgo (la señal T5 es el desequilibrio).
- **D3 (3 dic, hacia las 21:30). Reinicio de la máquina.** El paso s4 (evaluación sobre P) murió sin escribir ninguna
  salida (registro vacío, ningún CSV); s5 no llegó a empezar. s1–s3 habían terminado y se comprobaron (registros
  completos, controles C1–C4 correctos, parquets legibles con el número de filas esperado); no se recalcularon.
  s4 se relanzó desde cero; hasta entonces no se había calculado ninguna cifra sobre P.
- **D4 (3 dic, tras el reinicio). Optimización sin cambiar lo que se calcula.** (a) La nula del filtro aleatorio
  con flujo secuencial (§7.6) se vectoriza entre réplicas: en vez de sortear un Bernoulli por evento y recorrer la
  ventana réplica a réplica, se salta a la siguiente aceptación con un número geométrico de eventos ofrecidos, que
  tiene la misma distribución (prueba sintética: media 0,491 frente a 0,492 y desviación 0,148 frente a 0,148 con
  el bucle original). (b) La nula del extremo (§7.2) se sortea una vez por señal y q y se comparte entre
  puntuaciones (misma distribución). (c) Los rangos ponderados del bootstrap precalculan los grupos de empates
  (resultado idéntico, comprobado contra scipy y scikit-learn). (d) Una señal por proceso (3 ranuras de
  `cpu.sh`, permitidas tras el paso a 10 vCPU); la semilla de la nula pasa a ser 20261203 + índice de la señal.
  Las réplicas concretas cambian; las distribuciones, no.
