# Protocolo: fiabilidad, concordancia dentro de familia e intervalos por estrategias (estudio 1)

Fecha de redacción: 2026-12-03 (UTC). Se congela con su sha256 en `CONGELADO.txt` **antes** de calcular ningún
estadístico nuevo. Cualquier cambio posterior se anota en la sección «Desviaciones» del informe
(`revision/v3/M3-e1-fiabilidad.md`), no aquí.

## 0. Naturaleza y alcance

- Análisis **exploratorio posterior al prerregistro** del estudio 1 (PREREG sha256 `2d176c95…`). No cambia ningún
  veredicto de H1–H4 ni ninguna cifra publicada. Ninguna simulación nueva: solo se reanalizan los resultados por
  ventana ya existentes.
- Datos: `xover/runs/eval/{real,shadow}/*.jsonl` y `xover/runs/eval/r3/*/<entrada>.json` (campo `metrics`), 83
  ventanas de evaluación del 16 oct al 7 nov de 2026 (BTCUSDT), en solo lectura. No se lee nada sellado (BTC ≥ 8 nov,
  ETH, capturador, holdout). Se extrae una tabla compacta `datos/por_ventana.csv` (entorno × entrada × ventana ×
  métricas) y todo lo demás se calcula sobre ella.
- Métrica: ganancia neta por ventana en pb del nocional del clip (`net_bp[<tabla>]`), tabla principal VIP 9 salvo
  indicación; la tabla sin comisión (`zero`) como extra (e).
- Conjunto: las 17 titulares del PREREG (M1, M2, M3a, M3b, M4, M5, T1a, T1b, T2, T3, T4, T5, T6, T7, P1a, P1b, P2).
  Entornos: R1, R2, R3sh2 (sombra con reglas de R2, «R3s») y R3.
- Definiciones replicadas exactamente del código congelado (`xover/analysis/ranking.py`): ranking = orden de la
  media por estrategia sobre las ventanas incluidas; ρ = Pearson de los rangos medios (`rankdata(method="average")`,
  empates a rango medio); τ = τ_b de Kendall; bloques = día natural (`token[:8]`), 22 días; bootstrap por días
  emparejado con `rng = default_rng(seed)`, `rng.integers(0, 22, 22)` por réplica, B = 10 000, semilla 20261111.

## 1. Control (antes de cualquier análisis nuevo)

Reproducir al tercer decimal: ρ(R2,R3) = 0,941; ρ(R1,R3) = 0,838; ρ(R3s,R3) = 0,971; IC de H1 [0,931; 0,963];
IC de H2 [0,078; 0,103]; además la fiabilidad par/impar publicada (Spearman–Brown, VIP 9: R1 0,995, R2 0,996,
R3sh2 1,000, R3 0,999) y el IC de Fisher de H1 [0,836; 0,980]. Dos caminos: (i) implementación propia;
(ii) el módulo publicado `ranking.py` cargado por ruta, y `scipy.stats.spearmanr`. Si algo no cuadra al tercer
decimal, se documenta y se investiga la causa; no se corrige nada publicado.

## 2. Pregunta 1: techo de fiabilidad (test–retest entre mitades de días)

- Unidad de partición: el **día** (las ventanas de un día van siempre juntas).
- Particiones: (a) **todas** las particiones de los 22 días en dos mitades de 11 (C(22,11)/2 = 352 716; si el cálculo
  es inviable se usan 20 000 al azar); (b) como comprobación de Monte Carlo, 5 000 particiones al azar con semilla
  20261203; (c) par/impar (la publicada); (d) primeros 11 días frente a últimos 11 (deriva temporal).
- Para cada partición y entorno E: medias por estrategia en cada mitad (media sobre las ventanas de esos días),
  r_E = ρ(E_A, E_B). Se informa la distribución (media, mediana, percentiles 2,5/5/50/95/97,5, mínimo).
- Spearman–Brown: r_SB = 2r/(1+r). Estima la correlación esperada entre los rankings de dos réplicas independientes
  del estudio completo (22 días), suponiendo mitades paralelas. Se aplica a la media de r sobre particiones (y se da
  también la media de r_SB por partición). Se declara que es una aproximación (fórmula pensada para correlaciones de
  Pearson de puntuaciones compuestas; aquí se aplica a ρ de rangos de medias).
- Cruzadas entre mitades distintas, mismo reparto: c_EF = ½[ρ(E_A,F_B) + ρ(E_B,F_A)] para (R1,R3), (R2,R3),
  (R3s,R3) y también ρ(E_A,F_A) (misma mitad). Comparación con el techo de la misma partición
  t_EF = √(r_E·r_F) (atenuación) y con r_F (= cuánto concuerda R3 consigo mismo). Estadísticos por partición:
  d_EF = c_EF − t_EF y ρ desatenuado c_EF/t_EF; se informa la fracción de particiones con d_EF ≥ 0.
- Lectura declarada: si el ρ observado entre entornos (0,838; 0,941; 0,971) queda dentro de la distribución de r_SB
  (o c_EF dentro de la de r_F), la discrepancia es compatible con ruido de muestreo de días; si queda claramente por
  debajo (p. ej. por debajo del percentil 2,5 de la distribución de r_SB de ambos entornos), es una discrepancia
  sistemática entre entornos **para estas 17 estrategias**. Esta prueba solo cubre el muestreo de días, no el de
  estrategias.
- Para VIP 9 (principal) y `zero` (extra e).

## 3. Pregunta 2: concordancia dentro de familia

- Familias (tabla de estrategias de la memoria): creadoras M1–M5 (n = 6), tomadoras T1a–T7 (n = 8), dos patas
  P1a, P1b, P2 (n = 3). Anclas A0, A1, A2 (n = 3; fuera del conjunto titular): solo descriptivo.
- Pares: (R1,R3), (R2,R3), (R3s,R3), y (R1,R2) como referencia.
- Por familia: ρ y τ_b sobre las medias de las 83 ventanas; p de permutación **exacto** unilateral (concordancia > 0)
  por enumeración de las n! permutaciones; valor crítico exacto al 5 % y p mínimo alcanzable (n = 3: 1/6, no puede
  concluir nunca). IC: (i) bootstrap por días (mismas 10 000 réplicas publicadas; condicionado a las estrategias);
  (ii) IC poblacional de Fisher–Fieller (Var z = 1,06/(n−3)) solo para n ≥ 5, marcado como aproximado; con n ≤ 4 no
  se da IC poblacional.
- Concordancia global centrada por familia: (a) descomposición de los 136 pares de τ en pares dentro de familia
  (15 + 28 + 3 = 46) y entre familias (90): fracción de pares concordantes y τ restringido a cada grupo; (b) ρ
  combinado dentro de familia = Pearson de los rangos dentro de familia centrados por familia (equivale a promediar
  los ρ de familia ponderados por n(n²−1)); (c) ρ global de los rangos globales centrados por su media de familia.
  Inferencia para (a)-dentro y (b): permutación estratificada (permutar dentro de cada familia, 100 000
  permutaciones, semilla 20261203) y bootstrap por días.
- T2: no opera en R3 ni en la sombra (0 pb exactos en todas las ventanas), queda 1.ª en R3 por inactividad.
  Se repite todo (i) con T2, (ii) sin T2 y (iii) sin T2 ni T6 (sensibilidad declarada en el PREREG §9).
- Lectura: con n = 3 no se concluye; con n = 6–8 solo se concluye si el p exacto < 0,05; el contraste entre
  τ dentro y τ entre familias indica si el ρ global se apoya en la separación entre familias.

## 4. Pregunta 3: intervalos remuestreando estrategias (H1, H2, H3)

Estadísticos: θ1 = ρ(R2,R3); θ2 = ρ(R2,R3) − ρ(R1,R3); θ3 = ρ(R3s,R3) (la parte de ρ de H3).

- (a) Bootstrap de estrategias: remuestrear las 17 estrategias con reposición (la misma selección para los cuatro
  entornos), B = 20 000, semilla 20261203. Empates por duplicados: una estrategia repetida k veces forma un empate
  exacto en los dos rankings y recibe rango medio (como `rankdata(average)`); las réplicas con un ranking constante
  (ρ indefinido) se descartan y se cuentan. Sensibilidad: estadístico calculado solo sobre las estrategias distintas
  de la réplica (sin duplicados). IC percentil y BCa (sesgo z0 con la convención de punto medio para los valores
  iguales a la estimación, aceleración por jackknife de una estrategia); verificación con
  `scipy.stats.bootstrap(method="BCa", paired)`.
- (b) Bootstrap doble: en cada réplica se remuestrean a la vez los 22 días (por bloques) y las 17 estrategias;
  B = 10 000, semilla 20261204. Percentil. Se advierte que el bootstrap doble suele ser conservador.
- (c) Jackknife dejando una estrategia fuera: θ_(−i), influencia θ_(−i) − θ̂, error típico jackknife; qué estrategia
  mueve más cada estadístico.
- (d) Contraste para H2 (correlaciones dependientes con una variable común, R3): t de Williams (Steiger 1980, ec. 7),
  Z de Steiger (1980, ec. 14) e IC de Zou (2007), aplicados a los ρ de Spearman con n = 17 (aproximación declarada); y
  versión por permutación **exacta**: bajo H0 R1 y R2 son intercambiables dentro de cada estrategia; se enumeran las
  2^17 = 131 072 asignaciones de intercambio (re-rankeando ambos vectores) y p = P(θ2* ≥ θ̂2) unilateral.
- Explicación del extremo superior del IC por días de H2: con las mismas 10 000 réplicas publicadas se cuentan las
  réplicas con θ2* > θ̂2, = θ̂2 y < θ̂2, la discreción de ρ con n = 17 (paso 6·2/(n(n²−1)) en Σd²) y qué pares de
  estrategias cambian de orden en R1 frente a R3 en las réplicas.
- Para VIP 9 y, como extra (e), para `zero`.

## 5. Extra (f): concordancia sensible a la magnitud

Para (R1,R3), (R2,R3), (R3s,R3), VIP 9 y `zero`: Pearson sobre pb; Pearson sobre el logaritmo con signo
slog(x) = sign(x)·log10(1+|x|); τ ponderado por separación (cada par pesa |Δ en R3| en pb, y alternativamente
|Δ slog en R3|); τ ponderado de Vigna (`scipy.stats.weightedtau`, peso hiperbólico en los primeros puestos);
solape top-k (k = 3, 5) y RBO (p = 0,8, como el publicado). Concordancia por estratos de separación en R3 de los
136 pares (< 10, 10–100, 100–1 000, > 1 000 pb) y fracción de pares cuyo orden en R3 es estable entre días (IC 95 %
por días de la diferencia excluye 0). Solo descriptivo.

## 6. Cómo se leerán los resultados

- Nada de esto es confirmatorio; los veredictos de H1–H4 quedan como están.
- «Sobrevive al remuestreo de estrategias» = el IC 95 % (percentil y BCa) de θ2 excluye 0 y el p de permutación
  exacto < 0,05. Si solo uno de ellos lo cumple, se informa como «no concluyente».
- Se informa siempre n, y con n pequeño se dice explícitamente que no permite concluir.

## 7. Reproducibilidad

Python con `uv run --with numpy --with pandas --with scipy --with matplotlib`. Semillas: 20261111 (réplicas
publicadas), 20261203 (nuevas), 20261204 (bootstrap doble). Scripts y comando exacto en `README.md`.
