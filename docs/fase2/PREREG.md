# Preregistro: cruce de rankings R1 / R2 / R3 con estrategias de alta frecuencia

Estado: **BORRADOR**. Se congela con sha256 tras la revisión escéptica (§11). Desde la congelación no se cambia
ninguna estrategia, parámetro, métrica, ventana, semilla ni prueba. Lo que no esté aquí se etiqueta como
**exploratorio** en la memoria.

Fuentes de diseño: hft-research/PROPUESTA.md, 01–04, las correcciones de 05-verificacion.md y la parte A de
06-dos-patas-y-bitstamp.md. Valores calibrados: `docs/prereg/FROZEN.md`, generado por `tools/freeze.py` a partir
de `runs/calib/frozen.json`; su sha256 figura en §11. Configuración declarativa: `configs/study.yaml` y
`configs/windows.json`.

## 1. Pregunta

¿Ordena un backtest ingenuo (R1) o uno con costes modelados (R2) las estrategias de alta frecuencia como las ordena
una simulación de agentes con impacto endógeno (R3, MarketLab v1.0)? ¿Qué parte de la diferencia se debe a los
costes modelados, cuál a la fidelidad del mercado simulado y cuál a la respuesta endógena del mercado a las órdenes
de la estrategia?

## 2. Entornos

Todos los entornos comparten el mismo SDK de estrategias (lock-step), el mismo protocolo de observación y acciones
(`docs/PROTOCOL.md`), el mismo `FeaturePipeline`, la misma regla de liquidación y el mismo emulador de la pata perp.
Solo cambian las piezas declaradas abajo.

### 2.1 Comunes

- **Reloj de decisión:** 100 ms. La estrategia observa desde t = 0 y sus acciones se aceptan desde t = 600 s, que es
  el calentamiento de la sim; se usa el mismo valor en todos los entornos.
- **Libro observado:** 20 niveles por lado, **sin las órdenes propias**.
- **Trades públicos:**
  - Se ven en t ≥ sello + 10 ms. El sello es en ms en real y en ns en la sim.
  - Los trades propios se excluyen.
- **Perp:** cada print se ve en t ≥ sello + 100 ms, con la misma cinta (aggTrades reales de la ventana) en todos los
  entornos (§2.6).
- **Órdenes límite:** siempre *post-only*. Se rechazan si cruzarían al llegar.
- **Liquidación:** 5 s antes del fin de la ventana, el host cancela todo y aplana con órdenes de mercado, tanto en el
  spot como en el perp. Es igual en todos los entornos. Las corridas de ejecución (§3.4) no liquidan.
- **Comisiones:** solo en contabilidad. Las estrategias del ranking son **ciegas a la comisión** (05 §0.2, opción a).
  Se usan cuatro tablas asimétricas, en bp por lado:

  | Tabla | Spot maker/taker | Perp maker/taker |
  |---|---|---|
  | retail | 10 / 10 | 2 / 5 |
  | **vip9 (principal)** | **1,1 / 2,3** | **0 / 1,7** |
  | lp_rebate | −0,8 / 2,3 | −0,5 / 1,7 |
  | zero | 0 / 0 | 0 / 0 |

  - **Comisión principal: VIP9.** Motivo: es un nivel real de un participante HFT, y con 10/10 todo pierde y el
    ranking mide sobre todo la rotación (PROPUESTA §7). El resto de tablas son sensibilidad.
  - El valor simétrico de 2 bp se elimina (05 §0.1).
- **Tick:**
  - 0,01 USDT, unos 0,0014 bp a ~73 600 USDT (05 §0.6).
  - Proporción medida en datos propios de pasos con spread de 1 tick: 99,89 % en 20260922T12Z, sobre 216 000 pasos y
    con 0 pasos cruzados. El valor para las 58 ventanas de calibración está en FROZEN.md.

### 2.2 R1: ingenuo (spec §1.3)

- Libro real reconstruido a 100 ms. Las reconstrucciones inválidas se marcan con `valid = 0` y en esos tramos no se
  aceptan acciones.
- **Mercado:** todo al mejor precio visible, en cantidad ilimitada, sin latencia.
- **Pasivas:** se llenan enteras cuando un trade público grabado toca su precio, o cuando el libro pasa a través de
  ese precio.
- Sin impacto, sin agotamiento y sin latencia.

### 2.3 R2: con costes modelados

- **Mercado:**
  - Recorre los niveles del libro real.
  - Lo consumido queda agotado hasta la siguiente actualización del nivel, o durante τ_r = 1 s.
  - Se añade el desplazamiento por impacto propio D(t).
- **Pasivas:** modelo de cola probabilístico (estilo hftbacktest).
  - Posición inicial: al final de la cola visible.
  - Los trades del nivel consumen primero lo que está delante.
  - Las disminuciones de cantidad no explicadas por trades se reparten entre delante y detrás con f(x) = xⁿ, n = 2.
    Llamarlo «conservador/moderado» para n = 2/3 es una interpretación nuestra, no de hftbacktest (05 §1).
  - Además se llena cuando el libro pasa a través del precio.
- **Latencia:** fija de 2 ms en cada sentido. Coincide con la mediana del perfil «default» de la v1.0 y con el perfil
  constante del puente en R3 (§2.4).
- **Impacto propio:**
  - Propagador transitorio D(t) = Σ_s G(t − s)·ε_s·Y·σ·(q_s/V)^0,5.
  - Núcleo G(l) = w·e^{−l/τ₁} + (1 − w)·e^{−l/τ₂}, con φ = 0 (sin parte permanente).
  - σ y V se calculan online sobre el mercado reproducido: EWMA con semivida de 30 min, igual que en la calibración.
  - q/V se trunca al rango calibrado.
  - Precio de una orden de mercado: precio del recorrido × (1 + (D(t⁻) + ε·I_propio/2)/10⁴). La orden paga la mitad de su propio impulso (trayectoria lineal durante su ejecución), por convención de no arbitraje (Gatheral 2010). Sin esto, una ida y vuelta ganaría su propio impacto. Hay un test de regresión. Las pasivas no generan impulso; se declara (2610.38442: el impacto pasivo es 22× menor).
  - Exponente 0,5: ley de la raíz cuadrada (Almgren–Chriss **2001**; Tóth et al. 2011). Said no da un rango para Y.
  - Restricción de no arbitraje de Gatheral: **γ + δ ≥ 1**. Para un núcleo exponencial no aplica literalmente; se
    declara.
  - El procedimiento de calibración está en §4.3.
- **Robustez:** R2lo y R2hi con Y × 0,7 y Y × 1,3 (PROPUESTA §1).

### 2.4 R3: simulación de agentes

- Binario `xover-r3`, que es el binario v1.1 con el crate nuevo `xover-bridge`, sobre los crates v1.0/v1.1 del tag
  v1.1 (e39f2fbd) **sin modificar**. Se usa con la configuración v1.0 de la ventana (`val-v1-full/cfg`) y su semilla
  (7500 + i).
- La estrategia es un grupo `XoverBridge` más. Su perfil de latencia es **constante, 2 ms** en cada sentido, sacado
  de los flujos RNG propios del grupo, de modo que ningún otro agente cambia de trayectoria (ADR-0009). Con esto:
  - la latencia de órdenes es la misma que en R2;
  - la entrega del perp tiene un retraso determinista de 2 ms, menor que los 100 ms de la regla de visibilidad, y el
    contador `perp_late` lo verifica.
- **Regresión de la v1.0 con el binario nuevo:** 26T00Z s101 10 min → log_hash 083b9541d0be8007…, economic_hash
  d3204e8b6f2f6dbb…, 26 289 402 eventos. **Superada.**

### 2.5 R3-sombra

- Corrida de la misma ventana y semilla con el puente en modo `observe`: los mismos temporizadores y suscripciones,
  ninguna orden, y la cinta completa grabada.
- Comprobado: una corrida relay con A0 da el mismo log_hash que la sombra (e1db695f… en 20261006T00Z s7560, 900 s).
- Sobre esa cinta simulada se reproducen las reglas de R1 (**R3sh1**) y de R2 (**R3sh2**), con el impacto calibrado
  en real, aplicado tal cual.

### 2.6 Pata perp: emulador común (06 §A.1)

- **Un único** `PerpVenue` (`xover/env/perp.py`) vive en el host, no en el entorno. Se alimenta solo de los prints
  perp que recibe el host, que son la misma cinta con la misma regla de visibilidad en todos los entornos.
- **Cinta perp:**
  - Es la de la sim, la serie que lee la v1.0 (`marketlab-cli/src/aggtrades.rs`).
  - Los aggTrades se ordenan por (transact_time, agg_trade_id), y se emite **un print por ms**, con el precio y el lado
    de la última fila.
  - `xover/tape/real.py::collapse_perp` aplica la misma regla a las cintas reales (revisión C1).
- Las órdenes perp dependen solo de `can_trade` y nunca del indicador `valid` del libro spot, que solo existe en real
  (revisión M2).
- **Reglas:**
  - Solo órdenes de mercado. Latencia de orden fija de 10 ms.
  - Llenado completo al precio del primer print agresor **del mismo lado** con sello ≥ llegada.
  - Sin impacto, sin cola y sin parciales. Se notifica cuando ese print se hace visible.
  - Comisión perp taker de la tabla.
  - Funding ignorado: el archivo no lo incluye, y la omisión es igual en todos los entornos.
- **Comprobaciones:**
  - La serie perp que entrega R3 es idéntica a la de la cinta real de la ventana: mismos sellos, precios y lados. Se
    comprueba en la prueba en seco (§9), tras el colapso por ms.
  - **Control P0:** su PnL debe ser idéntico, bit a bit, en R1, R2, R3, R3sh1 y R3sh2. Si no lo es, hay una fuga de
    entorno en la pata perp y la campaña se detiene.

## 3. Estrategias

Reglas exactas en el código (`xover/strategies/*.py`, docstring de cada clase). Los valores concretos están en
FROZEN.md. Tamaño de cotización o entrada: 0,1 BTC = 10 000 lotes, salvo en las réplicas. Todas son deterministas
dada (semilla, especificación).

### 3.1 Creadores de mercado (spot)

- **M1 – toque simétrico:** un clip en el mejor bid y otro en el mejor ask; tope de inventario de Q clips.
  - Parrilla: Q ∈ {1, 3, 10}.
- **M2 – GLFT solo inventario:**
  - Fórmula cerrada de Guéant (2017), con A y κ ajustados cada 60 s sobre 30 min de prints, y σ del pipeline.
  - Parrilla: γ ∈ {0,01; 0,1; 1}.
- **M3a / M3b – GLFT con sesgo por desequilibrio L1:**
  - Centro r = mid·(1 + β·kI·imb1/10⁴), con kI calibrado.
  - Retirada del lado que el desequilibrio va a consumir.
  - β = 1 en M3a y β = 2 en M3b.
  - Parrilla de M3a: θ ∈ {0,75; 0,85; 0,95}. M3b hereda θ.
- **M4 – GLFT con sesgo por lead-lag del perp:**
  - Brecha = r_perp(0,5 s) − r_spot(0,5 s); retirada con |brecha| > 2 bp.
  - Parrilla: β_p ∈ {0,25; 0,5; 1}.
  - Sesgada por la v1.0: leer siempre junto a R3-sombra.
- **M5 – escalera GLFT con N = 3 niveles:**
  - Parrilla: separación ∈ {0,5; 1; 2} bp.

### 3.2 Tomadoras (spot, órdenes de mercado, una posición)

- **T1a / T1b – reversión sin flujo:**
  - Horizontes L = 300 / 900 s.
  - Entra si |r_L| > m·σ·√L y |TI_L| < 0,3; mantiene H = L.
  - Parrilla: m ∈ {1,5; 2; 3}.
- **T2 – momentum de flujo filtrado por VPIN:**
  - D = 5 s; VPIN > p80 de calibración; H = 30 s.
  - Parrilla: umbral de TI ∈ {0,3; 0,5; 0,7}.
- **T3 – OFI L1 (Cont–Kukanov–Stoikov):**
  - D = 1 s, H = 5 s.
  - Parrilla: z ∈ {2; 3; 4}.
- **T4 – catch-up perp → spot:**
  - g = r_perp(0,3 s) − β_HY·r_spot(0,3 s), con β_HY calibrado; H = 1 s.
  - Parrilla: k ∈ {2; 3; 5}.
  - Sesgada por la v1.0.
- **T5 – desequilibrio L1 con spread de 1 tick:**
  - H = 1 s.
  - Parrilla: θ ∈ {0,6; 0,7; 0,8}.
- **T6 – GBDT:**
  - HistGradientBoostingRegressor sobre el vector común de 16 rasgos.
  - Objetivo: retorno del mid a 10 s. Entrenado **solo en calibración**, en las 58 ventanas, con muestras cada 1 s.
  - Predice con un reloj de 1 s.
  - Artefacto fijado por sha256.
  - Parrilla: umbral ∈ {q99, q999} de |ŷ| en entrenamiento.
- **T7 – agotamiento de cola:**
  - Control negativo; H = 0,5 s.
  - Parrilla: q* ∈ {0,05; 0,1; 0,2}.

### 3.3 Dos patas spot/perp (06 §A.4)

Cada una entra con **una** configuración declarada, sin selección en calibración. Los demás puntos de la parrilla de
06 se corren solo en R1/R2, como sensibilidad exploratoria.

- **P1a – M2 cubierto con perp por bandas:**
  - Cotiza el spot exactamente como M2 (mismos γ, clip, A y κ).
  - Con q_net = spot + perp + perp en vuelo: si |q_net| > b, envía al perp una orden taker de −h·q_net.
  - Entra con b = 0,1 BTC, h = 1.
  - Sensibilidad: b ∈ {0,1; 0,3} BTC × h ∈ {0,5; 1}.
- **P1b – P1a más sesgo de cotización por el perp:**
  - Sesgo de intensidad × (r_perp(Δ) − β_HY·r_spot(Δ)).
  - Entra con Δ = 0,3 s e intensidad 1.
  - Sensibilidad: Δ ∈ {0,3; 1} × {0,5; 1}.
- **P2 – reversión de la base:**
  - d = b − EMA_τ(b), con b = log(P_perp/mid) en bp.
  - Si |d| > c, cotiza pasivo en el toque del spot. Cada fill spot se cubre en el perp (taker).
  - Sale con |d| < c/2 o pasado T_max: spot pasivo, con caída a mercado a los 5 s; perp taker.
  - Entra con τ = 300 s, c = 1 bp, T_max = 30 s.
  - Sensibilidad: τ ∈ {60; 300} × c ∈ {1; 2} × T_max ∈ {30; 120}.
- **P0 – solo perp (control, fuera del ranking):**
  - Compra 0,1 BTC en el minuto 10 de cada hora de ventana y vende en el 20.

### 3.4 Réplicas, anclas, ejecución y exploratorias

- **Réplicas de tamaño:** M3a_1btc y T4_1btc, a 1 BTC. Están en el ranking completo, **no en el titular**.
- **Anclas:**
  - A0: no operar.
  - A1: tomadora aleatoria, con p_entry ajustado en calibración a la rotación mediana de las tomadoras (T1a–T7).
  - A2: compra y mantiene.
  - En el ranking completo, no en el titular.
- **Ranking de ejecución (aparte):**
  - Algoritmos: E1 TWAP, E2 POV 10 %, E3 Almgren–Chriss (κT = 2), E4 TWAP ajustado por desequilibrio, E5 de golpe.
  - Órdenes de 10 y 50 BTC en 30 min.
  - Lado alternado: compra en las ventanas de índice par y venta en las impares.
  - Métrica: implementation shortfall frente al mid de llegada.
- **Exploratorias:**
  - M2fa, GLFT con la comisión maker sumada a δ: una corrida R3 por nivel de comisión, fuera del ranking (05 §0.2).
  - PING: sonda de divergencia.
  - Anexo HFT inferior a 100 ms (§10).

## 4. Periodos, ventanas y calibración

### 4.1 Periodos (aprobados; sin cambios)

| Periodo | Fechas | Ventanas de 6 h | Días | Uso |
|---|---|---|---|---|
| Calibración | 21 sep – 5 oct | 58 | 15 | impacto de R2, kI, β_HY, VPIN, T6, selección de parámetros, A1 |
| Piloto | 6 – 15 oct | 39 | 10 | prueba en seco, fiabilidad en R2, comprobación fuera de muestra del impacto |
| Evaluación | 16 oct – 7 nov | **83** | 22 | todas las pruebas confirmatorias |

**Por qué 83 y no 92.** Del 16 oct al 7 nov hay 23 días × 4 = 92 ventanas. Se excluyen 9 por las reglas E1–E6,
preregistradas en `val-v1-full/data/windows.json`:

- **E3** (más de 300 s de rupturas del spot en [inicio − 1 h, fin)): 19T18Z, 20T00Z y 20T06Z.
- **E4** (hueco del perp de más de 30 s): 27T00Z.
- **E2** (falta el aggTrades del perp del 28 oct): 28T00Z, 28T06Z, 28T12Z, 28T18Z y 29T00Z.

En calibración se excluyen 21T00Z, 21T06Z (E1/E2) y 09T18Z (E3, que cae en el piloto). Las semillas son las de la v1.0
(7500 + índice).

**Sellado:** nada de BTC con fecha ≥ 8 nov ni de ETH. `xover/tape/real.py` lo comprueba.

### 4.2 Cintas reales

- **Libro:** se reconstruye desde la última foto ≤ inicio si tiene menos de 26 h; si no, en frío desde 2 h antes.
- **Huecos de id:** se resincroniza con foto, o se reinicia en frío marcando el libro inválido durante 600 s.
- **Datos:** trades con aggressor; perp con los aggTrades del archivo (mismos zips que lee la v1.0).
- **Calibración + piloto:** 97 cintas. La validez es ≥ 0,95 en todas salvo 20261009T00Z (0,947).

### 4.3 Impacto de R2 (solo calibración; ya ejecutado; versión 2 tras la revisión)

El impacto de R2 se declara como un **prior de diseño anclado en datos**, no como una cantidad bien identificada.

- **Forma (impuesta por diseño):** raíz cuadrada, δ = 0,5, con núcleo de dos exponenciales y φ = 0.
- **Nivel (Y) y escalas temporales:** calibrados así.

1. **Eventos:**
   - Una **agresión** es el conjunto de prints públicos consecutivos con el mismo sello en ms y el mismo lado, es decir,
     una orden taker. Es el objeto equivalente a una orden de mercado de la estrategia.
   - La v1 usaba rachas terminadas por un trade de signo contrario. Con esa definición la reversión que cerraba la
     racha ya estaba dentro de I (revisión M1). Se descarta y queda solo como diagnóstico (`impact_fit_v1_runs`).
2. σ y V se miden con la misma EWMA de 30 min que usa R2, en el estado anterior a la agresión.
3. **Respuesta:** I(0,1 s) = ε·(m(k₀ + 1) − m(k₀))/m(k₀), en bp.
4. **Y:** mínimos cuadrados ponderados por el origen de I sobre σ·√(Q/V), con bins en el **rango local de las
   estrategias**, Q/V ∈ [0,01 s; p99]. El ajuste sobre los 20 bins se informa aparte.
5. **Núcleo:**
   - Se calcula en tiempo de eventos la respuesta R(l) y la autocorrelación de signos C(l), con l ≤ 1500 agresiones.
   - Se resuelve la relación del propagador de Bouchaud et al. (2004) para G(l).
   - El tiempo de eventos se pasa a segundos con la tasa media de agresiones (4,68/s).
   - Se ajustan dos exponenciales a la caída de G **desde su pico**. El tramo creciente de G no está identificado: con
     el mid muestreado a 100 ms, las agresiones de un mismo intervalo comparten estado previo.
6. **Fuera de muestra (piloto):** se reajusta Y y se calcula el R². Es solo un diagnóstico; no cambia nada.

**Resultado** (58 ventanas, 5,6 M agresiones):

| Medida | Valor |
|---|---|
| **Y** (rango local) | **0,281** |
| Y (todos los bins) | 0,292 |
| Y reajustado en el piloto | 0,270 |
| Núcleo, peso w (escala corta) | 0,178 |
| Núcleo, τ₁ | 30 s (en la cota) |
| Núcleo, τ₂ | 393 s |
| Pico de G | ~5 s |
| Truncamiento de q/V | 60 s (raíz cuadrada extrapolada; p99 calibrado = 3,8 s) |

**Advertencias declaradas:**

- **La forma no se ajusta a los datos.**
  - La respuesta media por bin es casi plana: de 0,03 a 0,10 bp para Q/V de 2·10⁻⁴ a 2 s.
  - El exponente libre es ≈ 0,17.
  - El R² de la raíz cuadrada por el origen es negativo, tanto por evento (≈ 0,00) como por bins.
  - Consecuencias por tamaño:
    - **0,1–1 BTC:** el nivel coincide en promedio.
    - **Órdenes de ejecución grandes, 10–50 BTC:** R2 sobreestima el impacto frente a la curva plana. Esa curva se
      mide sobre agresiones públicas, no sobre metaórdenes.
    - **R3-tiny, 0,001 BTC:** R2 lo subestima.
- I(1 s) ≈ 6 × I(0,1 s) por la continuación del flujo de otros participantes. La deconvolución lo separa solo a partir
  del pico de G.
- **Robustez:**
  - R2lo y R2hi multiplican Y por 0,7 y 1,3.
  - La versión v1, con rachas (Y = 0,687, w = 0,39, τ = 0,25/3600 s), y el ajuste con φ libre se guardan como
    diagnóstico. No se usan.
- **Convención de no arbitraje** de §2.3:
  - Cada orden de mercado paga la mitad de su propio impulso.
  - Las órdenes pasivas no generan impulso.

Valores exactos y curvas: FROZEN.md y `runs/calib/cal.json`.

### 4.4 Otros valores y selección de parámetros (solo calibración)

- kI = 0,171 bp por unidad de imb1 (MCO del movimiento del mid a 1 s).
- β_HY(0,3 s) = 0,716 y β_HY(1 s) = 0,919, sobre la rejilla del spot (corr. 0,57 / 0,79), con el perp colapsado por ms (§2.6).
- VPIN p80 = 0,428.
- T6: 1,24 M muestras, corr. dentro de muestra 0,32; umbrales q99 = 1,23 bp y q999 = 2,03 bp; artefacto sha256 6cab1f43…
- **Regla de selección:**
  - Para cada entrada con parrilla se elige la variante con mayor PnL neta media (VIP9) **en R2**, sobre las 58
    ventanas de calibración. En empate, el primer valor listado.
  - M3b hereda θ de M3a, y P1a/P1b heredan γ de M2.
  - R1 se registra, pero no decide.
  - **Sesgo declarado:** las variantes elegidas para maximizar R2 seguirán explotando en evaluación cualquier artefacto
    de llenado propio de R2. Eso infla R2 frente a R3, baja ρ(R2,R3) y es **conservador** para H1 y H2.
- **A1:** la rotación se cuenta como órdenes de mercado / 2, no como fills, porque en R2 una orden puede dar varios
  fills.
- **Variantes probadas en calibración: 38** (13 parrillas) **+ 4** candidatos de A1. Todas aparecen en la tabla de
  FROZEN.md con su PnL en R1 y R2.

## 5. Métricas

- **Principal:** PnL neta por ventana de 6 h con la comisión VIP9, en **bp del nocional del clip** (clip × mid al
  inicio). El inventario se liquida 5 s antes del cierre y el resto se marca al último mid.
- **Secundarias:**
  - PnL bruta y neta con las otras tablas; bp por operación; fills; proporción maker.
  - Markouts a 1, 10 y 60 s, ponderados por volumen.
  - |inventario| medio y máximo; drawdown máximo marcado a 1 s.
  - Participación (volumen propio / volumen del mercado), como **covariable** de la rotación.
- **Ejecución:** implementation shortfall en bp del mid de llegada, con el coste de oportunidad del remanente.
- **Pata perp:** fills, nocional y PnL perp por separado (control P0).

## 6. Hipótesis confirmatorias y reglas de decisión

**Conjunto titular (S = 17):** M1, M2, M3a, M3b, M4, M5, T1a, T1b, T2, T3, T4, T5, T6, T7, P1a, P1b y P2. Se
excluyen las anclas y las réplicas de tamaño (05 §0.3).

**Inferencia:**

- La unidad de remuestreo es el **día**, con bootstrap de bloques diarios **emparejado**: los mismos días en todos
  los entornos y para todas las estrategias. B = 10 000 y semilla 20261111.
- Cada estadístico se calcula sobre las medias por estrategia de la réplica.
- p-valores percentiles bootstrap del nulo unilateral declarado.
- Holm sobre H1–H4 con α = 0,05.

**Hipótesis:**

- **H1 (condicional al conjunto de estrategias):** ρ_Spearman(R2, R3) > 0,5.
  - Se rechaza el nulo si p₁ = P*(ρ* ≤ 0,5) es significativo tras Holm.
  - Se informa también el IC poblacional de Fisher (Var z = 1,06/(S − 3)). Con S = 17 tiene poca potencia, y se dice
    explícitamente: un ρ verdadero de 0,6 apenas se distinguiría de 0,5 (05 §0.3).
- **H2:** ρ(R2, R3) − ρ(R1, R3) > 0, con p₂ = P*(Δρ* ≤ 0).
- **H3:** ρ(R3sh2, R3) < 0,9 **y** al menos una estrategia con Δ_end = R3 − R3sh2 < 0 significativo y **relevante**.
  - El segundo término se contrasta con Romano–Wolf por pasos (unilateral, mismas réplicas, α = 0,05).
  - Relevante significa media de Δ_end ≤ −10 % de la media de |R3sh2| de esa estrategia (margen de 04 §H3).
  - Prueba intersección–unión: p₃ = max(P*(ρ* ≥ 0,9), min p_RW).
- **H4:** la estrategia elegida por R1 (argmax de las medias de R1) rinde en R3 al menos un 25 % del rango de R3 por
  debajo de la mejor de R3: regret − 0,25·rango > 0, con p₄ = P*(… ≤ 0).
  - La regla original «P > 0,9» se sustituye por el p-valor dentro de Holm, que es más estricto.

**Naturaleza de los p-valores:**

- Son p-valores bootstrap percentiles por inversión del IC, P*(θ* ≤ θ₀), y no distribuciones bajo el nulo.

**Regla de informatividad (revisión M3):**

- Con la fiabilidad entre mitades de la evaluación se calcula el techo de atenuación √(fiab_A·fiab_B).
- Si el techo de (R2, R3) es menor que 0,7, **H1 se declara no informativa**, sea cual sea su p.
- Si el techo de (R3sh2, R3) es menor que 0,7, **H3 se declara no informativa**, sea cual sea su p.
- Se informa siempre el ρ desatenuado.

**Se informa sin prueba:**

- Kendall τ_b, número de inversiones, RBO (p = 0,8) y Jaccard top-3.
- Spearman parcial respecto al log de la rotación.
- ρ por cada tabla de comisión.
- ρ de R2lo/R2hi.
- Rankings dentro de cada tercil de rotación.
- Fiabilidad entre mitades (días pares/impares, Spearman–Brown) de cada entorno y ρ desatenuado √(fiab·fiab).

**Ranking completo** (titular + réplicas + anclas, 22 entradas): solo descriptivo.

### 6.1 Predicciones preregistradas de dos patas (06; familia propia, Holm con α = 0,05)

- **D1:** var(P1a)/var(M2) entre ventanas es mayor en R3 que en R2, con p = P*(ratio_R3* − ratio_R2* ≤ 0).
- **D2:** P2 sube en el ranking de R3 respecto al de R2: rango(P2, R3) − rango(P2, R2) > 0 sobre el conjunto
  titular, con p = P*(… ≤ 0).
- **D3:** (P1b − P1a) es mayor en R3 que en R2: la diferencia de las diferencias medias es mayor que 0, con
  p = P*(… ≤ 0).

## 7. Descomposición

Para cada estrategia y ventana:

- **R3 − R1 = (R2 − R1) + (R3sh2 − R2) + (R3 − R3sh2).** Es exacta solo para la PnL por estrategia y ventana; no para
  los rangos ni para ρ (05 §0.4).
- **Nombres:**
  - costes modelados = R2 − R1;
  - fidelidad del mercado = R3sh2 − R2. Es un emparejamiento por ventana y semilla, pero el mercado simulado no es
    una réplica del real: es una diferencia entre mercados.
  - **respuesta del entorno** = R3 − R3sh2. **No es impacto endógeno puro**: mezcla el impacto y la reacción de los
    agentes con el cambio de regla de llenado (cola de R2 frente al motor de casado real de la sim).
- **Separación parcial (R3-tiny):** las 17 titulares con clip de 0,001 BTC, en R3 y R3sh2, sobre las **primeras 20
  ventanas de evaluación**.
  - Con ese tamaño el impacto propio es casi nulo, así que (R3 − R3sh2)_tiny estima sobre todo el cambio de regla de
    llenado, y la diferencia respecto al término a tamaño normal estima el impacto endógeno. Ambos en bp del clip.
  - Es una aproximación: incluso las órdenes pequeñas ocupan cola.
- **Divergencia de semilla:**
  - PING (una orden mínima lejos del toque, cancelada a 1 s) mide cuánto se separa la trayectoria de la sim de la
    sombra tras un único mensaje.
  - En cada corrida R3 se registra la diferencia media |mid_R3 − mid_sombra| a 1 s, 10 s, 60 s, 10 min y 1 h desde la
    primera diferencia.
- Se informa además el factorial 2×2: {real, simulado} × {reglas de R1, reglas de R2}, es decir R1, R2, R3sh1 y
  R3sh2.

## 8. Senderos que se bifurcan y número de variantes

Declarados en su totalidad:

- 38 variantes de parámetros y 4 de A1, probadas solo en calibración y en R2.
- 2 umbrales de T6.
- 1 especificación de impacto (más φ libre y ±30 %, como sensibilidad).
- 4 tablas de comisión: una principal y tres de sensibilidad.
- 7 entornos de informe: R1, R2, R2lo, R2hi, R3, R3sh1 y R3sh2.
- 2 conjuntos de estrategias: titular y completo.
- Confirmatorias: 4 (H1–H4) más 3 (D1–D3).

Todo lo demás es exploratorio, incluido el anexo inferior a 100 ms y los puntos de sensibilidad de P1a/P1b/P2.

**Tamaños exploratorios declarados:**

- PING en las 10 primeras ventanas de evaluación.
- Anexo: M1, M3a, T5, T4 y P1b × rejillas de 50, 10 y 1 ms × las 4 primeras ventanas de evaluación.
- R3-tiny: clip de 100 lotes en las 20 primeras ventanas. La banda b_lots de P1a/P1b se escala con el clip.
- M2fa: una corrida R3 por tabla de comisión en cada ventana.

**Ejecución:**

- Las sesiones R3 duran 2700 s y los replays 6 h.
- En todos los entornos, el remanente se valora al mid 300 s después de la fecha límite.

**Limitación declarada (frescura de la observación):**

- En real, el libro del paso k es el estado diff agregado a 100 ms, de modo que puede llevar entre 0 y 100 ms de
  retraso.
- En R3, el libro se lee del motor exactamente en t_k.
- Los trades se ven con +10 ms en ambos casos.
- Afecta sobre todo a T3, T5 y T7.

**Decisiones tomadas antes de ver la evaluación y que podrían haberse tomado de otro modo:**

- Selección en R2, no en R1.
- Comisión principal VIP9.
- φ = 0, forma de raíz cuadrada y ajuste local de Y.
- Latencia de 2 ms.
- Orden de cola n = 2.
- Perp a 100 ms de visibilidad y 10 ms de orden.
- Liquidación 5 s antes del cierre.

## 9. Prueba en seco y piloto (antes de la congelación)

- **Prueba en seco:** todas las estrategias (22 entradas, más P0, PING, M2fa y E1–E5) en R1, R2, R3, R3sh1 y R3sh2,
  sobre **una** ventana del piloto (20261006T00Z, s7560).
- **Comprobaciones:**
  - P0 idéntico en todos los entornos.
  - Serie perp de R3 = cinta real.
  - A0 en R3 = sombra (log_hash).
  - Sin rechazos inesperados.
  - Costes de cómputo.
- **Piloto de fiabilidad:** R1 y R2 en las 39 ventanas del piloto. Se calculan la fiabilidad entre mitades y
  σ_w/σ_b. **No cambia ningún parámetro.**
- **Resultado de la prueba en seco (20261006T00Z, 6 h):** P0 = −8,26 USDT brutos con 12 llenados, idéntico en R1, R2,
  R3, R3sh1 y R3sh2; 72 795 prints perp simulados = reales; `perp_late` = 0 en todas las entradas; A0 en R3 = sombra
  (log_hash af690462…); regresión v1.0 intacta (083b9541… / d3204e8b…). Coste: ~10–11 min de núcleo por ejecución
  R3 de 6 h; ~7 min por reproducción R1+R2.
- **Resultado del piloto de fiabilidad (39 ventanas, R1 y R2, 46 filas por ventana; `runs/pilot/report.json`):**
  fiabilidad entre mitades (Spearman–Brown) del ranking titular con VIP9 = 0,995 en R1 y 0,993 en R2; ventanas
  necesarias para fiabilidad 0,8 ≈ 3,7 (R1) y 2,0 (R2); ρ(R1, R2) = 0,885; P0 idéntico en R1 y R2 en todas las
  ventanas. Con las 83 ventanas de evaluación la fiabilidad de R1/R2 no limita H1 ni H3. No se cambió ningún parámetro.
- **Observación declarada (no cambia nada):** en la prueba en seco T2 opera en R1/R2 (234 órdenes) y no en R3 ni en la
  sombra. **No es por volumen:** el volumen de mercado es ≈ 2,14·10⁸ lotes (2 140 BTC) en la cinta real y ≈ 3,70·10⁸
  lotes (3 700 BTC) en R3/sombra, así que VPIN (50 cubos × 2 000 000 lotes) queda definido en la simulación tras ~1,6 h.
  La causa candidata es de fidelidad: el flujo simulado no alcanza VPIN > p80 real (0,428) y/o |TI_5s| > 0,7, es decir,
  la agrupación del signo de las órdenes es más débil que en el mercado real. Es una propiedad del entorno y forma parte
  de lo que mide el ranking. En R3 T2 ≡ A0 (0 bp exactos), lo que puede subir su posición en R3 y bajar ρ(R2, R3).
  - **Diagnóstico registrado:** cada ejecución guarda `feat_diag` (cuantiles 50/80/95/99 de VPIN y |TI_5s|, muestreados
    cada segundo, y la fracción con VPIN definido) y cada sombra su volumen y número de trades. Ninguna estrategia lee
    estos campos.
  - **Sensibilidad exploratoria declarada:** H1–H4 repetidas sin T2 ni T6 en el conjunto titular (`sens_no_T2_T6`).
    No sustituye a la confirmatoria.
  - T6 (q999) no operó en esa ventana en ningún entorno; en calibración estuvo inactiva en 32 de 58 ventanas. Se trata
    igual.
- **Regla de parada aplicada por el lanzador:** tras cada trabajo terminado se comprueba en su ventana que
  `perp_late` = 0 en todas las ejecuciones R3, anexo y sombra, y que P0 (USDT brutos perp y número de llenados) es
  idéntico bit a bit en R1, R2, R3sh1, R3sh2 y R3. Si falla, se escribe `runs/eval/STOP` y la campaña se detiene.
  Además: los directorios de trabajo se limpian antes de cada intento, hay un tiempo máximo por trabajo (6 h; 12 h a
  1 ms en el anexo) que cuenta como fallo, y el preflight comprueba que el sha256 de `frozen.json` coincide con
  FROZEN.md.
- **Precisiones (revisión previa a la congelación):**
  - El nocional de referencia es clip × mid en el primer paso operable (t = 600 s), igual en todos los entornos.
  - El Romano–Wolf usa el error típico de la muestra completa en todas las réplicas (cuasi estudentizado).
  - `max_dd_bp` y la trayectoria de inventario son solo de la pata spot; para P1a/P1b/P2 son métricas secundarias
    incompletas.

## 10. Anexo exploratorio: HFT inferior a 100 ms (solo R3; «describe solo el modelo»)

- Rejillas de decisión de 1, 10 y 50 ms en R3 (el puente admite `grid_ms` ∈ {1, 10, 50, 100}).
- **Modelo de latencia declarado:** constante de 1 ms por sentido, plausible para un participante en la misma región
  de AWS que Binance, además del perfil de 2 ms.
- Los resultados **describen solo el modelo**: no hay datos propios inferiores a 100 ms del libro. Esto es una
  limitación **de nuestra captura**, no de Binance, que publica trades y bookTicker en tiempo real y depth SBE a 20 ms
  (05 §0.8).
- **Comprobación a escala fina, real frente a simulado (calibración/piloto):**
  - Los trades reales tienen sello en ms.
  - Se comparan la distribución de tiempos entre trades, las ráfagas (trades en 1/10/50 ms) y el lead-lag perp → spot
    a nivel de trade (HY con θ de −200 a +200 ms en pasos de 1–10 ms).
- **Hecho nuevo para la memoria** (hft-research/06 y 07-leadlag, agregado):
  - El 29 oct el perp adelanta al spot de Binance en ~10 ms (pico HY), coherente con los +10 ms de 06.
  - Bitstamp va ~200 ms por detrás del spot de Binance y ~300 ms por detrás del perp, así que **no es una señal
    adelantada** y no se usa para operar.
- Se informa el coste de una ventana de 6 h a 1 ms. Medido (20261006T12Z, 3 min extrapolados): A0 con un ida y vuelta
  IPC por paso ≈ 34 min de pared por ventana de 6 h a 1 ms (≈ 13 min a 10 ms, ≈ 11 min a 50 ms, ≈ 11 min a 100 ms); una
  estrategia por eventos que duerme 100 ms ≈ 16 min a 1 ms. El coste a 1 ms lo domina el paso del protocolo.

## 11. Congelación

Congelado el 2026-11-11, antes de cualquier ejecución sobre ventanas de evaluación. El código es el del commit que
introduce esta sección (etiqueta local `prereg-freeze`). El sha256 de este fichero no puede figurar en él: se guarda en
`docs/prereg/PREREG.sha256` y en STATE.md.

| Artefacto | sha256 |
|---|---|
| `docs/prereg/FROZEN.md` | `ea3f8606dac56583ecc6e46a0371c2c675f41e41318d8eea74e025cae3695d85` |
| `runs/calib/frozen.json` | `d9bd51b0d48c0c05d722242781e6aa2ba0436dba13af2b7b28285505887c1ac0` |
| `runs/calib/cal.json` | `6d1c9a734a15365aa551893f3d7bf0a2a132432ed57b926142edd690cf97f578` |
| `runs/calib/t6_gbdt_H10.pkl` | `6cab1f431ca203609be890d889f70113f4bb0e818a788974a120d5eea6978c12` |
| `configs/study.yaml` | `39b59a517fede0a418a4bd7406e2ae1f4cff414c899aba14a3c5f05c5c61e66e` |
| `configs/windows.json` | `c12485b554b7fdf1da8092e8f124a810c3c5b72bd81aa9adfe7d2362f841b53e` |
| `runs/pilot/report.json` | `8940f3e25948dcb64bbe56bfbe29f1745308e5fd4ca2f859a5c096f1e19ab01a` |
| `rust/VENDOR.sha256` (árbol v1.1 a28fc809…) | `1d47d16aaa0bd929bfe161c4460689f93c1293a4eb27e70f35faa3635d6d025b` |
| binario `xover-r3` (release) | `778ac4d1d49f9a4e3c99a8dc5d0a3d540237c244adfe5f5150b343bd7b5daa52` |

Cualquier cambio posterior se anota como desviación fechada en STATE.md y en la memoria; no se edita este fichero.

## 12. Citas corregidas (05 §1)

- Almgren & Chriss **2001**.
- El «SRCC» de Kadian et al. 2020 es una **correlación de Pearson**.
- Xue 2026: τ_b = 0,21 frente a 0,70 **solo en el régimen de alta volatilidad** (0,82 en calma).
- arXiv 2610.38442: **E-mini S&P**, no cripto. El impacto pasivo sale **22× menor** que el de órdenes de mercado.
- Plazuelo Pascual et al. 2025: retardos de **55–150 ms**.
- arXiv 2501.03171: **Li, Chen & Liu**.
- Said no da un rango para Y. Para la ley de la raíz cuadrada se cita **Tóth et al. 2011**.
- Las etiquetas «conservador/moderado» para n = 2/3 son **interpretación nuestra**, no de hftbacktest.
- Gatheral: **γ + δ ≥ 1**.
