# 01 — Market making de alta frecuencia: estado del arte (hasta finales de 2026) y variantes para el cruce de rankings

Ámbito: estrategias de provisión de liquidez en horizontes de 100 ms a minutos, aplicables a BTCUSDT spot de Binance con los datos del laboratorio (L2 a 100 ms, trades spot, trades/L1 del perp). Ver `CONTEXT.md` para R1/R2/R3 y las debilidades del simulador.

**Advertencia previa que condiciona todo el documento.** Con el tick de 0,01 USDT y BTC en torno a 10^5 USDT, un tick equivale a ~0,001 bp. El spread de BTCUSDT spot casi siempre es de 1 tick, así que la *captura de spread* es prácticamente nula. Una comisión maker de 10 bp por ejecución supera en varios órdenes de magnitud el medio spread disponible. Consecuencias:
- En R1 (sin costes) cualquier MM que se ejecute con frecuencia parece rentable si el modelo de llenado es optimista.
- En R2 con 10 bp, cualquier MM que cotice en el toque pierde dinero de forma casi determinista. El ranking de R2 quedaría ordenado por "quién opera menos", y el cruce no sería informativo.
- **Recomendación:** tratar la comisión maker como un factor del experimento, con f_m ∈ {0; 1 bp; 10 bp}. 0 bp se acerca a programas LP o niveles VIP altos; 10 bp es la comisión por defecto. Binance cerró en noviembre de 2023 su programa de liquidez spot con rebates ([anuncio Binance](https://www.binance.com/en/support/announcement/107ca50c8de44ddfa05fce4d30a7b9cd)). La tabla vigente está en [binance.com/fee](https://www.binance.com/en/fee/schedule). En spot, los rebates maker negativos no son públicos hoy, así que f_m < 0 solo debería usarse como análisis de sensibilidad.

Notación: m = mid; s = spread; q = inventario en lotes Δ; δ_b, δ_a = distancias de bid y ask (en bp) a un precio de referencia; σ = volatilidad (bp/√s); λ(δ) = A·e^{−κδ} = intensidad de llenado a distancia δ; γ = aversión al riesgo.

---

## 1. Familias de estrategias

### 1.1 Avellaneda–Stoikov (AS) de horizonte finito

**Regla** ([Avellaneda & Stoikov 2008, *Quantitative Finance*](https://doi.org/10.1080/14697680701381228)):
- Precio de reserva: r = m − q·γ·σ²·(T−t).
- Spread total: δ_a + δ_b = γσ²(T−t) + (2/γ)·ln(1+γ/κ).
- Cotizaciones: bid = r − spread/2, ask = r + spread/2.

**Entradas:** m (L1); σ (desviación realizada del mid en una ventana de 1–10 min); A y κ, ajustados regresando la frecuencia de trades que cruzan una distancia δ del mid frente a δ en una ventana móvil. Todo se observa con 100 ms.

**Parámetros y valores típicos:** Hummingbot reinicia T periódicamente y expone `risk_factor` (γ) y `order_amount_shape_factor` (η, que reduce el tamaño al crecer el inventario) ([docs de Hummingbot](https://hummingbot.org/strategies/v1-strategies/avellaneda-market-making/), [análisis técnico](https://hummingbot.org/blog/technical-deep-dive-into-the-avellaneda--stoikov-strategy/)). En versiones antiguas κ se fijaba con `order_book_depth_factor` y se derivaba de los límites de spread ([guía](https://www.hummingbot.org/academy-content/guide-to-the-avellaneda--stoikov-strategy/)). Un trabajo de 2026 muestra que la penalización por inventario de Cartea–Jaimungal (φ) y la γ de AS no son libres por separado ([arXiv 2606.01477](https://www.alphaxiv.org/abs/2606.01477)).

**R1 / R2 / R3:**
- AS supone llenados Poisson independientes del precio, es decir, sin selección adversa.
- En R1 (llenado al tocar el precio) aparece como rentable.
- En R2 la comisión y el impacto pesan sobre él, sobre todo si el spread óptimo queda por debajo de la comisión.
- En R3 los llenados se concentran justo antes de los movimientos en contra (tomadores informados y HFT < 100 ms), por lo que el PnL por llenado se vuelve negativo.

**Complejidad:** baja. El efecto artificial del "reloj T" (spreads que se estrechan al acercarse T) es un defecto conocido y conviene usar la versión estacionaria (1.2).

### 1.2 Guéant–Lehalle–Fernandez-Tapia (GLFT): forma cerrada asintótica

**Regla** ([Guéant, Lehalle & Fernandez-Tapia 2013, arXiv 1105.3115](https://arxiv.org/abs/1105.3115); [Guéant 2017, "Optimal market making", arXiv 1605.01862](https://arxiv.org/abs/1605.01862)). Con inventario acotado |q| ≤ Q y horizonte largo:
- c₁ = (1/γ)·ln(1+γ/κ)
- c₂ = √( σ²γ / (2Aκ) · (1+γ/κ)^{1+κ/γ} )
- δ_b(q) = c₁ + c₂·(2q+1)/2, δ_a(q) = c₁ − c₂·(2q−1)/2

Es decir: medio spread ≈ c₁ + c₂/2 y sesgo de inventario ≈ c₂·q. Si |q| = Q, no se cotiza el lado que aumenta la posición.

**Comisión:** se suma la comisión maker f_m a cada δ (la ganancia neta por llenado es δ − f_m), lo que desplaza ambos lados hacia fuera.

**Implementación de referencia:** hftbacktest con calibración en línea de A y κ desde los trades que cruzan cada distancia, y una rejilla de órdenes alrededor del precio de reserva ([tutorial GLFT + grid](https://hftbacktest.readthedocs.io/en/latest/tutorials/GLFT%20Market%20Making%20Model%20and%20Grid%20Trading.html), [multi-mercado](https://hftbacktest.readthedocs.io/en/latest/tutorials/Making%20Multiple%20Markets.html)). El tutorial ignora la posición en cola de forma explícita.

**Entradas:** las mismas que AS. **Parámetros:** γ, Q, tamaño Δ, ventanas de calibración (σ: 10 min; A, κ: 10–30 min), cadencia de recotización (100 ms – 1 s).

**Desarrollos posteriores:**
- Regímenes de flujo cambiantes con aprendizaje profundo robusto que conserva la estructura GLFT ([arXiv 2609.11614](https://www.alphaxiv.org/abs/2609.11614)).
- Adaptación "zero-shot" sobre AS ([arXiv 2605.21707](https://www.alphaxiv.org/abs/2605.21707)).
- Tamaño óptimo con flujo Hawkes dependiente del estado ([arXiv 2610.31903](https://www.alphaxiv.org/abs/2610.31903)).

**R1 / R2 / R3:**
- Por la escala logarítmica de c₁, las cotizaciones quedan casi siempre a más de 1 tick del mid.
- En los datos reales hay mucha profundidad más allá del toque, así que el llenado depende del modelo de cola o del barrido.
- En R3 el libro está casi vacío más allá de 1 bp. Las órdenes GLFT pasan a ser *el libro*: cualquier tomador simulado que barra las encuentra. Eso infla el llenado frente a R1/R2 y cambia su toxicidad. Es un sesgo del simulador (ver §3).

**Complejidad:** baja–media. Es la línea base estándar.

### 1.3 Extensiones con alfa y selección adversa

**(a) Sesgo por alfa (alpha-skew).** Cartea, Jaimungal y Penalva introducen una deriva de corto plazo α_t en el mid, con reversión a la media. El control óptimo desplaza el precio de reserva aproximadamente en α_t·τ_α (τ_α = vida media de la señal) y ensancha el lado expuesto a la deriva ([Cartea, Jaimungal & Penalva, *Algorithmic and High-Frequency Trading*, CUP 2015, caps. 10–11](https://www.cambridge.org/9781107091146)).

Regla práctica: r = m + β·α̂ − c₂·q, con α̂ igual a la señal de microprecio (1.5) o al lead-lag del perp (1.7).

**(b) Selección adversa explícita.**
- Guéant presenta la versión con penalización de deriva y llenados informativos ([Guéant, *The Financial Mathematics of Market Liquidity*, CRC 2016](https://www.routledge.com/The-Financial-Mathematics-of-Market-Liquidity-From-Optimal-Execution-to-Market-Making/Gueant/p/book/9780367658984)).
- Trabajos de 2025 de HSBC/Dauphine modelan llenados que mueven el precio de referencia, la llamada "lectura del precio" ([arXiv 2508.20225](https://www.alphaxiv.org/abs/2508.20225)).
- Regla operativa: después de cada llenado del bid, desplazar r hacia abajo en ξ·(impacto post-llenado medio). ξ se estima midiendo el markout (variación del mid 1 s, 5 s y 30 s después de los llenados propios). En R1 el markout de nuestras propias órdenes no existe, porque no cambian el mercado. Esta es una de las diferencias que el cruce de rankings debería detectar.

**(c) Escaleras multinivel.**
- N órdenes por lado a δ_k = δ_1 + (k−1)·g, con tamaños crecientes o constantes.
- Al ejecutarse un nivel se recoloca hacia fuera.
- Se aproxima a la forma cerrada de la "función de cotización" con tamaños ([Guéant 2017](https://arxiv.org/abs/1605.01862)). Hay un RL multinivel reciente ([arXiv 2608.18195](https://www.alphaxiv.org/abs/2608.18195)).
- Es la parte "grid" del tutorial de hftbacktest.

**R1 / R2 / R3:** el sesgo por alfa reduce la selección adversa *si la señal sobrevive* en el entorno. En R3 depende de que el simulador reproduzca la dinámica del desequilibrio y la del perp.

### 1.4 MM consciente de la posición en cola

**Teoría:**
- [Moallemi & Yuan, "A Model for Queue Position Valuation in a Limit Order Book"](https://drupalgsb-test.paas.cc.columbia.edu/sites/default/files-efs/pubfiles/25461/queue-value-2016.pdf) valoran una orden según su posición relativa en la cola, combinando un componente de información y uno de colas. En activos de tick grande, ese valor es del mismo orden que el spread.
- En BTCUSDT (tick ≈ 0,001 bp, cola en el mejor nivel de decenas de BTC) es la situación clásica de "tick grande en términos de cola": el valor de estar delante es precisamente lo que permite ganar algo.
- Base del modelo de colas: el modelo *queue-reactive* ([Huang, Lehalle & Rosenbaum 2015, arXiv 1312.0563](https://arxiv.org/abs/1312.0563)) y su extensión multidimensional con señal ([arXiv 2506.11843](https://www.alphaxiv.org/abs/2506.11843)).

**Regla implementable:**
1. Al colocar una orden, la cola por delante es Q_ahead = cantidad visible en ese nivel.
2. Los trades a ese precio restan de Q_ahead.
3. Las cancelaciones restan de Q_ahead con probabilidad p = f(Q_ahead)/(f(Q_ahead)+f(Q_behind)), con f(x) = x^n y n ∈ {1, 2, 3}. Es el "power probability queue model" de hftbacktest ([docs](https://hftbacktest.readthedocs.io/en/latest/tutorials/Probability%20Queue%20Models.html)).

**Política:**
- No cancelar ni recotizar órdenes con Q_ahead/Q_level < θ_q, para no perder la posición.
- Cancelar si el desequilibrio va en contra (1.5).
- Mantener órdenes "en reserva" en el 2.º o 3.er nivel para ganar antigüedad en la cola.

**Entradas:** L2 a 100 ms más trades. Con diffs de 100 ms no se distingue cancelación de trade intra-ventana más allá de los trades publicados. La posición en cola es una *estimación* y su error forma parte del experimento.

**R1 / R2 / R3:**
- Es la familia más sensible al entorno.
- R1 con llenado "al tocar" ignora la cola y sobrestima los llenados.
- R1/R2 con modelo de cola dependen del exponente n.
- En R3 la cola es endógena: otros quoters y HFT < 100 ms se adelantan. Además, la cantidad en el mejor nivel es justo la variable peor reproducida por el simulador (§3).

**Complejidad:** media–alta.

### 1.5 Cotización sesgada por microprecio y desequilibrio

**Microprecio:**
- [Stoikov, "The micro-price", *Quant. Finance* 18(12) 2018](https://ideas.repec.org/a/taf/quantf/v18y2018i12p1959-1966.html) define P_micro = m + g(I, s), con desequilibrio I = Q_b/(Q_b+Q_a). g se estima por cadena de Markov sobre (I discretizado, s).
- La aproximación simple es la mid ponderada: m + s·(I − ½).
- Con spread de 1 tick, la versión ponderada y la de Stoikov apenas se diferencian en nivel, pero el *signo* de I predice el siguiente movimiento del mid.

**Desequilibrio y selección adversa:**
- [Lehalle & Mounjid, "Limit order strategies with adverse selection risk and the role of the imbalance", arXiv 1610.00261](https://arxiv.org/abs/1610.00261) muestran que conviene cancelar la orden en el lado que el desequilibrio va a consumir.
- Bouchaud et al. documentan la predictibilidad del signo del flujo y del impacto ([*Trades, Quotes and Prices*, CUP 2018](https://www.cambridge.org/9781107156050)).
- Lehalle y Laruelle dan la visión práctica ([*Market Microstructure in Practice*, World Scientific](https://www.worldscientific.com/worldscibooks/10.1142/10739)).

**Reglas:**
- Precio de referencia r = P_micro (o m + β·s·(I−½)·k_I, con k_I calibrado sobre la variación del mid a 1 s).
- Retirar el ask si I > θ y el bid si I < 1−θ.
- Variante multinivel: I_L con la profundidad sumada de L niveles.

**Entradas:** L1/L2 a 100 ms. **Parámetros:** θ ∈ [0,6; 0,85], L ∈ {1, 5}, β.

**R1 / R2 / R3:**
- En R1 la cancelación por desequilibrio *reduce* llenados y parece peor si el modelo de llenado no tiene selección adversa.
- En R2 y R3 debería mejorar el markout.
- Es una buena estrategia "discriminante" para el cruce porque su valor depende justo de la selección adversa.

**Complejidad:** baja.

### 1.6 Variantes de control de inventario

- **Límite duro:** se apaga el lado cuando |q| ≥ Q.
- **Sesgo lineal:** c₂·q, como en GLFT.
- **Tamaño exponencial:** Δ·e^{−η q} por lado (η de Hummingbot).
- **Descarga activa:** orden taker si |q| ≥ Q_hard o si el inventario lleva más de t_max abierto.
- **Penalización por ejecución:** término φ ∫q² dt en Cartea–Jaimungal ([libro](https://www.cambridge.org/9781107091146)).

Con comisión taker de 10 bp, la descarga activa domina el coste en R2. Su papel en R3 depende del impacto endógeno del simulador.

### 1.7 Prácticas específicas de cripto

**(a) Cobertura spot–perp.**
- El MM spot se cubre con el perp USDⓈ-M, que es más líquido y lidera el precio.
- El inventario neto spot se cubre a ratio h ∈ [0, 1] en el perp, pagando comisión taker del perp.
- En el laboratorio solo hay trades/L1 del perp y la estrategia no puede operar el perp en R3. Por tanto la cobertura **no es implementable de forma comparable en los tres entornos**: solo puede usarse el perp como *señal*.

**(b) Lead-lag perp→spot como alfa.**
- α̂ = β_p·(r_perp(t−τ, t) − r_spot(t−τ, t)), con τ ∈ [0,2; 2] s.
- Se desplaza la cotización hacia el precio implícito por el perp.
- Es la principal fuente de selección adversa para un MM spot, porque los tomadores rápidos arbitran ese lead-lag.

**(c) Funding.**
- Afecta al coste de llevar la cobertura en el perp y, de forma indirecta, al sesgo de la base.
- Existe un modelo reciente de MM con funding estocástico acoplado al inventario ([arXiv 2605.06405](https://www.alphaxiv.org/abs/2605.06405)).
- Es irrelevante en horizontes inferiores a minutos salvo cerca de los cortes de 8 h.

**(d) Rebates y programas.** Ver la advertencia inicial. Los blogs de captura de rebates ([ejemplo](https://nikhilpadala-site.pages.dev/blog/rebate-capture-maker-taker)) solo son relevantes en futuros y en niveles altos.

**(e) Multi-venue.** Cotizar en un venue cubriendo en otro queda fuera del alcance (una sola fuente spot).

### 1.8 MM por aprendizaje profundo y por refuerzo (2023–2026)

**Base histórica:**
- [Spooner et al. 2018, arXiv 1804.04216](https://arxiv.org/abs/1804.04216): SARSA con estados de LOB y recompensa amortiguada.
- [Sadighian 2019, arXiv 1911.08647](https://arxiv.org/abs/1911.08647): DRL MM en cripto.
- [Gašperov et al. 2021, revisión, *Mathematics*](https://www.mdpi.com/2227-7390/9/21/2689).
- [mbt-gym, Jerome et al., arXiv 2209.07823 (ICAIF'23)](https://arxiv.org/abs/2209.07823): entornos vectorizados con forma cerrada AS/GLFT como referencia.
- [ABIDES-Gym, arXiv 2110.14771](https://arxiv.org/abs/2110.14771): entorno multiagente.
- [DRL desde LOB, arXiv 2305.15821](https://www.alphaxiv.org/abs/2305.15821).
- [DRL con LOB Hawkes, arXiv 2207.09951](https://www.alphaxiv.org/abs/2207.09951).

**2025–2026:**
- RL como control estocástico en LOB no estacionario ([arXiv 2509.12456](https://www.alphaxiv.org/abs/2509.12456)).
- Redes con estructura Hawkes (J.P. Morgan/Imperial, [arXiv 2610.16524](https://www.alphaxiv.org/abs/2610.16524)).
- RL adversarial robusto con Hawkes e impacto ([arXiv 2609.22785](https://www.alphaxiv.org/abs/2609.22785)).
- Estudio sobre funciones de pérdida y robustez ([arXiv 2611.09012](https://www.alphaxiv.org/abs/2611.09012)).
- MARL cooperativo ([arXiv 2610.26789](https://www.alphaxiv.org/abs/2610.26789)).
- Equilibrios entre MM competidores ([arXiv 2610.30891](https://www.alphaxiv.org/abs/2610.30891)).
- Rentabilidad frente al grado de información del mercado en un mercado de agentes ([arXiv 2606.05882](https://www.alphaxiv.org/abs/2606.05882)).

**Directamente relevantes para la tesis del TFG:**
- *LOB-Impact Benchmark* (Oxford/UCLA, [arXiv 2610.27100](https://www.alphaxiv.org/abs/2610.27100)) sostiene que, si un simulador valora mal el impacto, los agentes aprenden políticas óptimas solo dentro del simulador.
- La calibración del *impacto pasivo* de las órdenes límite con un propagador sensible a la cola ([arXiv 2610.38442](https://www.alphaxiv.org/abs/2610.38442)) es justo el canal por el que un MM altera R3 y no R1.
- Sobre libros poblados solo por agentes RL hay [arXiv 2609.31260](https://www.alphaxiv.org/abs/2609.31260).

**Conclusión práctica:** los resultados DRL se reportan casi siempre en simuladores propios (Hawkes, ABIDES, mbt-gym), con mejoras modestas sobre GLFT bien calibrado. Entrenar en R1 sobreajusta un modelo de llenado sin reacción. Entrenar en R3 cuesta ~15 min·núcleo por cada 6 h simuladas y aprendería artefactos del simulador. RL offline sobre los datos reales tiene el mismo problema contrafactual que R1: nuestras órdenes no cambian el log. **No se recomienda para el cruce principal.** Como mucho, una política pequeña (DQN sobre una rejilla de pares (δ_b, δ_a)) entrenada en R2 y evaluada sin cambios en R3 sirve como caso extremo de "estrategia sobreajustada al entorno".

---

## 2. Por qué el PnL debe diferir entre R1, R2 y R3 (mecanismos comunes)

1. **Modelo de llenado y cola.** R1 llena al tocar el precio o con cola optimista. R2 llena con cola más comisiones. R3 llena solo si un agente ejecuta realmente contra nuestra orden, compitiendo con otros quoters.
2. **Selección adversa.** En R1/R2 el markout de nuestros llenados es el markout medio de los trades reales a ese precio, que ya está sesgado en contra del maker. En R3 se añaden los HFT < 100 ms, que eligen *nuestras* órdenes desfasadas: el *latency arbitrage* sobre cotizaciones viejas.
3. **Impacto pasivo y reacción.** En R3 nuestras órdenes cambian el desequilibrio y el microprecio que ven los demás, y desplazan a otros quoters ([arXiv 2610.38442](https://www.alphaxiv.org/abs/2610.38442)). R3-sombra frente a R3 activo aísla este efecto. Para MM la diferencia debería ser grande cuando cotizamos en el toque y pequeña cuando cotizamos lejos.
4. **Comisión frente a spread.** El factor dominante en R2 (ver advertencia).

---

## 3. Debilidades del simulador v1.0 y cómo sesgan cada familia

| Debilidad (CONTEXT.md) | Familia afectada | Sentido del sesgo esperado en R3 |
|---|---|---|
| Libro casi vacío más allá de 1 bp | GLFT/AS con c₁ > 1 bp, escaleras | Nuestras órdenes son la única liquidez profunda, así que los barridos simulados las llenan más que en real. Llenados inflados con markout muy negativo: el resultado depende de qué domine. |
| Cantidad en el mejor nivel con dinámica distinta (la variable que más delata la sim en C2ST) | Consciente de cola (1.4), desequilibrio (1.5) | La estimación de Q_ahead y la señal I no se transfieren. Un cambio de ranking de estas estrategias puede ser **artefacto** y no un efecto real del entorno. |
| Co-movimiento spot–perp 0,11 (real 0,61) | Sesgo por lead-lag del perp (1.7b) | La señal pierde la mayor parte de su poder en R3: la estrategia cae en el ranking por fidelidad del simulador y no por impacto. |
| Spot ~2,65× más retrasado respecto al perp | Lead-lag perp | Es el efecto contrario: el retardo es mayor pero el co-movimiento menor. Un α̂ calibrado en datos reales tiene τ mal ajustado. Sesgo ambiguo, a marcar. |
| Quoters ≥ 100 ms, HFT < 100 ms | Todas las que cotizan en el toque | La selección adversa por latencia existe en R3 y no en R1. Es un efecto *deseado*, no un artefacto. |

---

## 4. Lista corta recomendada (4–6 variantes), con rejillas exactas

Comunes a todas:
- Tamaño Δ = 0,001 BTC.
- Recotización cada 100 ms solo si el precio objetivo cambia ≥ 1 tick o ha pasado t_refresh.
- f_m ∈ {0; 1; 10} bp como factor externo; taker 10 bp.
- σ con EWMA de retornos del mid a 1 s (vida media 5 min).
- A y κ ajustados cada 60 s sobre 30 min de trades, con δ en bp desde el mid.
- Métricas: PnL neto, número de llenados, markout a 1, 5 y 30 s, inventario medio |q|.

**Rango 1 — V3 "GLFT + microprecio/desequilibrio".** Es la más informativa para el cruce: su ventaja depende de la selección adversa, que R1 no tiene y R2/R3 sí.
- r = m + β·s·(I_L − ½)·k_I.
- GLFT alrededor de r.
- Retirar el lado contrario si I_L > θ o I_L < 1−θ.
- Rejilla: γ ∈ {0,05; 0,2; 1} (1/bp); Q ∈ {5; 20}; β ∈ {0; 1; 2}; θ ∈ {0,7; 0,85; 1,0 (sin filtro)}; L ∈ {1; 5}.
- 108 combinaciones; muestrear 24 con un diseño latino si R3 no da para más.
- **Sesgada** por la dinámica del mejor nivel (C2ST).

**Rango 2 — V2 "GLFT inventario puro" (línea base).**
- Fórmulas §1.2, un nivel por lado.
- Rejilla: γ ∈ {0,02; 0,1; 0,5; 2}; Q ∈ {3; 10; 30}; t_refresh ∈ {0,1; 1} s.
- 24 combinaciones.
- **Sesgada** por el libro vacío más allá de 1 bp cuando c₁+c₂/2 > 1 bp (valores bajos de γ).

**Rango 3 — V1 "Toque simétrico con límite de inventario" (ingenua).**
- Bid = mejor bid y ask = mejor ask, un lote cada uno; apagar el lado si |q| ≥ Q.
- Opcional: descarga taker si |q| ≥ 2Q.
- Rejilla: Q ∈ {1; 3; 10}; t_refresh ∈ {0,1; 1; 5} s; descarga ∈ {no; sí}.
- 18 combinaciones.
- Es la que más debería caer de R1 a R3 (cola y latencia).
- **Sesgada** por la dinámica del mejor nivel.

**Rango 4 — V4 "GLFT + sesgo lead-lag del perp".**
- r = m + β_p·(r_perp − r_spot)_{τ}·m, más GLFT.
- Retirar el lado expuesto si |r_perp − r_spot| > κ_p bp.
- Rejilla: τ ∈ {0,2; 0,5; 2} s; β_p ∈ {0; 0,5; 1}; κ_p ∈ {0,5; 2; ∞} bp; γ = 0,2; Q = 10.
- 27 combinaciones.
- **Muy sesgada** por el co-movimiento de 0,11 y el retardo de ×2,65. Usarla como *control negativo*: si sube o baja en R3, se sabe por qué. Interpretarla siempre junto a R3-sombra.

**Rango 5 — V6 "Escalera multinivel GLFT".**
- N niveles por lado en δ_k = δ_GLFT + (k−1)·g; tamaño Δ por nivel.
- Rejilla: N ∈ {3; 5}; g ∈ {0,5; 1; 2} bp; γ ∈ {0,1; 0,5}; Q ∈ {10; 30}.
- 24 combinaciones.
- **Muy sesgada** por el libro vacío más allá de 1 bp. Es el mejor detector de ese defecto: comparar llenados por nivel k entre R2 y R3.

**Rango 6 (opcional) — V5 "Mantener posición en cola".**
- Unirse al toque. No cancelar si Q_ahead/Q_level < θ_q; cancelar si I desfavorable (θ = 0,8).
- Modelo de cola en R1/R2: potencia n.
- Rejilla: θ_q ∈ {0,2; 0,5; 1,0}; n ∈ {1; 2; 3} (solo afecta a R1/R2, R3 es endógeno); Q ∈ {3; 10}.
- 18 combinaciones.
- **La más sesgada** por la dinámica del mejor nivel. Solo incluirla si se reporta por separado.

**Descartadas para el cruce:** DRL y RL offline (coste, sobreajuste al entorno, falta de contrafactual), cobertura activa en el perp (no se puede ejecutar en R3) y AS con horizonte T (efecto artificial del reloj).

**Prioridad con 6 núcleos.** Las rejillas suman unas 120–230 corridas. Una corrida de R3 de 6 h cuesta 15 min·núcleo, así que 200 corridas son unas 8–9 h de reloj. Si hay que recortar: V1–V4 completas (unas 90 corridas tras muestrear V3) y V5/V6 reducidas a 6 combinaciones cada una.
