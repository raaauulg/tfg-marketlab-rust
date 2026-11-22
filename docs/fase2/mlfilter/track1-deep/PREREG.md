# PREREG — track1-deep: filtro profundo de señales T3/T4/T5 (estudio mlfilter)

Estado: **CONGELADO el 16 nov 2026.** El sha256 de este fichero está en `FROZEN`. Después de congelar no se cambia
nada; cualquier desviación se declarará en RESULTS.md §6.

- `official.json`: sha256 **`c37aa6200433efb181f0c76f3e7248f45d38efc3ce7066653aa5072143a0df78`**.
- Documentos de apoyo: LITERATURA.md, DISENO.md (todas las iteraciones, incluidas las fallidas; §3.1 cierra el
  desarrollo), GPU-JOBS.md (15,0 GPU-h consumidas de un tope de 45).

## 0. Datos y disciplina

**Desarrollo.** Solo ventanas de calibración (21 sep–5 oct) y piloto (6–15 oct de 2026) del conjunto común
`common/data/dev/events.parquet` v2 (sha256 `9736a06f2e93deac74cce842263545b018141e05089078c08df5eee6a42b5471`), sus
barras, sus cintas reales y 5 cintas de sombra R3 generadas sobre ventanas de calibración. Las 97 ventanas de
entrenamiento de los artefactos finales están listadas en su `meta.json` (todas ≤ 20261015T18Z).

**Lo que no se ha usado:** ninguna ventana de evaluación (16 oct–7 nov: ni cintas, ni etiquetas, ni resultados por
ventana del estudio 1) y nada sellado (BTCUSDT ≥ 8 nov, ETHUSDT).

**Declaraciones.**

1. El periodo de evaluación ya se usó en el estudio 1 con las señales sin filtrar.
2. Antes de congelar este documento se leyeron los RESULTS.md ya publicados de track0 y track2, que contienen
   resultados agregados del periodo de evaluación para sus filtros y para las bases sin filtrar. Las entradas, los
   parámetros, el código y los artefactos no cambiaron después de esa lectura: `official.json` (sha256 de arriba),
   `filter_deep.py`, `filter_gap.py` y los artefactos son los mismos ficheros escritos el 15 nov a las 22:57 UTC,
   antes de que existieran esos resultados. Las predicciones de la §3 se basan solo en datos de desarrollo (se cita la
   fuente de cada una).

## 1. Pregunta y hechos establecidos antes de congelar

¿Puede un filtro profundo hacer rentables con VIP9 (1,1/2,3 pb) las señales T3/T4/T5 decidiendo si ejecutar, con
qué tamaño, con qué horizonte o salida y con qué ejecución, y se conserva el orden entre R1, R2, R3sh y R3?

Hechos del desarrollo (DISENO.md §2–§3.1):

1. La ventaja bruta media de la regla base es de 0,07–0,49 pb por operación, frente a 4,6 pb de comisión de ida y
   vuelta. El techo con previsión perfecta es de +7,7/+1,8/+10,3 pb por ventana (T3/T4/T5). La ventaja crece con el
   horizonte y se satura en ≈0,9 pb a 30–60 s (T4: 0,55).
2. La entrada pasiva está seleccionada adversamente por construcción (deriva tras el llenado −1,1 a −1,7 pb; neto
   negativo incluso con rebate) y esa selección no es predecible (ρ OOF ≤ 0,1). La salida pasiva ahorra ≈0,25 pb
   por operación.
3. Los codificadores de secuencia ordenan mejor que los modelos tabulares (ρ a 1 s 0,42 frente a 0,36–0,38 del MLP
   en T3 y T5; T4: ρ(μ̂, bruto) 0,50 frente a 0,24–0,31). Pero ninguno de los 7 modelos o pérdidas probados (5
   semillas en T3 y T5; 4 modelos con 1 semilla en T4) da una PnL OOF a VIP9
   distinguible de 0: todas las medias están en [−0,8; +0,05] pb/ventana, con < 0,6 operaciones por ventana.
4. Único bolsillo con ventaja bruta mayor que la comisión: dislocaciones perp→spot grandes en T4 (≈0,7 eventos por
   ventana; deriva ≈ la dislocación, recuperada en 5–10 s). Bajo CV honesta su neto a VIP9 es −1,6 [−4,5; +1,2]
   pb/ventana (parámetros por validación) o +0,1 [−2,9; +4,0] (regla fija a priori).
5. **Mirada única al piloto** (39 ventanas, modelos entrenados solo con calibración):
   - las tres entradas profundas no operaron ni una vez, ni fuera de línea ni en `devreplay` R1/R2. Su máxima
     ventaja predicha fue de −1,3/−2,5/−1,3 pb (T3/T4/T5);
   - la regla de dislocación dio +1,37 [−0,37; +3,43] fuera de línea, +0,99 [−0,54; +2,55] en R1 y
     +0,91 [−0,53; +2,41] en R2 (+3,72 [+1,19; +6,43] a comisión cero).
6. **Sombras R3 de desarrollo** (5 ventanas de calibración): las entradas profundas tampoco operan. La regla de
   dislocación gana +14,1 [+2,1; +26,7] (R3sh1) y +12,1 [+1,0; +25,5] (R3sh2) a VIP9, frente a −1,0/−1,1 en R1/R2
   en las mismas ventanas. Su bruto es ≈40 veces el de la cinta real, porque el spot simulado sigue al perp real con
   retardo. Es un efecto de fidelidad del simulador, no una ventaja del mercado real.

**Expectativa prerregistrada: resultado nulo para el filtro profundo.** Esperamos la abstención casi total de las
tres entradas profundas (PnL ≈ 0 en todos los entornos). Para la ablación mecanicista de T4 esperamos un neto
indistinguible de 0 en la cinta real (R1/R2) y positivo en el mercado simulado (R3sh1, R3sh2, R3).

## 2. Entradas que se evalúan

### 2.1 Entradas profundas `t1_T3`, `t1_T4`, `t1_T5`

**Modelo (uno por base).** TCN causal dilatada (4 bloques, 32 canales, núcleo 3) sobre 100 barras de 100 ms ×
11 canales canónicos, más una rama tabular con los 31 rasgos `FEATURES` (escalado robusto, canonización por lado).

- Cabezas: μ̂ (bruto de la regla base), log σ̂, p̂ y μ̂_h para h ∈ {1, 5, 10, 30, 60} s.
- Pérdida: t de Student (ν = 3) + 0,5·BCE; 33 549 parámetros.
- Entrenamiento: todas las ventanas de desarrollo (calibración + piloto), parada temprana en el 20 % final de días,
  semilla 0, AdamW. Entrenado en GPU (trabajo `t1-finals`, torch 2.9.1+cu126), exportado como TorchScript trazado y
  verificado al cargarlo en CPU en el venv de VM3. Los detalles están en el `meta.json` de cada artefacto.

**Política por evento** (`code/mlf1/filter_deep.py`, clase `DeepFilter`,
`params = {"policy": "ts", "ts_margin": 0.0, "size_max": 1.0}`):

- se calcula `h* = argmax_h (μ̂_h − 4,6)`;
- si `μ̂_{h*} − 4,6 > 0`, se devuelve `Decision(size=1, hold_s=h*, exit="time", entry="market", exit_exec="market")`;
- en otro caso, 0 (abstenerse).

Es la regla de valor esperado con los costes taker de VIP9. El margen m = 0 está fijado a priori (DISENO §3).

**Artefactos** (sha256, fijados también en `official.json`):

| Entrada | `model.pt` | `meta.json` | eventos de entrenamiento / parada temprana | épocas |
|---|---|---|---|---|
| t1_T3 | `artifacts/final/T3/model.pt` `1f760d0c6f28c1530a4bcd76cf408cdb0dab44eb136f39bc7b66f31971c15055` | `beb3c081fbe82cef228680ba0cc5d7629b1ef6dfd712c22e9bf1ee736fb7cbcd` | 27 949 / 7 448 | 11 |
| t1_T4 | `artifacts/final/T4/model.pt` `22bd449303f2e0fe2ceb174b4561755a5af18201de28c68056f9a9293c69613e` | `33567fdc2827fe28945fa167f7ea063c764c187249531c286cc905ba6f6c5c79` | 70 812 / 19 174 | 11 |
| t1_T5 | `artifacts/final/T5/model.pt` `33838846794a61d119594d0ce105043be033efee1f4a7bf3a3b230eeab85a3ad` | `6e5ce7c67f3feccb37f484707ade535dd783d524193c83c973dbb6142532e4ec` | 680 033 / 182 745 | 9 |

El módulo `code/mlf1/filter_deep.py` tiene sha256 `0e257e80b2f940e036890f927c893d48f6a39652022178c47d49f57ea6af3234`.

**Latencia medida por llamada a `decide()`** con el artefacto final, en un hilo de la CPU de VM3, sobre eventos
reales de la ventana de desarrollo `20261015T12Z` y con la construcción del contexto incluida:

| Base | eventos | p50 | p95 | p99 |
|---|---|---|---|---|
| T3 | 129 | 0,73 ms | 1,01 ms | 6,5 ms |
| T4 | 723 | 1,33 ms | 1,43 ms | 1,46 ms |
| T5 | 3 000 | 1,26 ms | 1,37 ms | 1,41 ms |

La pasada del modelo sola cuesta ≈0,5–0,8 ms (p50). La latencia supera ligeramente el presupuesto orientativo de
1 ms. Con ≈9 000 eventos de T5 por ventana añade ≈12 s de cómputo por ventana; no afecta a los llenados porque todos
los entornos avanzan en lock-step (el tiempo de cómputo de la estrategia no avanza su reloj). No se usa `on_position`.

### 2.2 Ablación mecanicista `t1_T4_gap` (sin aprendizaje)

`code/mlf1/filter_gap.py` (sha256 `97afe293db8b7d6e218d02354fc131e78663ed26d7123cc960214791396ba08b`), clase
`GapFilter`, `params = {"thr_bp": 5.0, "hold_s": 10.0}`.

- Acepta si `side · gap1 > 5 pb`, donde gap1 es el rendimiento del perp menos el del spot a 1 s (rasgo `gap1`).
- Mantiene 10 s con salida temporal a mercado.
- Los parámetros se fijaron a priori por la física del efecto (el spot recupera la dislocación en 5–10 s) y no se
  optimizaron.
- Desarrollo: CV en calibración +0,13 [−2,93; +3,99] pb/ventana a VIP9; piloto +1,37 [−0,37; +3,43]; sombras véase
  §1.6.
- Es determinista y no tiene artefactos. Su función es contrastar una predicción sobre la fidelidad del simulador
  (H4b). No es un filtro de IA y no cuenta para el criterio de éxito de la pista.

### 2.3 Atajo «nunca opera»: no se aplica

El atajo de HARNESS.md §6 (R3 solo en 5 ventanas de verificación) se aplica solo a entradas cuyo filtro sea
literalmente `{"builtin": "reject_all"}`. **Ninguna entrada de esta pista lo es.** Las tres entradas profundas son
modelos que pueden operar si predicen una ventaja mayor que la comisión en eventos no vistos, y precisamente eso es lo
que se contrasta. Por tanto, las cuatro entradas corren completas: R1, R2, R3sh1, R3sh2 y R3 en las 83 ventanas.
Aunque una entrada profunda no opere en ninguna ventana, sus 83 sesiones R3 se ejecutan y se informan como medidas.

### 2.4 Coste previsto de la evaluación oficial

- **R3:** 4 entradas × 83 ventanas = **332 sesiones R3** (≈11 min cada una, ≈61 h de ranura, ≈7,6 h con 8 ranuras).
- **Resto:** reproducciones R1/R2/R3sh1/R3sh2 de las 83 ventanas (≈25–40 s por ventana y entorno). Las sombras son
  comunes a todas las pistas.
- **Si la coordinación necesita recortar,** se quitan entradas completas, nunca ventanas, en este orden: t1_T3,
  t1_T5 y t1_T4. `t1_T4_gap` es la última en caer porque es la única que se espera que opere y contiene H4b. Una
  entrada quitada se declara «no evaluada» en RESULTS.md con sus hipótesis.

## 3. Hipótesis

**Configuración común:**

- Comisión primaria: VIP9. Entorno primario: R3.
- Se informan todos los entornos y las 4 tablas de comisión.
- Unidad: PnL neta media por ventana en pb del nocional del clip base, sobre las 83 ventanas de evaluación.
- IC 95 %: bootstrap de bloques de días del evaluador común (`mlfcommon.official report`, B = 10 000, semilla
  20261111). p = P_bootstrap(diferencia ≤ 0).
- Holm sobre las 4 entradas dentro de cada hipótesis, α = 0,05, unilateral en el sentido indicado.

**Hipótesis:**

- **H1 (≡ H-a de track0: filtrar mejora a la señal sin filtrar).** Para cada entrada e con base b:
  media(e − b sin filtrar) > 0 a VIP9 en R3, con IC por encima de 0 tras Holm (`tab_delta.csv`, `vs unfiltered`).
  Se informa igual en R1, R2, R3sh1 y R3sh2.
  - *Predicción:* se confirma en las 4 entradas, de forma trivial, porque la base pierde miles de pb por ventana.
- **H2 (frente a la línea base track0, misma base).** Como track0 nunca opera, su PnL es 0 en todos los entornos.
  - **H2a (no inferioridad):** el límite inferior del IC de media(e − t0_b) a VIP9 en R3 es > −10 pb/ventana, el
    mismo margen que track2. *Predicción:* se cumple en las 4.
  - **H2b (superioridad):** media(e − t0_b) > 0 con IC por encima de 0 tras Holm. *Predicción:* no se confirma
    para t1_T3, t1_T4 ni t1_T5 (diferencia ≈ 0, exactamente 0 si no operan). Para t1_T4_gap sí se confirma en R3
    (por H4b, no por una ventaja real).
- **H3 (≡ H-b de track0: el filtro vuelve la señal rentable).** media(e) > 0 a VIP9 en R3 con IC por encima de 0
  tras Holm.
  - *Predicción para t1_T3, t1_T4 y t1_T5:* **no se confirma**.
  - *Predicción para t1_T4_gap:* se confirma en R3, R3sh1 y R3sh2 (sombras de desarrollo, §1.6) y **no** se
    confirma en R1 ni R2 (piloto: IC que incluye 0).
  - Lectura fijada de antemano: un R3 positivo de t1_T4_gap sin R1/R2 positivos se interpreta como artefacto de
    fidelidad del simulador, no como rentabilidad.
- **H4 (concordancia entre entornos).**
  - **H4a (descriptiva):** ρ de Spearman(R2, R3) ≥ 0,8 y ρ(R3sh2, R3) ≥ 0,9 sobre el conjunto de entradas del
    informe (`tab_rho.csv`). Se informa sin prueba: el orden lo dominan las bases sin filtrar y hay empates a 0
    (entradas que no operan).
  - **H4b (predicción falsable sobre t1_T4_gap):** su PnL a comisión cero es mayor en R3 que en R2. Diferencia
    emparejada R3 − R2 de `tab_envdiff.csv` (fee `zero`) > 0 con IC por encima de 0. Secundario, con el mismo
    bootstrap sobre las PnL por ventana: R3sh2 − R2 > 0. *Predicción:* se confirma. En desarrollo, en 5 ventanas de
    sombra, el bruto fue de +70,7 pb/ventana en R3sh2 frente a +1,7 en R2. Si R3 − R2 ≤ 0, la predicción queda
    refutada.
- **H5 (ventaja bruta conservada).** A comisión cero, la PnL bruta por operación aceptada de cada entrada es mayor
  que la PnL bruta por operación de su base sin filtrar en el mismo entorno. Se calcula a partir de `tab_pnl`
  (fee `zero`) y del número de operaciones del resumen del filtro.
  - *Predicción:* se cumple para t1_T4_gap en todos los entornos.
  - Para una entrada profunda que no opere en ninguna ventana de un entorno, H5 no es evaluable en ese entorno y se
    declara así.
- **H6 (abstención de las entradas profundas, descriptiva).** t1_T3, t1_T4 y t1_T5 hacen < 0,1 operaciones por
  ventana en cada entorno (`tab_accept.csv`).
  - *Predicción:* se cumple (0 operaciones en las 39 ventanas del piloto y en las 5 sombras).

## 4. Criterio de éxito de la pista

- **Mínimo (esperado):**
  - H1 confirmada en las 4 entradas;
  - H2a cumplida en las 4;
  - el nulo de H3 para las entradas profundas documentado con su IC;
  - H4b evaluada (confirmada o refutada).
- **Pleno (respuesta afirmativa a la pregunta del estudio):** H3 confirmada en R3 para alguna entrada profunda
  (t1_T3, t1_T4 o t1_T5) y, además, media > 0 en R1 y R2 para esa misma entrada.
  - t1_T4_gap no cuenta para este criterio.
  - *Predicción:* no se alcanza.

## 5. Después de congelar

No se cambia ningún modelo, política, parámetro, artefacto ni el código de los filtros. Todo lo que se haga
después (RESULTS.md) es análisis de las tablas oficiales. Las desviaciones operativas, si las hay, se declararán en
RESULTS.md §6.
