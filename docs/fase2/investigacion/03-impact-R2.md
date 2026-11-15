# R2: backtest histórico con costes e impacto. Revisión de literatura

Nota de método: las fuentes marcadas con (verificada) se localizaron y leyeron en abstract/documentación durante esta revisión. Las marcadas con (de memoria) son referencias canónicas que cito sin haber abierto el texto en esta sesión; conviene comprobarlas antes de citarlas en la memoria del TFG. Las fórmulas son las estándar de la literatura. Donde una cifra no la he podido verificar, lo digo.

## 0. Idea central

Un backtest con impacto no simula a los demás participantes: aplica una **función de reacción** del mercado a las órdenes de la estrategia. La literatura distingue tres ingredientes: (a) coste de cruzar el libro (spread + profundidad, "impacto mecánico" visible en L2), (b) impacto propio *transitorio* que decae, (c) impacto *permanente* (información). A 100 ms – minutos, el (a) es determinista con los datos L2, el (b) es el que hay que modelar y calibrar, y el (c) es pequeño y casi indistinguible del (b) con datos públicos.

## 1. Modelos de impacto y horizontes

**Temporal/permanente (Almgren–Chriss; Almgren et al. 2005).** Para una orden de tamaño X ejecutada en tiempo T: coste = impacto permanente g(v) (lineal en la tasa v, aditivo) + impacto temporal h(v) (función de la tasa de ejecución, solo afecta al precio de ejecución del tramo). Almgren, Thum, Hauptmann y Li ajustan con datos de un banco y proponen un impacto temporal con exponente ~3/5 en el tamaño y permanente ~lineal, con dependencia de duración, volumen diario y volatilidad ([resumen en Risk.net, verificada](https://www.risk.net/derivatives/structured-products/1500270/equity-market-impact); [borrador en pdf, verificada](https://www.cis.upenn.edu/~mkearns/finread/costestim.pdf)). Útil como *prior* de calibración, pero está pensado para horizontes de horas y datos de metaórdenes propietarias; a 100 ms la separación "permanente/temporal" no es observable.

**Kyle (1985).** Un único agente informado, impacto permanente lineal λ·Q; λ = (σ_v/σ_u)/2 en el modelo original. Es el origen del impacto lineal y el argumento de eficiencia (precio = esperanza condicional a flujo). Para un backtest da el *orden de magnitud* λ ≈ σ/√V pero no la dinámica (de memoria; Econometrica 53(6)).

**Obizhaeva–Wang (2013).** Libro con profundidad constante y resiliencia exponencial: el desplazamiento causado por una orden decae como exp(−ρt). En forma de propagador, G(t)=exp(−ρt) y f(v) lineal ([descripción verificada en Schied](https://fam.tuwien.ac.at/events/prisma2009/01_schied.pdf)). Es el modelo más simple y el de implementación más barata (un estado por orden: desplazamiento actual). Es consistente con la ausencia de arbitraje dinámico solo si el impacto es lineal.

**Propagador / impacto transitorio (Bouchaud, Gefen, Potters, Wyart 2004; Gatheral 2010).** El precio es la suma de las influencias de todas las operaciones pasadas:

p_t = p_0 + Σ_{s<t} G(t−s) · ε_s · f(v_s) + ruido

con ε_s el signo, v_s el volumen y G el kernel (decae como potencia, G(ℓ) ~ ℓ^{−β} con β≈0,2–0,5 en acciones, para compensar la memoria larga del signo y mantener precios difusivos) ([Bouchaud et al. 2004, verificada](https://arxiv.org/abs/cond-mat/0307332); [libro de Bouchaud, Bonart, Donier, Gould, cap. 13 "The propagator model", verificada](https://www.cambridge.org/core/books/trades-quotes-and-prices/propagator-model/F7396A2E7FC65A6894E297686F536553)). Gatheral (2010) demuestra que, sin arbitraje dinámico, un kernel exponencial exige impacto lineal y que impacto concavo (raíz cuadrada) con decaimiento potencia debe cumplir una relación entre exponentes (δ + β ≥ 1 aprox.; [Gatheral, verificada vía resúmenes](https://typeset.io/pdf/no-dynamic-arbitrage-and-market-impact-qft5di1fh4.pdf)).

**Impacto no lineal consistente (Donier, Bonart, Mastromatteo, Bouchaud 2015).** Modelo de libro latente que genera impacto en raíz cuadrada, prefactor ligado a la liquidez latente y precios difusivos con un término transitorio de reversión a corto plazo ([verificada](https://arxiv.org/abs/1412.0141)).

**Cuál elegir para 100 ms – minutos.** El impacto de una orden de tamaño pequeño frente al volumen de la ventana está en el régimen lineal-concavo, y el decaimiento observado se concentra en los primeros segundos. Recomendación: **propagador transitorio con f(v) potencia (δ≈0,5 o ligeramente mayor) y kernel potencia o suma de 2 exponenciales (corta ~ cientos de ms, larga ~ decenas de segundos)**, más el coste mecánico exacto de recorrer el libro. Obizhaeva–Wang con una sola exponencial es el baseline "mínimo".

Hallazgos recientes (2026, verificados solo en abstract en alphaXiv) matizan la idea del kernel: ["¿Es identificable el decaimiento por estimación de propagador?"](https://www.alphaxiv.org/abs/2611.10574) sostiene que, con precios difusivos, el kernel inferido es forzosamente transitorio y "finamente ajustado"; [Bonart 2026, impacto difusivo](https://www.alphaxiv.org/abs/2606.07059) y [la réplica de CFM](https://www.alphaxiv.org/abs/2610.10053) discuten el origen de la ley de raíz cuadrada. Implicación práctica: el kernel estimado tiene incertidumbre grande; hay que reportar sensibilidad, no un único valor.

## 2. Estimación solo con datos públicos (L2 a 100 ms + trades)

Sin metaórdenes propias, no se puede medir directamente el impacto de "una orden grande". Se estima el impacto **agregado de los trades**, y se imputa a nuestra orden como si fuera uno más del flujo.

**Signo de los trades.** Binance entrega `isBuyerMaker`, así que el signo agresor es exacto (no hace falta Lee–Ready). Agrupar trades del mismo instante/orden agresora (mismo timestamp y lado, de un mismo barrido) en un solo "evento de mercado".

**Función de respuesta R(ℓ).**

R(ℓ) = E[ (m_{t+ℓ} − m_t) · ε_t ]

con m el mid y ε el signo del trade en t. Se estima promediando sobre todos los trades (agrupados en ventanas log-espaciadas de ℓ: 100 ms, 200 ms, 500 ms, 1 s, 2 s, 5 s, 10 s, 30 s, 1 min, 5 min). Con "tiempo de trade" (ℓ en número de trades) o en tiempo físico; con datos a 100 ms usar tiempo físico y reportar ambos. R(ℓ) crece hasta un máximo y luego se estabiliza o revierte; la parte reversible es la transitoria. Referencia: [Bouchaud et al. 2004](https://arxiv.org/abs/cond-mat/0307332) y capítulos 12–13 del libro.

**Autocorrelación de signos.** C(ℓ)=E[ε_t ε_{t+ℓ}] ~ ℓ^{−γ}, γ≈0,2–0,7 en la literatura de acciones. Se estima en tiempo de trade y se ajusta una potencia en escala log–log. En cripto el signo está contaminado por *order splitting* de algos y por el feed de trades agrupado; hay que fijar la unidad (trade vs. evento agresor) antes de estimar. Cuidado con muestras no estacionarias (intradía, noticias).

**Estimación del propagador.** Con R(ℓ) y C(ℓ) conocidos, la relación de Bouchaud et al.: R(ℓ) = Σ_{n} G(ℓ−n) C(n) + (término de impacto de la información ligado a la contribución del signo y al precio), resuelta por mínimos cuadrados con kernel no paramétrico (regresión del retorno sobre signos retardados, ventanas de 1 a N lags) o paramétrico. Es la "tarea" estándar: regresión de Δm_t sobre ε_{t−k}·|v_{t−k}|^δ, k=0..K.

**Trampas conocidas:**
1. *Endogeneidad / causalidad*: el flujo sigue al precio (los algos persiguen). Si se regresa retorno sobre signo contemporáneo, el coeficiente mezcla impacto y reacción. Mitigar con retardos ≥ 1 y control de OFI previo.
2. *Impacto "falso" por información común*: precio spot y perp se mueven juntos; el spot refleja el líder perp (en este lab el co-movimiento spot–perp es 0,61 real). Condicionar al retorno del perp o regresar sobre los trades del perp como variable de control.
3. *Retraso del timestamp de snapshot de 100 ms*: el mid medido en t+ℓ con diffs a 100 ms tiene error de ±100 ms; para ℓ=100 ms el sesgo es del orden del propio efecto. El suelo de resolución es ~200 ms.
4. *Rebote bid-ask*: R(ℓ) a escalas cortas incluye el medio spread del propio trade. Hay que usar mid, no precio de ejecución, y comparar con el spread.
5. *Multi-colinealidad* del kernel con N lags grande: usar suavizado o regularización (ridge) y bases en escala log.
6. *Identificabilidad* del decaimiento: ver el artículo 2026 citado arriba.

**Prefactor de raíz cuadrada.** I(Q) = Y · σ · √(Q/V), con σ volatilidad (de la ventana), V volumen de la ventana y Y~O(1) (típicamente 0,5–1,0 en acciones y futuros) ([Said, revisión 2022, verificada](https://arxiv.org/pdf/2205.07385); [Toth et al. 2011, de memoria, arXiv:1105.1694]). Evidencia en Bitcoin: Donier & Bonart analizan más de un millón de metaórdenes en Bitcoin/USD (Mt.Gox-era) y confirman la ley en cuatro décadas de tamaño, también durante la trayectoria de la metaorden, con casi ausencia de arbitraje estadístico ([verificada](https://arxiv.org/abs/1412.4503)). Para 2023–2026 no encontré un estudio de raíz cuadrada para Binance spot con metaórdenes (búsquedas web y alphaXiv); lo más cercano son [LOB-Impact Benchmark (2026)](https://www.alphaxiv.org/abs/2610.27100) sobre impacto emergente en modelos generativos, y [estudios CFM/TSE 2025 sobre "doble raíz cuadrada"](https://www.alphaxiv.org/abs/2502.16246), ambos fuera de cripto. Por tanto el prefactor Y hay que **estimarlo en los datos propios** (ver sección 7) y no importarlo.

Para estimar Y sin metaórdenes: usar "eventos de agresión" (barridos consecutivos del mismo lado dentro de una ventana τ, p. ej. 1 s) como proxy de metaórdenes. Para cada evento, Q = volumen agresor total, impacto = Δmid hasta el final de la ventana (y a ℓ posteriores para el decaimiento). Regresión log–log de impacto/σ_τ sobre Q/V_τ. Sesgo: los eventos agrupados por ventana temporal no son metaórdenes reales (se mezclan órdenes independientes) y el exponente observado tiende a ser mayor y el prefactor menor/dispar que con metaórdenes etiquetadas. Reportar como "impacto de eventos de agresión", no como ley de raíz cuadrada demostrada.

## 3. Aplicar el impacto en un replay sin otros participantes

Tres niveles, de menor a mayor complejidad:

**Nivel 1: coste mecánico (siempre).** Una orden de mercado de la estrategia recorre el libro replayado nivel a nivel y se rellena al precio medio ponderado (VWAP del barrido). Es exacto en el instante, pero optimista: ignora que otros participantes cancelan/retiran liquidez al ver el flujo. Es lo que hacen los backtesters L2: NautilusTrader recorre el libro grabado y no aplica slippage probabilístico porque "el propio libro determina el impacto" ([docs, verificada](https://nautilustrader.io/docs/latest/concepts/backtesting/fill-models/)).

**Nivel 2: agotamiento persistente de niveles ("book depletion").** Tras la ejecución, se descuenta el volumen consumido del libro replayado en esos niveles hasta que el feed real "repone" (el siguiente diff real que fija el nivel sobrescribe el descuento) o durante un tiempo de reposición τ_r. Efecto: las órdenes de la propia estrategia a continuación ven el libro ya consumido. Esto es la implementación de impacto de Obizhaeva–Wang en un libro replayado: desplazamiento residual que decae con constante ρ. Cuidado con la doble contabilidad: si el libro real ya mostraba esa liquidez consumida por otros, restar de nuevo la quita dos veces. Regla: restar solo hasta la cantidad real mostrada y reconciliar con cada diff.

**Nivel 3: desplazamiento del precio de referencia (propagador).** Se mantiene un estado de desplazamiento D_t = Σ G(t−s) ε_s f(v_s) de las órdenes propias, y se aplica como **traslación del libro replayado**: precios del libro vistos por la estrategia = precios reales + D_t (con redondeo a tick). La orden siguiente se llena contra el libro desplazado. Esto reproduce el impacto transitorio de forma autoconsistente pero, al no haber reacción real, el desplazamiento se aplica como un *sesgo adverso al lado de la estrategia* y se acumula únicamente por sus operaciones. Decisión de diseño: aplicar D_t solo a las *ejecuciones* (coste) y al *libro observado por la estrategia*, no a los datos de entrada del modelo de la estrategia si queremos aislar efecto de ejecución. Para el control R3-sombra del lab, esto es el análogo.

Efecto sobre fills posteriores: en la propia trayectoria, el desplazamiento aumenta el coste de operar en la misma dirección (penaliza estrategias que acumulan posición) y favorece la reversión (cerrar a favor del decaimiento).

**Pasivas: modelo de fills.**
- *Cola*: una orden límite entra al final de la cola en su nivel (Q_ahead = cantidad mostrada). Las referencias: hftbacktest documenta modelos de posición en cola: `RiskAdverseQueueModel` (la cola solo avanza con trades), `ProbQueueModel` con funciones potencia/logaritmo f(x) (probabilidad de que una cancelación ocurra delante vs. detrás, exponente 2–3 como opciones conservadora/moderada, según el quickstart, verificado de forma parcial con una réplica de la documentación) y L3-FIFO si hubiera IDs ([queue position, mirror](https://www.mintlify.com/nkaz001/hftbacktest/concepts/queue-position); [tutorial oficial](https://hftbacktest.readthedocs.io/en/latest/tutorials/Probability%20Queue%20Models.html)). NautilusTrader ofrece `queue_position=True` con `trade_execution=True`: sigue la cantidad mostrada por delante y la reduce con trades; los snapshots reajustan la cola ([docs, verificada](https://nautilustrader.io/docs/latest/concepts/backtesting/fill-models/)).
- *Sin IDs, cancelaciones delante*: la reducción de cantidad mostrada en un nivel sin trade es una cancelación; se desconoce su posición. Con probabilidad p(x) = x^k/(x^k+(1−x)^k) (familia de hftbacktest, x = fracción de cola por delante) se asigna a delante o detrás. k=1 uniforme; k≥2 asume que las cancelaciones se concentran detrás (más optimista para el pasivo si k pequeño; el aviso: el signo "optimista/pesimista" depende del convenio, revisar contra la documentación de la versión usada).
- *Adverse selection*: se llenan más las órdenes cuando el precio va en contra. Lokin & Yu (2024) dan fill probabilities en forma cerrada con tasas dependientes del estado ([verificada](https://arxiv.org/pdf/2403.02572)); [arXiv 2502.18625 (verificada en resumen)](https://arxiv.org/pdf/2502.18625v2) documenta la correlación negativa entre probabilidad de fill y retorno posterior condicional al fill. Cont, Kukanov y Stoikov (2014, "The price impact of order book events", de memoria) y Cont–Stoikov–Talreja (2010, de memoria) son el marco de colas de nacimiento-muerte; Moallemi & Yuan sobre valor de la posición en cola (de memoria). Implementar adverse selection **no con un parámetro ad hoc** sino por construcción: llenar solo con trades reales que cruzan el nivel, y evaluar el PnL post-fill con el mid real (ya lo contiene).
- *Fill por "toque"*: llenar al tocar el precio sin cruzarlo es optimista; hftbacktest y Nautilus lo permiten (`prob_fill_on_limit`, por defecto 1,0 en Nautilus), pero se recomienda no hacerlo.
- *Efecto de la orden pasiva sobre el mercado*: una pasiva tiene impacto propio ("passive market impact") por señalizar liquidez; la calibración existe pero es muy reciente ([modelo de propagador sensible a la cola, 2026, solo abstract](https://www.alphaxiv.org/abs/2610.38442)). Para R2 se ignora y se declara como optimista.

## 4. Latencia

Modelo estándar: retardo de entrada (estrategia → matching) y de respuesta (matching → estrategia), con la regla de que la orden ve el estado del libro en t_envío + L_entrada, no en t_decisión, y la estrategia solo conoce el estado hasta t − L_feed. hftbacktest define separadamente entrada/respuesta, con constante (`ConstantLatency`) o interpolada a partir de datos históricos de latencia de órdenes (`IntpOrderLatency`) ([docs, verificada vía buscador](https://docs.rs/crate/hftbacktest/0.9.4/source/src/backtest/models/mod.rs)); NautilusTrader tiene `StaticLatencyModel` para envío, modificación y cancelación ([verificada](https://nautilustrader.io/docs/nightly/concepts/behavioral_models/)). ABIDES (Byrd, Hybinette y Balch, 2019/2020, de memoria, arXiv:1904.12066) modela latencia por pares de agentes con ruido y es el referente para simulación multiagente (relevante para R3, no para R2).

Para R2: L_total = L_feed + L_proceso + L_red, constante determinista como base y con jitter lognormal como sensibilidad. Con datos a 100 ms, latencias < 100 ms no se resuelven; usar 100 ms como suelo y barrer {100, 250, 500, 1000} ms. Sin medición real de latencia propia no se puede calibrar: se parametriza y se reporta curva de sensibilidad. El timestamp del evento (exchange) y el local deben usarse correctamente: el replay debe ordenar por tiempo de llegada local si se quiere reproducir lo que habría visto una estrategia real.

## 5. Comisiones y spread

- Comisión: tasa por lado sobre el nocional, 10 bp por defecto (maker y taker iguales en el lab, variable). Aplicar a cada fill, incluidos parciales. Coste de ida y vuelta = 2×fee (20 bp), mucho mayor que el spread de BTCUSDT (tick 0,01 USDT → ~0,0001 bp con precios de 10^5; spread típicamente 1 tick). Es decir, **en este lab la comisión domina al spread y al impacto** a casi cualquier horizonte HF; esto es el resultado cuantitativo más importante de R2 y probablemente explica por qué los rankings R1→R2 cambian: las estrategias de alta rotación se hunden. Reportar el barrido de fee (0, 1, 2, 5, 10 bp) para que el cruce de rankings muestre la sensibilidad.
- Spread: en un replay con datos L2 el spread está incluido en el cruce del libro (nivel 1). Para estrategias que usan mid como precio de ejecución (típico de R1 ingenuo), R2 debe sustituirlo por el precio de cruce. Mantener la distinción: R1 = fill a mid o a mejor precio visible sin consumir profundidad; R2 = fill por barrido.
- Moneda de la comisión y redondeo a tick/lote: aplicar filtros de Binance (tickSize, stepSize, minNotional) igual que en R3 para que la estrategia corra sin cambios.

## 6. Validación fuera de muestra

1. **Partición temporal estricta**: calibrar en una ventana (p. ej. 21 sep–20 oct), validar en otra posterior (21 oct–7 nov); nunca barajar. Por la memoria de que el sellado del holdout está definido para después del 7 nov, respetar eso para el test final.
2. **Validación de la respuesta, no del PnL**: comparar R(ℓ) predicha por el propagador (con signos reales) frente a R(ℓ) empírica en fuera de muestra: error por ℓ, R² de la regresión de Δm sobre el impacto predicho. Es el test estándar de propagadores. Condicionar por régimen (volatilidad alta/baja, hora).
3. **Estabilidad de parámetros**: re-estimar por días y por mitades; reportar intervalos (bootstrap por bloques de día). Dado el resultado de identificabilidad de 2026, un kernel inestable es un hallazgo, no un fallo.
4. **Test con órdenes propias (placebo)**: ejecutar en vivo/papel una pequeña estrategia con tamaños conocidos y comparar el impacto realizado con el predicho. Si no es posible (sin cuenta), documentarlo como limitación; el lab de hecho usa R3 como contrafactual, lo que tiene su propio sesgo (el simulador v1.0 tiene co-movimiento 0,11 vs. 0,61 real).
5. **Control de rankings**: la métrica final es la correlación de Spearman; validar que el ranking R2 es estable ante ±30 % en los parámetros de impacto. Si el ranking es robusto a eso, la precisión del modelo importa poco; si no, hay que gastar esfuerzo de calibración. Es el uso correcto de la sensibilidad: **el objetivo es el ranking, no el PnL absoluto**.
6. **Calibración de colas contra la realidad**: hftbacktest propone registrar órdenes propias reales y comparar tasas y tiempos de fill con cada modelo de cola ([tutorial, verificada vía buscador](https://hftbacktest.readthedocs.io/en/latest/tutorials/Probability%20Queue%20Models.html)). Sin cuenta real no se puede; sustituto: calibrar con la tasa de fill de pasivas "fantasma" frente a trades reales (consistencia interna: la cantidad mostrada que desaparece con trade vs. sin trade).

## 7. Especificación recomendada de R2 para este laboratorio

Principio: lo mínimo que capture lo que cambia rankings (comisión, cruce de libro, impacto propio transitorio, fills pasivos conservadores, latencia), con pocos parámetros estimables con datos públicos y barridos de sensibilidad en lugar de falsa precisión.

| Componente | Especificación | Parámetros y estimación |
|---|---|---|
| Motor | Replay L2 a 100 ms + trades spot; eventos ordenados por tiempo local | Reglas de reconciliación con diffs y snapshots |
| Latencia | L = 100 ms fija (base); sensibilidad 250/500/1000 ms con jitter lognormal | Sin calibración posible; reportar barrido |
| Comisión | fee por lado (10 bp por defecto; barrido 0–10 bp) | Parámetro de entrada, no estimado |
| Órdenes de mercado | Barrido de libro (VWAP por niveles) en t+L, con libro desplazado por D_t | Nivel 1 + nivel 3 |
| Impacto transitorio propio | D_t = Σ_s G(t−s)·ε_s·Y·σ·√(q_s/V_ref); signo de la orden propia | Y: de regresión log-log de eventos de agresión (sección 2); σ y V_ref: medianas móviles de 1 h de volatilidad del mid y volumen agresor por unidad de tiempo; G(ℓ)=w·exp(−ℓ/τ1)+(1−w)·exp(−ℓ/τ2) o potencia ℓ^{−β} |
| Kernel | 2 exponenciales (τ1 ~ 0,5–2 s, τ2 ~ 20–60 s) o potencia β≈0,3 | Ajuste de R(ℓ) empírica en ℓ ∈ [100 ms, 5 min] por mínimos cuadrados con pesos 1/varianza; ventana de calibración separada de la de validación |
| Impacto permanente | Fracción φ del desplazamiento no decae (φ = 0 por defecto, φ ∈ {0, 0,2} sensibilidad) | R(ℓ→5 min) / R(ℓ pico) |
| Agotamiento de nivel | Restar la cantidad consumida del nivel hasta el siguiente diff real que lo fije o τ_r=1 s | τ_r por sensibilidad |
| Órdenes pasivas | Cola al final del nivel; avanza solo con trades reales que cruzan o igualan el nivel; cancelaciones delante con modelo de potencia k=2 (conservador); sin fill por toque | k ∈ {1,2,3} sensibilidad; verificar el convenio de signo del exponente |
| Cancelaciones propias | Efectivas tras L; si el fill ocurre antes de que llegue la cancelación, se ejecuta | Mecánico |
| Rechazos/filtros | tickSize, stepSize, minNotional como en R3 | Fijos |
| Informe | PnL neto, desglose: fee, spread/cruce, impacto D_t, adverse selection | Para atribuir el cambio de ranking R1→R2 |

Límite de aplicabilidad: el modelo de impacto es válido para tamaños pequeños frente al volumen (q ≪ V_ref); para tamaños grandes no extrapolar fuera del rango de Q observado en la calibración, y truncar.

## 8. Especificación recomendada de R1 (replay ingenuo, impacto cero)

- Mismo motor y mismos datos que R2, sin D_t, sin agotamiento de nivel, sin comisión (fee = 0; o fee fijado igual que en R2 si se quiere aislar solo el impacto: decisión de diseño que debe fijarse antes, ya que cambia la lectura del cruce).
- Fills de mercado: al mejor precio visible (best bid/ask) en t+L con L=0, hasta la cantidad mostrada en el nivel o ilimitada (elegir y documentar; lo más ingenuo es ilimitada al mejor precio).
- Fills pasivos: llenar cuando un trade real cruza o toca el precio de la orden, sin cola (o con cola trivial).
- Sin latencia.

## 9. Qué supuestos son optimistas o pesimistas

| Supuesto | R1 | R2 |
|---|---|---|
| Impacto cero | optimista (fuerte) | n/a |
| Fill al mejor precio con tamaño ilimitado | optimista | corregido por barrido |
| Sin latencia | optimista | latencia fija 100 ms: moderadamente realista; ≥ la real si el autor está colocado, pesimista si ya es sub-100 ms |
| Fill de pasivas por toque / sin cola | optimista (fuerte) | cola con k=2: conservador (pesimista) |
| Impacto propio imputado con parámetros del flujo agregado | n/a | pesimista si los trades de la estrategia son más pequeños/menos informativos que el flujo medio; optimista si es mayor que el flujo típico (no extrapolable) |
| Agotamiento de nivel sin reposición por market makers | n/a | pesimista a corto plazo (los MM reponen, pero la reposición real ya está en el feed) |
| No reacción de otros participantes (sin adverse selection ante la propia orden) | optimista | optimista residual: ninguna orden pasiva propia modifica el comportamiento de otros; el impacto pasivo se ignora |
| Kernel estimado con precios difusivos y señal de signo agrupada | n/a | incierto: ver incertidumbre en la identificabilidad del kernel |
| Calibración sobre 21 sep–7 nov (régimen único) | n/a | puede no generalizar; riesgo de sobreajuste al régimen |
| Comisión 10 bp fija | n/a | pesimista respecto a cuentas con VIP/BNB; la sensibilidad es obligatoria |
| Resolución 100 ms | ambos | oculta la competencia sub-100 ms; estrategias de latencia ultra-baja se sobrevaloran en ambos |

Conclusión operativa: R2 se diseña para ser **ligeramente pesimista y estable en ranking**, y se acompaña de barridos de fee, latencia, k de cola e Y. Si el ranking R2 se mantiene bajo esos barridos, la comparación con R3 es interpretable; si cambia, el hallazgo central del TFG es que el ranking depende del modelo de fricciones, y eso hay que reportarlo.

## Fuentes (enlaces)

- Bouchaud, Gefen, Potters, Wyart (2004), Fluctuations and response: https://arxiv.org/abs/cond-mat/0307332
- Bouchaud, Bonart, Donier, Gould, Trades, Quotes and Prices (2018), cap. 13: https://www.cambridge.org/core/books/trades-quotes-and-prices/propagator-model/F7396A2E7FC65A6894E297686F536553
- Donier & Bonart, A million metaorder analysis on Bitcoin: https://arxiv.org/abs/1412.4503
- Donier, Bonart, Mastromatteo, Bouchaud, modelo mínimo no lineal: https://arxiv.org/abs/1412.0141
- Said (2022), Market Impact: Empirical Evidence, Theory and Practice: https://arxiv.org/pdf/2205.07385
- Almgren et al. 2005 (resumen y borrador): https://www.risk.net/derivatives/structured-products/1500270/equity-market-impact ; https://www.cis.upenn.edu/~mkearns/finread/costestim.pdf
- Gatheral, No-dynamic-arbitrage: https://typeset.io/pdf/no-dynamic-arbitrage-and-market-impact-qft5di1fh4.pdf
- Obizhaeva–Wang (descrito en Schied): https://fam.tuwien.ac.at/events/prisma2009/01_schied.pdf
- Lokin & Yu, fill probabilities: https://arxiv.org/pdf/2403.02572
- Fill probability y adverse selection (arXiv 2502.18625): https://arxiv.org/pdf/2502.18625v2
- hftbacktest, colas y latencia: https://www.mintlify.com/nkaz001/hftbacktest/concepts/queue-position ; https://hftbacktest.readthedocs.io/en/latest/tutorials/Probability%20Queue%20Models.html ; https://docs.rs/crate/hftbacktest/0.9.4/source/src/backtest/models/mod.rs
- NautilusTrader fill models y latencia: https://nautilustrader.io/docs/latest/concepts/backtesting/fill-models/ ; https://nautilustrader.io/docs/nightly/concepts/behavioral_models/
- 2026 (solo abstracts): https://www.alphaxiv.org/abs/2611.10574 ; https://www.alphaxiv.org/abs/2606.07059 ; https://www.alphaxiv.org/abs/2610.10053 ; https://www.alphaxiv.org/abs/2610.38442 ; https://www.alphaxiv.org/abs/2610.27100 ; https://www.alphaxiv.org/abs/2502.16246
- De memoria, sin verificar: Kyle (1985) Econometrica 53(6); Tóth et al. 2011 arXiv:1105.1694; Cont–Kukanov–Stoikov arXiv:1011.6402; Cont–Stoikov–Talreja (2010); Moallemi–Yuan; Byrd–Hybinette–Balch ABIDES arXiv:1904.12066.
