# DISENO.md — track1-deep: filtro profundo de señales T3/T4/T5

Registro de diseño e iteraciones. Cada iteración anota qué se probó, por qué, el resultado (con la métrica de
desarrollo) y lo aprendido, incluidos los fracasos. Las decisiones congeladas pasan a PREREG.md.

Métrica de desarrollo: **PnL neta por ventana de 6 h en pb del nocional del clip, comisión VIP9**, estimada
(a) fuera de línea con `mlfcommon.cv.policy_pnl` sobre pliegues *purged* por días y (b) con `mlfcommon.devreplay`
(R2 completo) en ventanas de desarrollo. Solo 21 sep–15 oct 2026. Las ventanas 16 oct–7 nov no se tocan.

---

## 0. Punto de partida: la aritmética de la comisión (15 nov, antes de READY)

Inspección de una sola ventana de desarrollo ya construida por el arnés (`20261002T12Z`, 13 187 eventos) para
dimensionar el problema. Operación virtual de la regla base (entrada y salida recorriendo el libro visible, sin
latencia ni impacto) y comisión VIP9 taker 2,3 pb por lado → **4,6 pb por viaje redondo**:

| base | eventos | bruto medio (pb) | neto VIP9 medio (pb) | P(neto > 0) | cuantil 95 % del neto | salida |
|---|---|---|---|---|---|---|
| T3 | 88 | +0,59 | −4,01 | 3,4 % | −0,67 | H = 5 s |
| T4 | 500 | +0,08 | −4,53 | 0,8 % | −3,04 | cond 97 % (0,27 s) |
| T5 | 12 599 | +0,38 | −4,23 | 0,2 % | −2,75 | H = 1 s 82 %, cond 18 % |

Lectura:

1. La ventaja bruta por operación (≈0,1–0,6 pb) es **un orden de magnitud menor que la comisión** (4,6 pb). La
   mediana de las operaciones de T5 tiene bruto 0 (el mid no se mueve en 1 s). Coincide con el estudio 1: T5 gana
   ≈ +1 000 pb brutos por ventana en R3 repartidos en ≈2 000 operaciones.
2. El filtro no puede cambiar la salida ni el horizonte (`HARNESS`: solo decide el tamaño en [0, size_max] de la
   entrada; la base sale por H_s o por su condición). Por tanto la PnL del filtro es Σ tamaño_i · neto_i sobre los
   eventos aceptados: **solo gana si identifica eventos con E[bruto | contexto] > 4,6 pb**, es decir, momentos de
   volatilidad extrema (σ de 1 s ≳ 5–10 pb) alineados con la señal. Son el 0,2–3 % de los eventos.
3. Consecuencias para las hipótesis: "mejor que la base sin filtrar" es trivial (abstenerse siempre da 0 ≫ −8 670 pb
   en R3); la comparación informativa es **frente a track0 y frente a 0**. "Rentable neto" (media > 0 con IC que
   excluye 0) es la hipótesis ambiciosa y se prerregistrará por separado de "no peor que 0" y "mejor que track0".
4. La métrica oficial está en pb del **nocional del clip base**; un tamaño > 1 en los eventos confiados multiplica
   la PnL (y el impacto en R3). `size_max` es, por tanto, una palanca legítima que se estudiará como brazo aparte.

Estas cifras son de una ventana y sirven para dimensionar; los números del conjunto completo se añadirán en §2.

---

## 1. Plan de diseño (antes de READY)

### 1.1 Interfaz que hay que cumplir (`common/mlfcommon`, leído)

- `SignalFilter.decide(ev) -> float` por evento de señal; `ev.x` = 31 rasgos `FEATURES` (los 16 de
  `xover.features.VECTOR` + 15 extra), `ev.context(s)` = últimas `10·s` barras de 100 ms con 11 canales
  (`mid, perp_last, spread, bid_qty, ask_qty, imb1, imb5, buy_vol, sell_vol, n_trades, perp_n`), `ev.book`
  (20 niveles), `ev.side`, `ev.sig`. `mlfcommon.data.ctx_matrix` da la misma matriz normalizada (n_barras × 11)
  fuera de línea y en línea.
- `on_outcome(TradeOutcome)` entrega el neto realizado de cada operación aceptada: permite adaptación en línea
  dentro de la ventana.
- Módulo y artefactos cargados por ruta absoluta con sha256 fijado; una especificación = un filtro congelado.
  La evaluación oficial usa `track1-deep/.venv/bin/python` si existe: el venv debe tener todo (torch, pandas…).
- Etiquetas del conjunto de desarrollo: `exec_gross_bp`, `net_bp_<comisión>`, `y_vip9`, horizontes fijos
  `fwd_*`, triple barrera `tb_*`, `avail_unfiltered`; evaluador fuera de línea `policy_pnl` que respeta la regla de
  ocupación/bloqueo de la base.

### 1.2 Hipótesis de modelado

- **H-M1 (meta-etiqueta económica).** Predecir directamente el bruto esperado del viaje redondo de la base,
  g(x) = E[exec_gross_bp | x, contexto], y aceptar si g(x) − 4,6 − m > 0 (m = margen por latencia/impacto de R2 y
  por incertidumbre, elegido en validación). Es la forma de meta-etiquetado coherente con la métrica.
- **H-M2 (la secuencia aporta sobre el vector).** Las barras de los últimos 10–30 s (intensidad de trades,
  perp, cola, spread) predicen la escala del movimiento inminente (agrupación de volatilidad) mejor que los
  rasgos instantáneos; un codificador de secuencia compacto mejorará la PnL fuera de línea frente a GBDT/MLP
  sobre `FEATURES`. Si no lo hace, se dirá.
- **H-M3 (abstención aprendida).** Una cabeza de abstención (Deep Gamblers) o la salida directa de tamaño
  entrenada con la PnL neta (pérdida consciente del coste, con regularización de rotación) iguala o supera a la
  regla "g(x) > umbral".
- **H-M4 (robustez sim/real).** Un conjunto de 5 semillas y un margen calibrado de forma conservadora
  (conformal risk control sobre la pérdida de los aceptados) degradan menos al pasar de R2 a R3 que un modelo
  único con umbral ajustado por validación; la adaptación en línea del umbral (ACI con `on_outcome`) se prueba
  como brazo opcional.

### 1.3 Representación

- Canonización por lado: para `side = −1` se intercambian bid↔ask y buy↔sell y se cambia el signo de los canales
  con signo (`ret_bp, imb1, imb5, perp_gap_bp`, y los rasgos `sig, imb*, ofi_z*, ti*, ret*, gap*, micro_bp`). El
  modelo predice siempre el bruto de una "compra" canónica: dobla los datos efectivos e impone simetría.
- Rasgos tabulares estandarizados de forma robusta (mediana/IQR del pliegue de entrenamiento), recortados a ±10,
  NaN → 0. Nada se estima con datos de validación/test.
- Contexto: `ctx_matrix` (ya normalizado por barra de decisión) de 10 s o 30 s; se ensaya la longitud.
- No se usa el libro bruto por niveles en la línea principal (LITERATURA §1.1, Wu et al.). Una línea base
  DeepLOB/TLOB sobre 20 niveles se entrenará solo si se concede GPU (GPU-REQUEST.md), como comparación.

### 1.4 Modelos y pérdidas (orden de iteración)

| id | modelo | entrada | salida / pérdida | para qué |
|---|---|---|---|---|
| B0 | accept_all / reject_all / oráculo | — | — | cotas: sin filtrar, 0 y límite superior |
| B1 | regresión logística y GBDT (sklearn) | `FEATURES` | P(y_vip9) y E[bruto] | línea base tabular (comparable a track0) |
| B2 | MLP | `FEATURES` | μ, log σ (t de Student ν=3) + logit y | ¿no linealidad tabular? |
| S1 | TCN causal dilatada (≈3–6·10⁴ par.) + MLP | contexto 10/30 s + `FEATURES` | ídem | H-M2 |
| S2 | GRU pequeño | ídem | ídem | alternativa recurrente |
| S3 | transformer compacto (tipo MBOFormer, d=16–32) | ídem | ídem | alternativa de atención |
| L1 | mejor de S* | ídem | + cabeza de abstención (gambler, o = 2–4) | H-M3 |
| L2 | mejor de S* | ídem | tamaño directo, pérdida −Σ s(x)(bruto − 4,6) + λ Σ s(x) | H-M3, coste explícito |
| E1 | conjunto de 5 semillas del mejor | ídem | media de μ; margen por CRC | H-M4 |

Regla de decisión común: tamaño = 1 si μ̂ − 4,6 − m > 0 (o tamaño ∝ (μ̂ − 4,6)/σ̂ recortado a `size_max` en el
brazo de dimensionamiento), 0 en otro caso.

### 1.5 Protocolo de validación

1. Pliegues *purged* por días (`mlfcommon.cv.purged_day_folds`, 5 pliegues, embargo 1 día, horizonte 60 s) dentro
   de la **calibración** (21 sep–5 oct) para seleccionar modelo, hiperparámetros y margen m.
2. Una sola mirada al **piloto** (6–15 oct) como holdout ordenado en el tiempo para los finalistas.
3. `devreplay` en R2 (y R1) sobre ventanas del piloto para los 2–3 finalistas: confirma que la PnL fuera de línea
   se traduce en PnL de replay.
4. Cinco semillas por configuración; se informa media e IC bootstrap por días.
5. Latencia por llamada medida en un hilo (`torch.set_num_threads(1)`) con el filtro real.
6. Opcional (si el presupuesto de CPU lo permite): cintas de sombra R3 de un subconjunto de ventanas de desarrollo
   (`BridgeEnv.run_shadow`, ≈8 min/ventana) para medir el desplazamiento R2 → R3-sombra del filtro antes de
   congelar. Nunca se ejecuta R3 sobre ventanas de evaluación en desarrollo.

### 1.6 Riesgos identificados

- Base rate de positivos 0,2–3 %: las métricas de clasificación serán inútiles; se evalúa en PnL con IC.
- Colas pesadas en el bruto (máx. 16,6 pb, mín. −23 pb en una ventana): pérdidas robustas (t de Student / Huber),
  recorte del objetivo en entrenamiento, nunca en evaluación.
- Fuga sutil por normalización o por solapamiento de episodios de señal: toda estadística se ajusta en el pliegue
  de entrenamiento; validación por días con purga.
- Sobreajuste del margen m: se elige por pliegue interno y se fija antes del piloto.

---

## 2. Iteraciones

### 2.0 Techo de cualquier filtro de puerta (conjunto completo, 97 ventanas; 15 nov 20:45)

Análisis sobre `events.parquet` (1 018 007 eventos) con `policy_pnl` (regla de ocupación real). "Oráculo" = aceptar
exactamente los eventos con neto VIP9 > 0 (previsión perfecta): es la cota superior de cualquier filtro con
tamaño ≤ 1.

| base | eventos | P(neto > 0) | bruto medio | neto medio ganadores (p90) | **oráculo** VIP9 / ventana | oráculo tamaño 3 | aceptar todo VIP9 | aceptar todo sin comisión |
|---|---|---|---|---|---|---|---|---|
| T3 | 37 132 | 1,24 % | 0,49 pb | +2,07 (5,05) | **+7,7 pb** (4,1 op./vent.) | +23,2 | −1 150 | +137 |
| T4 | 93 376 | 0,06 % | 0,07 pb | +3,24 (10,0) | **+1,8 pb** (0,5 op./vent.) | +5,3 | −3 957 | +65 |
| T5 | 887 499 | 0,08 % | 0,19 pb | +1,46 (3,28) | **+10,3 pb** (7,1 op./vent.) | +30,9 | −21 707 | +988 |

Condicionales (medias del bruto por decil): el decil superior de volatilidad (`f_vol`) da 0,69 / 0,12 / 0,52 pb
(T3/T4/T5); el decil superior de |señal| da **menos** bruto que los centrales (T3: 0,34 frente a 0,52; T5: 0,17
frente a 0,23): las señales extremas revierten. Top volatilidad × top |señal| en T3: n = 53, bruto 1,06 pb,
P(neto > 0) = 13 %. Hora del día y spread no separan nada. Los días de fin de semana (26–27 sep, 3–4 oct,
10–11 oct) tienen el bruto más bajo (T5: 0,03–0,08 frente a ≈0,2 pb).

**Conclusión de partida.** Ningún corte observable acerca E[bruto | x] a los 4,6 pb de comisión; el filtro óptimo
en valor esperado se abstiene casi siempre y la PnL alcanzable está acotada por ≈ +8/+2/+10 pb por ventana (con
tamaño 1). La precisión de equilibrio para operar es ≈ 4,1/(4,1 + 1,5) ≈ 73 % (perder −4,1 frente a ganar +1,5):
cualquier filtro que opere con menos precisión pierde. La pregunta empírica que queda, y la que responde esta
pista, es si un modelo de secuencia identifica una cola (0,05–0,5 % de los eventos) con esa precisión; si no, la
decisión correcta es abstenerse (PnL 0) y así se prerregistra. Para comparar modelos cuando la PnL ≈ 0 se usan,
además de la PnL, la **ganancia de ordenación** (bruto medio y P(neto > 0) en el 0,05–5 % superior de la
puntuación) y la calibración de μ̂ (`mlf1.analyze`).

Prueba de humo del arnés propio (T3, GBDT, 3 pliegues, solo calibración): el margen elegido en validación interna
no acepta nada (0 op./ventana en validación) y en test acepta 0,16 op./ventana con PnL −0,79 pb [−1,84; 0,00]; la
regla por probabilidad (p*) pierde −2,6 pb. Oráculo en esos pliegues: +8,1 pb. Equivalencia fuera de línea/en
línea del contexto verificada (diferencia máxima 4,8·10⁻⁷) y exportación TorchScript = modelo eager.

### 2.1 Estructura temporal de la ventaja y cambio del espacio de acción (15 nov 21:00)

**Nota.** track0 confirma de forma independiente el techo (LightGBM fuera de pliegue: el 0,1 %
superior gana ≈1 pb bruto: T3 0,98, T4 0,99, T5 1,13; P(bruto > 4,6) ≤ 5 % incluso ahí). El arnés se ampliará
(`common/READY.v2`): el filtro podrá elegir también la **salida** (horizonte, barrera o modelo) y el **tipo de
ejecución** por pata (límite pasiva al toque con TTL frente a mercado). Con VIP9, maker/maker cuesta 2,2 pb;
con lp_rebate, −1,6 pb (se cobra). Un resultado nulo bien documentado es válido; no se fuerza la rentabilidad.

**Ventaja por horizonte** (media de `fwd_h` en la dirección de la señal, pb, 97 ventanas):

| base | 0,5 s | 1 s | 2 s | 5 s | 10 s | 30 s | 60 s | sd a 30 s | P(fwd₃₀ > 2,2) |
|---|---|---|---|---|---|---|---|---|---|
| T3 | 0,16 | 0,24 | 0,37 | 0,57 | 0,73 | 0,86 | 0,88 | 3,9 | 26,6 % |
| T4 | 0,16 | 0,21 | 0,28 | 0,39 | 0,48 | 0,54 | 0,54 | 4,4 | 25,0 % |
| T5 | 0,14 | 0,22 | 0,33 | 0,52 | 0,68 | 0,83 | 0,88 | 3,7 | 26,0 % |

La ventaja crece con el horizonte y **se satura en ≈0,9 pb hacia 30–60 s** (T4 en ≈0,55). Por quintil de
volatilidad, el máximo a 30–60 s es ≈0,95–1,05 pb. Barrera triple ±2σ√30 s: toma de beneficio 18 % / stop 6 % /
vertical 76 % (T3). El spread es 1 tick ≈ 0,001 pb: no hay spread que capturar; toda la economía es deriva frente a
comisión. Por tanto, incluso con el espacio de acción ampliado:

- maker/maker a VIP9 (2,2 pb) sigue por encima de la ventaja máxima media a cualquier horizonte ≤ 60 s;
- mercado de entrada + salida pasiva (3,4 pb) y mercado/mercado (4,6 pb) también;
- solo con lp_rebate (−1,6 pb por viaje redondo pasivo/pasivo) el signo de la comisión ayuda, y entonces lo que
  manda es la selección adversa y la probabilidad de llenado de las órdenes pasivas (medidas por las reglas de
  cada entorno), que en el estudio 1 hundieron a los creadores de mercado incluso con rebate.

**Diseño para v2.** El objeto científico pasa a ser la **estructura temporal de la alfa**: cabezas multihorizonte
μ̂_h(x) para h ∈ {1, 5, 10, 30, 60} s (t de Student por horizonte) junto con el bruto de la regla base; la política
elige (tipo de entrada, horizonte/tipo de salida) maximizando E[deriva_h] · P(llenado) − coste(tipo) − selección
adversa estimada, con los costes de VIP9, y se abstiene si el máximo es negativo. Con la ventaja ≈1 pb y costes
≥ 2,2 pb el resultado esperado a VIP9 es la abstención: se evaluará con el evaluador v2 cuando exista y se
prerregistrará lo que salga (incluido el nulo). Se informa también a comisión cero (¿conserva el filtro la
ventaja bruta?).

**Ganancia de ordenación (T3, solo calibración, OOF, prueba de humo).** TCN 10 s (2 épocas, 32 899 par.):
Spearman(μ̂, bruto) = 0,199; GBDT: 0,168. Bruto medio en el 1 % superior de μ̂: 1,07 (TCN) y 0,94 (GBDT) pb;
P(neto > 0) ≈ 6–8 %. Calibración de μ̂ razonable en ambos (decil superior: μ̂ 0,79 → bruto 0,87 TCN; 1,11 → 0,87
GBDT, algo optimista). Los modelos **sí ordenan** los eventos (ρ ≈ 0,2 con un rendimiento a 5 s es una señal real),
pero la media condicional alcanzable es ≈1 pb: coincide con track0.

**Latencia por llamada (medida, un hilo, máquina cargada con 2 trabajos).** TCN de 33 549 parámetros con 100
barras × 11 canales, exportado con `torch.jit.trace` y cargado por `DeepFilter` (bench `mlf1.bench_latency`,
170 eventos reales de T3): p50 1,19 ms, p95 1,56 ms, p99 5,1 ms incluyendo la construcción del contexto
(`ctx_matrix` + canonización: 0,05 ms p50) y la sobrecarga de Python. Solo la pasada del modelo (lote 1): p50 0,50
ms, p95 0,85 ms; `torch.jit.freeze` y `optimize_for_inference` la hacen más lenta (0,67 y 0,99 ms p50), así que
se conserva la traza simple. Presupuesto del arnés: < 1 ms orientativo; con ≈9 000 eventos de T5 por ventana el
coste añadido por ventana es ≈10 s sobre los ≈25 s de la reproducción R2. Si hace falta, ONNX Runtime o un modelo
con menos barras (50) bajan la cifra; se decidirá con el modelo final.

### 2.2 Trabajos GPU (aprobados, Vertex AI por lotes; 15 nov 21:10)

El propietario aprueba la GPU como trabajos por lotes (1× T4 spot, sin SSH). Preparado en `gpu/` (ver
`GPU-JOBS.md`): `gpu_job.py` + un JSON por barrido; lectura de un directorio de datos con el export común
(`events.parquet`, `bars.parquet`); salidas con `result.json`, `oof.npz`, artefactos TorchScript y `SHA256SUMS`;
**reanudable** (checkpoint por pliegue y época, `DONE` por corrida; `tests/test_resume.py`: la reanudación
reproduce exactamente la corrida sin interrupción); semillas deterministas; GPU-horas en `job_<nombre>.json`.
Un *shim* de `mlfcommon` sin dependencia de xover reproduce constantes, barras, contexto, pliegues y `policy_pnl`
(`tests/test_shim.py`). Barridos previstos: 5 modelos × 5 semillas × 3 bases (75 corridas) y variantes de pérdida
(abstención Deep Gamblers, tamaño directo con coste, sin cabezas de horizonte), ≈25–30 GPU-h; solo el barrido de T5
es impracticable en CPU (≈3 h por corrida). Mientras tanto la iteración sigue en CPU con T3 (completa) y una
semilla de T5.

### 2.3 Economía del espacio de acción v2 (arnés v2, 15 nov 21:20)

Con `READY.v2` el filtro puede devolver `Decision(size, hold_s, exit, entry/exit_exec pasiva con TTL…)`. El conjunto
v2 añade `q_touch_same/opp`, `tick_bp` y los tiempos de llenado pasivo `pe_/px_{R1,R2}_{full,first}_s` (simulador
validado al 99,8–100 % frente al ejecutor R1/R2). Con la trayectoria del mid (`forward_path`, solo etiqueta) se
calcula el resultado contrafactual de cada acción por evento. Hechos (97 ventanas, reglas R2, VIP9):

| | T3 | T4 | T5 |
|---|---|---|---|
| P(entrada pasiva llena ≤ 1 s / ≤ 5 s), R2 | 3,2 % / 12,6 % | 9,7 % / 23,2 % | 2,0 % / 11,0 % |
| deriva tras el llenado pasivo (TTL 5 s), h = 5 s / 60 s | −1,33 / −1,75 | −1,08 / −1,37 | −1,36 / −1,54 |
| deriva con entrada a mercado en los **mismos** eventos, h = 5 s | −1,09 | −1,00 | −1,06 |
| neto por operación llenada, pasiva/mercado, VIP9 (3,4 pb) / lp_rebate (1,5 pb), h = 5 s | −4,7 / −2,8 | −4,5 / −2,6 | −4,8 / −2,9 |
| P(salida pasiva llena ≤ 1 s) en la salida de la base | 16,9 % | 25,9 % | 22,2 % |
| bruto base si la salida pasiva se llena / no se llena | 0,84 / 0,42 | 0,17 / 0,04 | 0,32 / 0,15 |
| "siempre pasiva TTL 1 s, h = 5 s" (pb/ventana) | −48 | −312 | −408 |
| "siempre mercado, h = 60 s" (pb/ventana) | −518 | −845 | −1 084 |
| oráculo retrospectivo sobre {abstener, M_h, P_τ,h} | +136 | +258 | +425 |

Lectura:

1. **La selección adversa de la entrada pasiva es constitutiva**: la orden se llena solo cuando el precio atraviesa la
   cola propia, es decir, cuando la señal falla; la deriva posterior es de −1,1 a −1,7 pb y la deriva con entrada a
   mercado en esos mismos eventos es igualmente negativa (≈ −1,0). Con el rebate (−0,8 pb por pata pasiva) el neto
   sigue en −2,5 a −3,2 pb por operación llenada. No hay comisión que lo compense.
2. La salida pasiva sí tiene selección **favorable** (se llena cuando el precio ya se ha movido a favor), pero se
   llena el 17–26 % de las veces y ahorra 1,2 pb: ≈ 0,25 pb por operación de media.
3. El oráculo sobre acciones es una cota inflada: elige h = 60 s a posteriori (60 % de las elecciones) explotando
   la varianza de 60 s (sd 5–11 pb); ninguna regla fija se le aproxima (todas pierden cientos de pb/ventana).
4. Conclusión provisional: el espacio de acción v2 no cambia el signo. Lo que queda por comprobar con modelos (y
   se hace a continuación) es si **condicionalmente** existen (a) llenados pasivos no adversos predecibles, o (b)
   horizontes con deriva predicha > 4,6 pb (mercado) o > 3,4 pb (mercado + salida pasiva).

### 2.4 Comparación de modelos en T3 y predictibilidad condicional (15 nov 21:30; CV purgada 5 pliegues, calibración)

OOF sobre 20 912 eventos de T3 (una semilla; cabezas multihorizonte; margen y umbral elegidos en validación
interna por pliegue):

| modelo | parámetros | ρ(μ̂, bruto base) | ρ a 1 s / 5 s / 10 s / 30 s / 60 s | bruto medio en el 1 % superior de μ̂ | PnL OOF regla μ (pb/vent., IC 95 %) | op./vent. |
|---|---|---|---|---|---|---|
| GBDT (tabular) | — | 0,137 | 0,31 / 0,21 / 0,13 / 0,06 / 0,03 | 0,99 | −0,85 [−1,70; −0,18] | 0,21 |
| MLP (tabular) | ≈6·10³ | 0,181 | 0,36 / 0,27 / 0,20 / 0,10 / 0,07 | 0,91 | −0,28 [−0,72; 0,00] | 0,10 |
| TCN 10 s | 33 549 | **0,219** | **0,42** / 0,30 / 0,21 / 0,10 / 0,07 | 1,35 | −0,25 [−0,73; 0,12] | 0,24 |
| GRU 10 s | ≈12·10³ | 0,217 | 0,43 / 0,30 / 0,22 / 0,11 / 0,08 | 1,14 | −0,34 [−0,70; 0,02] | 0,24 |

(Oráculo de la regla base en los mismos pliegues: +8,1 pb/ventana; aceptar todo: −1 129.)

- **H-M2 (la secuencia aporta)**: sí en ordenación. Los codificadores de secuencia suben ρ(μ̂, bruto) de 0,14–0,18 a
  0,22 y la ρ a 1 s de 0,31–0,36 a 0,42–0,43. La predictibilidad decae con el horizonte (ρ ≈ 0,07 a 60 s).
- **PnL**: ninguno sale de ≈0; todos los modelos abstienen casi siempre (0,1–0,24 op./ventana) y el 1 % superior
  de μ̂ gana ≈1,0–1,4 pb brutos. Coincide con track0.
- **Selección adversa no condicionable** (GBDT, CV purgada, eventos con llenado pasivo ≤ 5 s): la deriva posterior
  al llenado no es predecible (ρ OOF 0,04 / 0,10 / 0,07 a 5 s en T3/T4/T5; decil superior −1,3 / −0,9 / −1,2 pb;
  a 30 s ρ ≈ 0). La probabilidad de llenado sí lo es (AUC 0,79–0,84), pero un llenado predecible sigue siendo un
  llenado adverso. Cierra la vía (a) de §2.3.
- **Un bolsillo en T4** (vía (b)): el 0,1 % superior de la deriva predicha a 30/60 s realiza +6,1/+11,3 pb OOF
  (n ≈ 93). Con un umbral a priori sobre la dislocación perp–spot en la dirección de la señal (`gap1·side`):
  > 3 pb → 3,2 ev./vent., deriva 1/5/10/30/60 s = +1,2/+1,6/+1,9/+2,2/+2,5; > 5 pb → 0,8 ev./vent., +3,1/+4,5/+5,4/
  +6,0/+6,2 (se 2,5); > 8 pb → 0,3 ev./vent., +8,6/+9,6/+8,8/+11,4/+12,1. El spot recupera aproximadamente la
  dislocación y lo hace casi todo en 5–10 s; la base T4 lo desaprovecha saliendo a 1 s. Neto VIP9 con > 5 pb y
  h = 5–10 s: ≈ 0 a +1 pb por operación, ≈ +0,5 pb/ventana, con dispersión diaria enorme (medias diarias de −8 a
  +42). T3 y T5 no tienen análogo (extremos de |señal|: +0,4 y +0,8 pb a 60 s).
- Diseño v2 que se sigue: política de estructura temporal `argmax_h μ̂_h − 4,6 − m`, salida temporal a mercado
  (`mlf1.policy_ts`), con m por validación interna; T3/T5 se esperan en abstención y T4 con ≈1 operación por ventana.

### 2.5 GPU operativa y registro de GPU-horas (15 nov 21:45)

Vertex AI Custom Training (1× T4 spot). El trabajo copia `track1-deep/code`; dentro se usa el *shim* de `mlfcommon`
(`code/gpu/shim`) y el export común. Entorno del trabajo: Python 3.11.14, torch 2.9.1+cu126, numpy 2.3.4,
scikit-learn 1.9.1, pandas 3.1.1. El artefacto TorchScript trazado en CUDA carga en el venv CPU de VM3 (verificado).

| trabajo | contenido | GPU-h | acumulado |
|---|---|---|---|
| t1-smoke | prueba de la tubería (CV 2 pliegues 1 época + final) | 0,05 | 0,05 |
| t1-t4-quick | T4: gbdt, mlp, tcn10, gru10, tcn30, tfm10 (1 semilla, 5 pliegues, política de estructura temporal) | (en curso) | |

### 2.6 Sombras R3 de ventanas de desarrollo: primer vistazo (15 nov 21:50; UNA ventana, 20260921T12Z)

`scripts/make_shadows.py` genera la cinta de sombra R3 (`BridgeEnv.run_shadow`, ≈18 min con la máquina cargada) y
el conjunto de eventos R3sh2 (reglas R2 sobre la sombra, mismo etiquetador del arnés) para 13 ventanas de desarrollo
espaciadas. Primera ventana (indicativo, se confirmará con las 13):

- Desplazamiento de rasgos real → sim: VPIN mediano 0,34–0,35 → 0,24 (KS 0,85–0,98, como en el estudio 1);
  |imb1| de los eventos de T3 0,88 → 0,42; profundidad a 5 niveles ≈ 1,5–2× mayor en la sim; `gap1` (perp real −
  spot simulado) mayor en la sim (T4: 0,18 → 0,61 pb de mediana). Eventos por ventana: T3 170 → 240, T4 849 → 656,
  T5 10 855 → 6 491.
- Etiquetas: bruto medio de la regla base mayor en la sim (T4 0,12 → 1,05; T3 0,27 → 0,93), coherente con el
  término de fidelidad positivo del estudio 1 (la sim es más benigna para las tomadoras).
- **Bolsillo de T4 en la sim**: con `gap1·side > 3` hay 160 eventos (frente a 11 reales) con deriva +3,1 / +2,9 /
  +2,5 pb a 5/30/60 s. Si se confirma, el spot simulado sigue al perp real con retardo (anclaje al precio real) y la
  entrada T4 del filtro rendiría **más** en R3sh2/R3 que en R2: predicción a contrastar en H4 (signo contrario al
  que se temía a priori).

### 2.7 El bolsillo de T4 bajo validación honesta (15 nov 22:05)

Regla de un parámetro "dislocación perp→spot" (`gap1·side > umbral`, salida temporal a mercado a h), con umbral
∈ {2…8 pb} y h ∈ {5, 10, 30, 60 s} elegidos en la validación interna de cada pliegue (CV purgada, calibración,
T4, 55 254 eventos):

- OOF: **−1,6 pb/ventana [−4,5; +1,2] a VIP9**, 0,55 operaciones/ventana, bruto +0,9 pb/ventana; a comisión cero
  +0,9 [−1,9; +3,6]. Los pliegues eligen casi siempre umbral 6 pb y h = 60 s; el pliegue 3 gana (+2,5) y los otros
  cuatro pierden.
- Reglas fijas a priori (sin selección): umbral > 5 pb, h = 10 s → +0,13 [−2,9; +4,0] (0,72 op./vent., bruto
  +3,5); umbral > 3 pb pierde −6 a −10 pb/ventana a cualquier h (3 op./vent.).
- Los modelos (GPU, `t1-t4-quick2`: GBDT, MLP, TCN 10 s, GRU 10 s con la política de estructura temporal y margen
  elegido en validación) se abstienen casi por completo en T4: 0–0,05 op./vent.; GRU +0,9 [−2,1; +4,7] en un
  pliegue. La regresión con colas pesadas encoge las predicciones extremas y el margen de validación, con ≈10
  eventos del bolsillo por bloque, elige abstenerse.

**Conclusión**: el bolsillo existe en bruto (≈ +3 pb/ventana en 0,7 operaciones) pero a VIP9 su neto es
estadísticamente indistinguible de 0 y la selección honesta de parámetros lo convierte en pérdida. **No hay subconjunto
aprendible que supere los costes de VIP9 en ninguna base**: resultado nulo, que se prerregistra como tal. La política
final será la de estructura temporal con margen por validación (equivalente en la práctica a la abstención), y la
hipótesis H3 (> 0) se declara con expectativa de no confirmación.

## 3. Decisión de diseño final (15 nov 22:25; números del piloto pendientes)

**Elección.** Un codificador TCN causal dilatado de 10 s (100 barras × 11 canales canónicos; 4 bloques, 32 canales;
33 549 parámetros) con rama tabular y cabezas μ̂, log σ̂, p̂ y μ̂_h (h ∈ {1, 5, 10, 30, 60} s), uno por base, entrenado
con todas las ventanas de desarrollo; política de estructura temporal `argmax_h μ̂_h − 4,6`, aceptar si > m = 0,
salida temporal a mercado (`Decision` v2). Motivos:

1. Entre los modelos probados es el que mejor ordena los eventos (T3: ρ(μ̂, bruto) 0,219; T4: 0,50; a 1 s ρ 0,42 y
   0,57), a igualdad de PnL (todos ≈ 0 por abstención). GRU queda a la par (0,217 / 0,47) con menos parámetros;
   se prefiere la TCN por su latencia determinista (sin recurrencia) y porque ya está validada de extremo a extremo
   (exportación trazada, equivalencia, latencia, `devreplay`).
2. La regla de valor esperado con m = 0 es la decisión racional dado el modelo: con VIP9 solo opera si predice una
   deriva mayor que la comisión. En CV ningún margen ≥ −2 produjo operaciones (las predicciones con pérdida t de
   Student quedan encogidas, máximo ≈ 2,6 pb en T4): en desarrollo el filtro es la abstención, y en evaluación su
   única salida de ese comportamiento sería predecir una ventaja > 4,6 pb en eventos extremos no vistos.
3. No se usa el tamaño > 1 (el signo del valor esperado no cambia con el tamaño), ni la ejecución pasiva (adversa
   por construcción), ni la abstención aprendida (Deep Gamblers) ni el tamaño directo: con la ventaja un orden de
   magnitud por debajo del coste, estas variantes solo pueden redistribuir una pérdida; se dejan como corridas de
   ablación en el barrido GPU (`losses_*.json`) para documentar que no cambian la conclusión.
4. Ablación mecanicista `t1_T4_gap` (regla de dislocación, sin aprendizaje, parámetros a priori) para contrastar
   la predicción sim/real de H4.

**Protocolo que sigue.** Modelos entrenados en GPU (`t1-finals`): versión "cal" (solo calibración) para la **única
mirada al piloto** (`mlf1.pilot_eval` + `devreplay` R1/R2 + `shadow_replay` R3sh2) y versión "all" (calibración +
piloto) para congelar. **Mirada única al piloto (39 ventanas, 6–15 oct; modelos entrenados solo con calibración, GPU `t1-finals`,
`mlf1.pilot_eval`, 15 nov 23:00):**

| entrada | eventos | op./ventana | PnL VIP9 (IC 95 %) | PnL cero | máx. ventaja predicha |
|---|---|---|---|---|---|
| TCN 10 s, política TS, T3 | 14 990 | 0,00 | 0,00 | 0,00 | −1,33 pb |
| TCN 10 s, política TS, T4 | 38 122 | 0,00 | 0,00 | 0,00 | −2,50 pb |
| TCN 10 s, política TS, T5 | 359 001 | 0,00 | 0,00 | 0,00 | −1,25 pb |
| regla de dislocación T4 (umbral 5 pb, h = 10 s) | 38 122 | 0,62 | **+1,37 [−0,37; +3,43]** | +4,20 | — |

(Referencias en el piloto: oráculo de la regla base +7,1 / +2,5 / +8,7 pb/ventana; aceptar todo −1 183 / −4 048 /
−22 011.) Los filtros profundos se abstienen en todo el piloto: nunca predicen una deriva por encima de la comisión.
La ablación mecanicista repite el resultado de la calibración (positiva, IC que incluye 0). Las reproducciones en R2
(`devreplay`, 39 ventanas) y en las sombras R3 (5 ventanas) se añaden al terminar (`runs/dev/pilot_replay`,
`runs/dev/pilot_shadow`).


### 3.1 Cierre de la mirada única al piloto y consolidación (16 nov 2026)

**Reproducciones del piloto** (envoltorio oficial, `mlfcommon.devreplay`; modelos entrenados solo con calibración,
`runs/dev/pilot_replay`, 39 ventanas, VIP9, pb/ventana, IC 95 % por días):

| entrada | R1 | R2 | R2 a comisión cero | aceptación |
|---|---|---|---|---|
| TCN 10 s, política TS (`t1cal_T3`, `t1cal_T4`, `t1cal_T5`) | 0,00 | 0,00 | 0,00 | 0 eventos en 39 ventanas (las tres) |
| regla de dislocación T4 (`t1_T4_gap`) | +0,99 [−0,54; +2,55] | +0,91 [−0,53; +2,41] | +3,72 [+1,19; +6,43] | 0,08 % de los eventos (≈0,8/ventana) |
| T3 / T4 / T5 sin filtrar (R2) | | −1 237 / −4 196 / −22 382 | +146 / +64 / +1 020 | 100 % |

La reproducción confirma la estimación fuera de línea (`pilot_eval`: +1,37 [−0,37; +3,43] para la regla de
dislocación; filtros profundos sin ninguna operación).

**Sombras R3 de desarrollo** (`runs/dev/pilot_shadow`, `scripts/shadow_replay.py`; 5 de las 13 ventanas previstas,
todas de calibración: 21, 23, 25, 27 y 29 sep, 12Z; reglas R1/R2 sobre la cinta de sombra = R3sh1/R3sh2). Las 8
restantes no se generaron (≈15–18 min de CPU cada una) porque el plan las marcaba como opcionales y no cambian
ninguna decisión. Mismas 5 ventanas, VIP9 (cero), pb/ventana:

| entrada | R1 | R2 | R3sh1 | R3sh2 |
|---|---|---|---|---|
| `t1cal_T3/T4/T5` | 0 (0) | 0 (0) | 0 (0) | 0 (0) |
| `t1_T4_gap` | −1,0 (+1,7) | −1,1 (+1,7) | **+14,1 [+2,1; +26,7]** (+72,7) | **+12,1 [+1,0; +25,5]** (+70,7) |
| T4 sin filtrar | −3 762 (+149) | −3 830 (+81) | −2 650 (+672) | −2 731 (+591) |

Lectura: (1) los filtros profundos siguen sin operar también en la sombra, pese al desplazamiento de rasgos
real → sim (§2.6); (2) la predicción de §2.6 se confirma en 5 ventanas: la regla de dislocación rinde en la sombra
≈40 veces su bruto de la cinta real (26–44 llenados/ventana frente a 1–7 en R1/R2), porque el spot simulado sigue al perp
real con retardo. Es un efecto de fidelidad del simulador, no una ventaja explotable en el mercado real: se
prerregistra como predicción falsable (H4b) y se excluye explícitamente del criterio de éxito de la pista.
Coincide en signo con el término de fidelidad positivo de T4 en el estudio 1 (T4 sin filtrar pierde menos en la sombra).

**Barridos GPU completos** (CV purgada 5 pliegues, calibración, 5 semillas salvo T4; política de estructura
temporal con margen elegido en validación interna; `runs/sweep_report.csv`; media ± sd entre semillas):

| base | modelo | ρ(μ̂, bruto) | ρ a 1 s | bruto medio 1 % superior (1 s / 60 s) | PnL OOF VIP9 (pb/vent.) | op./vent. |
|---|---|---|---|---|---|---|
| T3 | MLP | 0,18 | 0,36 | 0,85 / 1,91 | −0,14 ± 0,09 | 0,04 |
| T3 | GRU 10 s | 0,22 | 0,42 | 1,13 / 1,87 | −0,14 ± 0,27 | 0,08 |
| T3 | **TCN 10 s** | 0,22 | 0,42 | 1,22 / 1,64 | −0,07 ± 0,22 | 0,10 |
| T3 | TCN 30 s | 0,22 | 0,42 | 1,23 / 1,77 | +0,05 ± 0,11 | 0,09 |
| T3 | transformer 10 s | 0,22 | 0,42 | 1,26 / 2,08 | −0,02 ± 0,74 | 0,26 |
| T3 | TCN 10 s + abstención (gambler) | 0,22 | 0,42 | 1,22 / 1,39 | 0,00 ± 0,16 | 0,09 |
| T3 | TCN 10 s + tamaño directo | 0,21 | 0,42 | 1,21 / 1,52 | −0,10 ± 0,28 | 0,12 |
| T4 (1 semilla) | GBDT / MLP / GRU / **TCN 10 s** | 0,31 / 0,24 / 0,47 / 0,50 | 0,52 / 0,52 / 0,56 / 0,57 | — | −0,62 / 0 / +0,18 / +0,06 | 0,74 / 0 / 0,03 / 0,02 |
| T5 | MLP | 0,32 | 0,38 | 0,89 / 1,19 | −0,08 ± 0,20 | 0,04 |
| T5 | GRU 10 s | 0,40 | 0,42 | 1,29 / 1,92 | −0,29 ± 0,60 | 0,14 |
| T5 | **TCN 10 s** | 0,38 | 0,42 | 1,32 / 1,79 | −0,78 ± 0,55 | 0,27 |
| T5 | TCN 30 s | 0,36 | 0,43 | 1,34 / 1,82 | −0,37 ± 0,83 | 0,24 |
| T5 | transformer 10 s | 0,38 | 0,42 | 1,34 / 2,02 | −0,51 ± 0,80 | 0,54 |
| T5 | TCN 10 s + abstención (gambler) | 0,38 | 0,43 | 1,33 / 1,82 | −0,22 ± 0,22 | 0,16 |
| T5 | TCN 10 s + tamaño directo | 0,38 | 0,41 | 1,31 / 1,74 | −0,01 ± 0,25 | 0,28 |

(Corrida CPU de la TCN 10 s en T5, regla μ: −0,23 [−0,71; +0,11] pb/ventana, 0,10 op./vent. Oráculos de la regla
base en los mismos pliegues: +8,1 / +1,3 / +11,4; oráculo de estructura temporal: +136 / +257 / +428.)

Conclusión consolidada: con 5 semillas, todos los codificadores de secuencia ordenan igual (ρ a 1 s 0,42 en T3 y
T5) y mejor que el MLP tabular; ninguno, ni con abstención aprendida ni con tamaño directo, produce una PnL OOF
distinguible de 0 (todas las medias en [−0,8; +0,05] pb/ventana con < 0,6 op./ventana y desviaciones entre semillas
del mismo orden que la media). Las diferencias entre arquitecturas están dentro del ruido entre semillas; se mantiene
la elección de §3 (TCN 10 s) por la razón allí indicada (latencia determinista, validación de extremo a extremo) y
no se reabre la selección. Latencia del filtro final por llamada (un hilo, VM3, ventana 20261015T12Z):
T3 p50 0,73 ms / p95 1,01 ms (129 eventos); T4 p50 1,33 / p95 1,43 ms (723); T5 p50 1,26 / p95 1,37 ms (3 000).
Horas de GPU consumidas: 15,0 de 45 (GPU-JOBS.md). Con esto se congela (PREREG.md).
