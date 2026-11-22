# 02 — Señales direccionales / taker y algoritmos de ejecución (estado del arte hasta nov. 2026)

Ámbito: estrategias que **cruzan el spread** (taker) con horizonte de 100 ms a unos minutos, y algoritmos de ejecución de órdenes grandes. Todo se filtra por lo que se puede observar en nuestros datos (L2 diffs 100 ms + snapshots + trades spot con lado agresor; trades/L1 del perp), y por cómo debería cambiar el ranking entre R1 (ingenuo), R2 (costes + impacto calibrado) y R3 (ABM). Lo que no he podido comprobar en la fuente está marcado como *(no verificado)*.

---

## 0. La aritmética que lo condiciona todo

- **BTCUSDT spot es un activo de tick extremadamente grande.** Con tick 0,01 USDT y precio ~10⁵ USDT, el spread casi siempre es de 1 tick ≈ 0,001 bp. Así que el coste de cruzar el spread es prácticamente nulo y **el coste real es la comisión**: 10 bp por lado, **20 bp por ida y vuelta**. En los benchmarks DL (FI-2010, LOBSTER) el coste dominante es el spread; aquí es la comisión, y eso invalida casi toda la "rentabilidad" publicada a horizontes de segundos.
- **Escala de movimientos (orden de magnitud, a validar con nuestros datos):** la desviación típica del mid de BTC es ≈1–2 bp a 1 s, ≈5–10 bp a 1 min y ≈15–25 bp a 5 min. Para una señal con correlación predictiva ρ, la ganancia bruta esperada por operación es aproximadamente ρ·σ_h·√(2/π) en el sentido de la señal. Con ρ≈0,05–0,15 (lo típico para OFI/imbalance a segundos) salen **0,1–1 bp brutos**. Condicionando a la cola de la señal (top 1 %) se llega como mucho a 2–5 bp.
- **Consecuencia:** con comisiones del 10 bp, **toda estrategia direccional taker es negativa en R2 y R3**. La única pregunta útil es *cuánto* pierde y si el orden de pérdidas se mantiene entre entornos. Para que alguna sea "no trivialmente negativa" hacen falta:
  - (a) una comisión de nivel VIP o de market maker. El calendario de Binance va de 10 bp (VIP 0; 7,5 bp con BNB) a ~1–2 bp en los niveles altos *(cifras aproximadas)* ([Binance fee schedule](https://www.binance.com/en/fee/schedule));
  - (b) entrada maker (limit en el mejor nivel) con salida taker o maker, que con 10 bp maker no ahorra comisión pero sí cambia la selección adversa;
  - (c) horizontes de minutos con umbrales altos (pocas operaciones de ganancia esperada grande).
- **Recomendación de diseño:** barrer la comisión en {10; 5; 2; 1; 0} bp por lado en R1/R2/R3. El ranking a 0 bp mide la calidad pura de la señal; el ranking a 10 bp mide sobre todo la *frecuencia de trading* (más operaciones, más pérdida). Son dos cruces de rankings distintos, y conviene reportar ambos.
- **Las estrategias de ejecución son la familia más limpia para el experimento.** El objetivo (implementation shortfall respecto al precio de llegada) paga la misma comisión con cualquier variante, porque se ejecuta siempre la misma cantidad. Las diferencias entre variantes son *exactamente* impacto y timing, que es lo que diferencia R1, R2 y R3.

---

## 1. Imbalance del libro (L1 y multinivel) y microprecio

**Definiciones.**
- L1: `I1 = (Qb1 − Qa1)/(Qb1 + Qa1)`.
- Multinivel con pesos: `I_k = Σ_{i≤k} w_i(Qb_i − Qa_i) / Σ w_i(Qb_i + Qa_i)`, con w_i ∝ 1/i o ∝ e^{−λ·dist_bp}.
- Microprecio de Stoikov: `P_micro = mid + g(I, spread)`, donde g se estima como el límite de los cambios de mid esperados en una cadena de Markov sobre (imbalance discretizado, spread). Su versión ingenua es el weighted mid `(Pa·Qb + Pb·Qa)/(Qb+Qa)` ([Stoikov 2018, QF](https://ideas.repec.org/a/taf/quantf/v18y2018i12p1959-1966.html); [slides Gatheral60](https://www.ma.imperial.ac.uk/~ajacquie/Gatheral60/Slides/Gatheral60%20-%20Stoikov.pdf)).

**Evidencia.**
- El queue imbalance es un buen predictor del siguiente movimiento de mid, sobre todo en activos de tick grande ([Gould & Bonart 2016](https://arxiv.org/abs/1512.03492)). Lo mismo concluye el benchmark DeepLOB por tamaño de tick: los activos de tick grande son los más predecibles ([Briola et al. 2024](https://arxiv.org/abs/2403.09267)). BTCUSDT spot es un caso extremo de tick grande, así que **el I1 debería ser la señal más fuerte que tenemos**.
- En el perp de Binance, a 1 s, el L1 imbalance es la primera feature por SHAP en BTC y en otros cuatro criptoactivos. Su efecto es monótono y cóncavo en los extremos, a 3 s de horizonte. Aun así, el backtest taker en BTC **no es significativo** frente a buy & hold (t = −0,67) ([Bieganowski & Ślepaczuk 2026](https://arxiv.org/abs/2602.00776)).
- Con datos de Bybit a 100 ms, 5 niveles y 100 ms de horizonte, la accuracy binaria es ≈0,52–0,53. Mejora a 0,65 a 500 ms–1 s con 40 niveles, y XGBoost/logística empatan con DeepLOB ([Wang 2025](https://arxiv.org/abs/2506.05764)).

**Regla taker.**
- Entrada: si `I1 > θ` (o `P_micro − mid > κ·tick`) y el spread es de 1 tick, comprar a mercado; simétrico para vender.
- Salida: tras un tiempo fijo `H`, o cuando `I1` cambia de signo.

**Parrilla.** θ ∈ {0,6; 0,7; 0,8; 0,9}; H ∈ {0,5; 1; 2; 5; 10} s; niveles k ∈ {1, 3, 5, 10}; λ ∈ {0,5; 1; 2} por bp.

**Edge bruto esperado.** Muy por debajo de 1 bp por operación. Con tick de 0,001 bp, el "salto de mid" que predice el I1 es de 1 tick, es decir **una ganancia esencialmente nula** salvo que el imbalance anticipe un barrido de varios bp. Es la señal más predictiva y la menos monetizable: un ejemplo de manual de que la accuracy no equivale a PnL.

**R1, R2, R3.**
- R1: rentable en bruto con H corto (se cobra el tick predicho y no hay impacto).
- R2: hundida por la comisión.
- R3: **sesgada**. La dinámica de la cantidad en el mejor nivel es justo lo que peor reproduce la sim, y el libro casi vacío más allá de 1 bp hace que el I_k multinivel con k > 1 sea degenerado (sale ≈ ±1 o indefinido). Recomiendo **no usar I_k con k > 1 en el cruce**, o normalizarlo por bandas en bp para que en R3 sea comparable.

---

## 2. Order Flow Imbalance (CKS), MLOFI, OFI integrado y deep OFI

**Definición CKS.** Por cada actualización del mejor nivel:

`e_n = 1{Pb_n ≥ Pb_{n−1}}·Qb_n − 1{Pb_n ≤ Pb_{n−1}}·Qb_{n−1} − 1{Pa_n ≤ Pa_{n−1}}·Qa_n + 1{Pa_n ≥ Pa_{n−1}}·Qa_{n−1}`

Se agrega `OFI_t = Σ e_n` en ventanas Δ. El cambio de mid es aproximadamente lineal en OFI/profundidad, con R² contemporáneo alto ([Cont, Kukanov & Stoikov 2014](https://arxiv.org/abs/1011.6402)).

**Extensiones.**
- MLOFI: el vector de OFI por nivel 1..M, que mejora el ajuste al añadir niveles ([Xu, Gould & Howison 2019](https://arxiv.org/abs/1907.06230)).
- OFI integrado: la primera componente principal de los OFI multinivel normalizados. Explica mejor el impacto, y los OFI rezagados aportan poca predicción fuera de muestra ([Cont, Cucuringu & Zhang 2023](https://arxiv.org/abs/2112.13213)).
- **Deep OFI**: redes simples (MLP/LSTM) sobre OFI multinivel *estacionario* superan a las mismas redes sobre el estado bruto del libro. La "estructura temporal del alpha" alcanza su máximo hacia ~2 cambios de mid y luego decae ([Kolm, Turiel & Westray 2023, Math. Finance](https://papers.ssrn.com/abstract=3900141)).
- Generalized OFI ([Su et al. 2021](https://arxiv.org/abs/2112.02947)) y la predicción del propio OFI ([Anantha & Jain 2024](https://arxiv.org/abs/2408.03594)).

**Observabilidad.** Nuestros L2 diffs a 100 ms agregan los eventos dentro de cada intervalo. El OFI calculado entre snapshots consecutivos a 100 ms es un OFI "neto", que pierde las cancelaciones y reposiciones intra-intervalo. Es válido (CKS lo usa con snapshots), pero más ruidoso.

**Regla.** Entrada: `z = OFI_Δ / σ(OFI_Δ)`; si `z > z*`, comprar; salida a H.

**Parrilla.** Δ ∈ {0,1; 0,5; 1; 5; 10} s; z* ∈ {1,5; 2; 3; 4}; H ∈ {1; 5; 10; 30; 60} s; niveles M ∈ {1, 5, 10} (M > 1 solo en R1 y R2).

**Edge bruto.** El OFI *contemporáneo* explica mucho, pero el *predictivo* es pequeño. A H de 1–10 s cabe esperar 0,2–1,5 bp condicionados a |z| > 3. Neto a 10 bp, de −18 a −19 bp por ida y vuelta.

**R1, R2, R3.** En R1 el OFI predictivo puede parecer bueno si hay fuga de información (si el OFI de la ventana se solapa con el retorno objetivo). Hay que vigilar la alineación temporal a 100 ms. En R3, el OFI de la sim depende de cómo reponen los quoters de 100 ms, de modo que la relación OFI–precio puede ser mucho más fuerte (libro fino: poco OFI mueve mucho) o más débil. **Bias probable: el impacto por unidad de OFI es mayor en R3** por la escasa profundidad.

---

## 3. Flujo de trades y toxicidad (trade imbalance, VPIN)

**Definiciones.**
- Trade imbalance firmado: `TI_Δ = (V_buy − V_sell)/(V_buy + V_sell)` en ventana Δ. Binance da el lado agresor (`isBuyerMaker`), así que la clasificación es exacta y no hace falta Lee-Ready ni BVC.
- VPIN: se divide el volumen en cubos de tamaño V y se calcula `VPIN = Σ_{últimos n cubos} |V_buy − V_sell| / (n·V)` ([Easley, López de Prado & O'Hara 2012, RFS](https://papers.ssrn.com/abstract=1695596); [flash crash](https://papers.ssrn.com/abstract=1695041)).
- En cripto, Roll spread y VPIN conservan poder predictivo de la dinámica de precios en 2021–2023 ([Easley, O'Hara, Yang & Zhang 2024](https://stoye.economics.cornell.edu/docs/Easley_ssrn-4814346.pdf)). Hay segmentación de flujo tóxico entre exchanges en blogs de practicantes ([The Microstructure Lab](https://themicrostructurelab.substack.com/p/toxic-flow-segmentation-measuring)).
- Desviación del VWAP de compras y ventas respecto al mid: es la tercera familia por importancia en el perp de Binance y muestra reversión tras presión transitoria ([Bieganowski & Ślepaczuk 2026](https://arxiv.org/abs/2602.00776)).

**Uso.** VPIN no es una señal direccional, sino un **filtro de régimen**: con VPIN alto hay mayor volatilidad y selección adversa. Como estrategia taker, hay dos opciones:
- *momentum de flujo*: seguir TI cuando VPIN > p80;
- *reversión*: ir contra TI cuando VPIN < p50 y la desviación VWAP–mid es extrema.

**Parrilla.** Δ ∈ {1; 5; 30} s; V (cubo) ∈ {1/50, 1/200} del volumen diario; n ∈ {20, 50}; percentil del filtro ∈ {50, 80, 95}; H ∈ {10; 30; 60; 300} s.

**Edge bruto.** 1–4 bp en la cola, a horizontes de 30 s–5 min. Es el más plausible para acercarse a −10 bp netos.

**R3.** Los agentes HFT de < 100 ms y los quoters determinan si el flujo agresor es persistente (metaórdenes troceadas). Si la sim no tiene metaórdenes con memoria larga, el TI predictivo *desaparece* en R3. **Ranking esperado: alto en R1 y R2, bajo en R3.**

---

## 4. Señales basadas en procesos de Hawkes

**Definición.** Intensidades bivariantes de compras y ventas agresivas: `λ_b(t) = μ_b + Σ φ_bb(t−t_i^b) + Σ φ_bs(t−t_j^s)`, con núcleos exponenciales o de ley de potencias ([Bacry, Mastromatteo & Muzy 2015](https://arxiv.org/abs/1502.04592)). El volumen y el estado del libro modulan la excitación ([Rambaldi, Bacry & Lillo 2017](https://arxiv.org/abs/1602.07663); Hawkes dependiente del estado, [Morariu-Patrichi & Pakkanen 2018](https://arxiv.org/abs/1809.08060)). En 2026, los Hawkes aparecen sobre todo en market making ([Hawkes-structured RL, JPM/Imperial](https://www.alphaxiv.org/abs/2610.16524); [colocación óptima bajo Hawkes dependiente del estado](https://www.alphaxiv.org/abs/2610.37324)) más que en señales taker.

**Señal.** `S = (λ_b − λ_s)/(λ_b + λ_s)` con parámetros ajustados en una ventana móvil. Es esencialmente un TI con memoria ponderada óptimamente.

**Regla.** Comprar si S > s* y `λ_b + λ_s` > p90 (ráfaga).

**Parrilla.** Escala del núcleo β⁻¹ ∈ {0,5; 2; 10; 60} s; s* ∈ {0,3; 0,5; 0,7}; H ∈ {5; 30; 120} s; reestimación cada {15, 60} min.

**Edge.** Similar al TI (1–3 bp en cola). Añade valor sobre todo en *timing* de ejecución.

**R3.** Muy dependiente de que la sim genere autoexcitación. Si los HFT simulados son Poisson, la señal es plana en R3. Coste de cómputo bajo.

---

## 5. Cross-asset y lead-lag (perp→spot, entre exchanges, basis, funding)

**Evidencia.**
- En BTC los futuros dominan la información: el perp de Binance mueve unas 8 veces el volumen de spot ([comentario de mercado](https://www.mexc.com/news/660610)).
- CME lidera al spot con information share de ~0,55 y retardos de milisegundos ([Plazuelo Pascual et al. 2025](https://arxiv.org/abs/2506.08718)).
- Hay fragmentación y cross-impact entre venues de Bitcoin ([Albers, Cucuringu, Howison & Shestopaloff 2021](https://arxiv.org/abs/2108.09750)). Binance lidera a Hyperliquid en perps con rejilla de 5 s ([preprint 2026](https://www.researchsquare.com/article/rs-10147582)).
- Impacto y selección adversa en perps (Hyperliquid) ([2026](https://www.alphaxiv.org/abs/2606.15715)).
- No encontré un estudio publicado que mida perp Binance → spot Binance a resolución sub-segundo. Nuestros datos permiten medirlo por primera vez, y es un resultado en sí mismo.

**Estimador.** Hayashi–Yoshida para la covarianza asíncrona ([Hayashi & Yoshida 2005, Bernoulli](https://doi.org/10.3150/bj/1116340299)). El lag óptimo es el argmax de la correlación HY desplazada ([Hoffmann, Rosenbaum & Yoshida 2013](https://arxiv.org/abs/1303.4871)). Ejemplo reciente tick a tick en futuros chinos: [Lu et al. 2025](https://arxiv.org/abs/2501.03171).

**Señales.**
1. *Catch-up perp→spot*: `g_t = r_perp(t−Δ, t) − β·r_spot(t−Δ, t)`. Si `g > k·σ_g`, comprar spot y salir a H o cuando g < 0.
2. *Basis*: `b = (P_perp − P_spot)/P_spot`. Si `b − EMA_τ(b) > c`, comprar spot (convergencia). Con horizonte de minutos.
3. *Funding*: en los minutos previos al cobro (cada 8 h) el perp tiende a ajustarse. Es una señal de baja frecuencia, solo como filtro.

**Parrilla.** Δ ∈ {0,1; 0,3; 1; 3} s; k ∈ {2; 3; 5}; H ∈ {0,5; 1; 3; 10} s; β estimado por HY en ventana de {1, 6} h; τ ∈ {1; 5; 30} min; c ∈ {1; 2; 4} bp.

**Edge bruto.** Con co-movimiento real a 100 ms de 0,61, el lead-lag es probablemente de **cientos de ms** y la ganancia por evento grande (perp ±5 bp en 1 s) es de 1–3 bp en spot. Es la señal con mayor edge bruto por operación a segundos. Aun así queda por debajo de 20 bp por ida y vuelta, y solo se acerca a ser viable con comisión ≤ 1–2 bp.

**R3: el sesgo más grave del simulador.**
- La sim tiene co-movimiento de 0,11 (frente a 0,61 real) y un retardo del spot 2,65 veces mayor. Hay dos efectos opuestos: (i) menos transmisión, de modo que el gap g predice menos; (ii) un retardo más largo, que deja más tiempo para entrar a ≥ 100 ms.
- Nuestra latencia mínima es de 100 ms, y en el real el ajuste probablemente ocurre en < 100 ms (los HFT reales llegan antes). Por eso **en R1 y R2 la señal está parcialmente "comida" y en R3 parece explotable**. Es la estrategia con mayor probabilidad de *subir* en el ranking de R3 por un artefacto. Hay que reportarla aparte y usar R3-sombra para separar la fidelidad de la dinámica de la del impacto.

---

## 6. Momentum y reversión del mid a corto plazo

**Evidencia.**
- A 15 min, la reversión direccional es mucho más fuerte y generalizada en cripto que en acciones ([2026](https://www.alphaxiv.org/abs/2608.21888), solo abstract).
- Hay ráfagas periódicas en los minutos 1, 5 y 15 en los perps de Binance que predicen retornos ([Quarter-Hour Effect 2026](https://www.alphaxiv.org/abs/2607.09426), solo abstract).
- La asimetría volatilidad–tendencia se ha medido a resolución de minuto ([2026](https://www.alphaxiv.org/abs/2611.04533)).

**Señales.** `r_L = log(mid_t/mid_{t−L})`. Momentum: comprar si r_L > m·σ_L. Reversión: vender si r_L > m·σ_L, con H ≥ L. Variante condicionada: reversión solo si el movimiento no vino acompañado de TI ni OFI (movimiento "sin flujo", por liquidez), y momentum si vino con flujo.

**Parrilla.** L ∈ {1; 10; 60; 300; 900} s; m ∈ {2; 3; 4}; H ∈ {L/2, L, 2L}; condición de flujo |TI| ⋛ {0,3; 0,6}.

**Edge.** La reversión a 5–15 min puede dar 3–8 bp brutos en la cola. Es la única familia con escala comparable a la comisión, y la de **menor frecuencia**, así que es la mejor candidata a "no trivialmente negativa" a 10 bp.

**R3.** La reversión tras un barrido depende de la resiliencia del libro. Con libro vacío más allá de 1 bp, los barridos en la sim mueven el precio mucho y la reposición de los quoters determina la reversión. Es probable que **la reversión esté exagerada en R3** (sobrerreacción mecánica y reposición). Ranking esperado: sube en R3.

---

## 7. Toma de liquidez cuando se agota la cola

**Idea.** Si la cola del ask L1 cae por debajo de una fracción del máximo reciente (o de un umbral absoluto) y hay flujo comprador, el ask "va a caer" (el mid sube un tick). Se compra lo que queda antes de que desaparezca. Relacionado con el queue-reactive model y con [Lehalle & Mounjid 2017](https://arxiv.org/abs/1610.00261) (latencia y selección adversa).

**Regla.** Si `Qa1 < q*·mediana(Qa1, 10 s)` y TI_1s > 0, comprar a mercado. Salir a H o tras un movimiento de mid de +n ticks.

**Parrilla.** q* ∈ {0,05; 0,1; 0,2}; H ∈ {0,2; 0,5; 1; 2} s; n ∈ {1; 5; 50} ticks.

**Edge.** Con tick de 0,001 bp, ganar "un tick" no vale nada. Solo tiene sentido si el agotamiento precede a un barrido multinivel (n grande). Sin datos sub-100 ms, **llegamos tarde a la carrera**: en el real la gana quien está a microsegundos.

**R3.** Los HFT simulados de < 100 ms compiten por lo mismo. Esto penaliza en R3, pero la dinámica de la cantidad en L1 es la variable *peor* calibrada de la sim. **Es la estrategia con el ranking R3 menos fiable. Recomiendo incluirla solo como control negativo.**

---

## 8. Predictores deep learning sobre el LOB

**Estado del arte.**
- *Clásicos*: DeepLOB, con CNN, Inception y LSTM ([Zhang, Zohren & Roberts 2019](https://arxiv.org/abs/1808.03668)), y TransLOB ([Wallbridge 2020](https://arxiv.org/abs/2003.00130)). Universalidad de features: [Sirignano & Cont 2019](https://arxiv.org/abs/1803.06917). Predictibilidad real: [Lucchese, Pakkanen & Veraart 2024](https://arxiv.org/abs/2211.13777).
- *Benchmarks*:
  - **LOBCAST**: 15 modelos sobre FI-2010 y LOBSTER; el rendimiento se desploma fuera de FI-2010 y la robustez es baja ([Prata et al. 2024](https://arxiv.org/abs/2308.01915)).
  - **LOBFrame**: la predictibilidad depende del tamaño de tick, y el F1 alto no implica operaciones correctas. La probabilidad de "transacción completa correcta" p_T se queda en 0,04–0,15 ([Briola et al. 2024](https://arxiv.org/abs/2403.09267)).
  - **LOBench**: representaciones del LOB ([2025](https://arxiv.org/abs/2505.02139)).
  - **LOB-Bench**: para modelos generativos ([Nagy et al. 2025](https://arxiv.org/abs/2502.09172)).
- **TLOB (2025)**: transformer de atención dual, y MLPLOB, un MLP simple que ya supera el estado del arte. En BTC (2023) obtiene F1 de 74,7 a h=10 y de 41,5 a h=100. Los autores documentan un descenso de la predictibilidad en el tiempo (−6,7 F1 en INTC entre 2012 y 2015). Al fijar el umbral de etiqueta en el spread medio, el rendimiento cae, y admiten que el modelo no está maduro para trading ([Berti & Kasneci 2025](https://arxiv.org/abs/2502.15757)).
- 2026: transformers compactos de baja latencia ([ETH 2026](https://www.alphaxiv.org/abs/2610.02917)), una frontera inferencia–cómputo sobre FI-2010 ([2026](https://www.alphaxiv.org/abs/2606.25986)), difusión heavy-tailed ([StochLOB](https://www.alphaxiv.org/abs/2610.21081)), incertidumbre ([UQ-LOB](https://www.alphaxiv.org/abs/2609.31491)) y tensores ([TensorLOB](https://www.alphaxiv.org/abs/2611.02866)). Todo ello solo revisado por abstract.
- *Modelos fundacionales del LOB* (2025–2026): son generativos y autorregresivos sobre mensajes. Su uso principal es como **simulador**, no como señal: interpretabilidad de un modelo state-space ([Oxford 2026](https://www.alphaxiv.org/abs/2610.28753)), un estudio controlado sobre qué aprenden ([JPM 2026](https://www.alphaxiv.org/abs/2610.20104)) y el **LOB-Impact Benchmark**, que muestra que los generadores a menudo valoran mal el impacto ([2026](https://www.alphaxiv.org/abs/2610.27100)). Esto es relevante para R3 como comparación metodológica.
- *Cripto con costes*:
  - En BTC horario con ML walk-forward, el rendimiento neto de costes es frágil ([Varsovia 2026](https://www.alphaxiv.org/abs/2606.00060)).
  - En Bybit a 100 ms, los modelos simples igualan a DeepLOB ([Wang 2025](https://arxiv.org/abs/2506.05764)).
  - En el perp de Binance, el taker en BTC no es significativo y el maker tampoco ([Bieganowski & Ślepaczuk 2026](https://arxiv.org/abs/2602.00776)).
  - En un experimento real en el perp BTC de Binance se estudia el compromiso entre probabilidad de fill y retorno post-fill ([Market Maker's Dilemma 2025](https://arxiv.org/abs/2502.18625)).

**Veredicto.** **No hay evidencia pública de que un predictor DL de LOB sobreviva a una comisión taker de 10 bp a horizontes de segundos.** Lo que se gana sobre una logística o un GBDT con features OFI/imbalance/TI es de 1–2 puntos de accuracy, lo que se traduce en fracciones de bp.

**Regla y parrilla (si se incluye).** Un GBDT o MLPLOB sobre [I1, I_k(bp), OFI_Δ, TI_Δ, gap perp, r_L], con objetivo de regresión del retorno a H (estilo Kolm) y umbral de entrada en el percentil {99; 99,9} de |ŷ|. H ∈ {1; 10; 60} s. Entrenamiento: 21 sep–24 oct; validación: 25 oct–7 nov; no tocar el periodo sellado.

**R3.** Hay riesgo de *covariate shift*: el modelo, entrenado con datos reales, verá en R3 un libro con otra distribución (sobre todo L1 y profundidad). Su rendimiento en R3 mide sobre todo la fidelidad de la sim, no la estrategia. R3-sombra es imprescindible.

---

## 9. Algoritmos de ejecución de órdenes grandes

**Modelos.**
- **Almgren–Chriss**: impacto temporal lineal η, permanente γ y aversión al riesgo λ. La trayectoria es `x(t) = X·sinh(κ(T−t))/sinh(κT)` con `κ = √(λσ²/η)` ([Almgren & Chriss 2000, J. Risk](https://doi.org/10.21314/JOR.2001.041)).
- **Obizhaeva–Wang**: libro con resiliencia ρ. La solución óptima es un bloque inicial, un flujo continuo y un bloque final ([Obizhaeva & Wang 2013](https://papers.ssrn.com/abstract=686168)).
- Propagador transitorio (Gatheral, Bouchaud), en la línea del libro de [Cartea, Jaimungal & Penalva](https://www.cambridge.org/core/books/algorithmic-and-highfrequency-trading/).
- Ejecución con señales: incorporar el imbalance o el alpha al calendario ([Cartea, Donnelly & Jaimungal 2018](https://papers.ssrn.com/abstract=2668277); [Lehalle & Neuman 2019](https://arxiv.org/abs/1704.00847)).
- Industriales: **TWAP**, **VWAP** (perfil de volumen intradía), **POV** (participar un α del volumen observado) e **IS / arrival price** (front-loaded según urgencia).

**RL de ejecución 2024–2026.**
- **RL-Exec**, con PPO sobre replays de BTC-USD con impacto transitorio inyectado, fees y latencia. Supera a TWAP en +2,3 bp a 30 min, +7,6 bp a 60 min y +23 bp a 120 min. El signo se mantiene si se escalan el impacto y la vida media ×½ y ×2. Ojo: el VWAP es un proxy de libro, no compara con AC ni POV calibrados y usa un solo mes de test ([Duflot & Robineau 2025](https://arxiv.org/abs/2511.07434)).
- RL con órdenes market y limit ([ETH 2025](https://arxiv.org/abs/2507.06345)), RL en modelos queue-reactive ([2025](https://arxiv.org/abs/2511.15262)) y RL entrenado en simulador de mercado ([2025](https://arxiv.org/abs/2510.22206)).
- MoE para ejecución en cripto, que documenta la alta varianza entre semillas ([2026](https://www.alphaxiv.org/abs/2610.03369)). Agentes RL de ejecución que aprenden resultados supracompetitivos o colusorios cuando comparten mercado ([2026a](https://www.alphaxiv.org/abs/2605.20348), [2026b](https://www.alphaxiv.org/abs/2610.00619)), lo cual es directamente relevante para un ABM.
- Calibración de impacto pasivo con un propagador sensible a la cola ([2026](https://www.alphaxiv.org/abs/2610.38442)).

**Métrica.** IS = (VWAP de ejecución − mid de llegada)/mid en bp, con signo, más fees y la penalización por el residuo no ejecutado. Se calculan la media, la desviación y el CVaR al 95 %.

**Parrilla común.**
- Tamaño Q ∈ {0,1 %; 0,5 %; 2 %} del volumen spot medio en T.
- T ∈ {5; 30; 120} min; lado compra o venta.
- Inicio en 20 instantes aleatorios por día, agregados por día como en RL-Exec.
- Variantes:
  - TWAP con slices cada {1; 10} s;
  - POV con α ∈ {2; 5; 10; 20} %;
  - AC con λ en una rejilla tal que κT ∈ {0,5; 2; 5}, con η y σ calibrados en R2;
  - OW con resiliencia de {5; 30; 120} s;
  - "TWAP + señal": adelantar o retrasar cada slice ±50 % según el signo de I1 u OFI ([Cartea et al.](https://papers.ssrn.com/abstract=2668277));
  - pasivo-primero: limit en el mejor nivel durante τ ∈ {1; 5} s y luego market.

**Diferencias de ranking (lo más interesante para el TFG).**
- **R1 (impacto cero):** todas las variantes empatan salvo por ruido de timing. El agresivo (bloque inicial) parece óptimo porque minimiza el riesgo de precio. El ranking de R1 es casi aleatorio, lo que da una Spearman baja con R2 por construcción. Conviene esperarlo y explicarlo.
- **R2 (impacto calibrado):** ordena según el modelo de impacto elegido (AC lineal frente a raíz cuadrada frente a propagador). El ranking es endógeno al supuesto, *circular*.
- **R3:** el impacto emerge, pero el libro casi vacío más allá de 1 bp hace que cualquier slice mayor que la cola L1 barra varios bp. **La sim sobrepenaliza la agresividad y favorece POV bajo, TWAP fino y el pasivo-primero.** Si en R3 el pasivo-primero domina con claridad, puede ser un artefacto de cuánto reponen los quoters. La dinámica de L1 está mal calibrada.

---

## 10. Tabla resumen

| Familia | Horizonte | Bruto/op. (bp, estimado) | Neto a 10 bp | Necesita fee bajo o maker | Dirección probable R1→R3 |
|---|---|---|---|---|---|
| L1 imbalance / microprecio | 0,5–10 s | < 0,5 | ≈ −19,5 | sí (≤ 0,5 bp) | baja (L1 mal calibrado) |
| OFI / MLOFI / OFI integrado | 1–60 s | 0,2–1,5 | ≈ −19 | sí (≤ 1 bp) | incierta (impacto/OFI mayor en sim) |
| TI / VPIN (filtro) | 30 s–5 min | 1–4 | ≈ −17 | sí (≤ 2 bp) | baja (sin metaórdenes) |
| Hawkes | 5 s–2 min | 1–3 | ≈ −18 | sí | depende de autoexcitación |
| Perp→spot catch-up | 0,5–10 s | 1–3 | ≈ −18 | sí (≤ 1–2 bp) | **sube (artefacto de lag)** |
| Basis | 1–30 min | 1–3 | ≈ −18 | sí | sube (perp exógeno) |
| Reversión 5–15 min | 5–30 min | 3–8 | −12 a −17 | parcial (≤ 4 bp) | **sube (resiliencia)** |
| Agotamiento de cola | 0,2–2 s | ≈ 0 | ≈ −20 | — | no fiable (control negativo) |
| DL/GBDT sobre features | 1–60 s | 0,5–2 | ≈ −18 | sí | baja (covariate shift) |
| Ejecución (IS) | 5–120 min | n/a; diferencias 1–25 bp entre variantes | fee común | no | agresivo penalizado en R3 |

---

## 11. Lista priorizada (8 variantes implementables)

Orden por utilidad para el cruce de rankings, no por rentabilidad esperada, porque ninguna es rentable a 10 bp.

1. **Familia de ejecución IS: TWAP, POV(α), AC(κT), "TWAP + señal I1".** Parrilla de §9. El fee se cancela y la diferencia entre entornos es puro impacto: es la mejor familia para responder a la pregunta del TFG. **Bias:** el libro vacío más allá de 1 bp sobrepenaliza AC agresivo y los bloques OW en R3; el pasivo-primero depende de la reposición de L1, que está mal calibrada.
2. **Reversión condicionada a ausencia de flujo.** L ∈ {60; 300; 900} s, m ∈ {2; 3}, H = L, |TI| < 0,3. Es la menos negativa a 10 bp y la de menor turnover. **Bias:** la resiliencia de la sim puede inflar la reversión en R3.
3. **Momentum de flujo TI filtrado por VPIN.** Δ ∈ {5; 30} s, VPIN > p80, H ∈ {30; 120} s. **Bias:** sin metaórdenes persistentes en la sim, cae en R3. Es un buen discriminador de realismo del flujo.
4. **OFI CKS a L1.** Δ ∈ {0,5; 1; 5} s, z* ∈ {2; 3}, H ∈ {5; 30} s. Es la señal canónica y la referencia de la literatura. **Bias:** la sensibilidad del precio al OFI es mayor en un libro fino. Evitar MLOFI con M > 1 en R3.
5. **Perp→spot catch-up.** Δ ∈ {0,3; 1} s, k ∈ {3; 5}, H ∈ {1; 3} s, β por HY. Es la de mayor edge bruto a segundos y la mejor para medir lead-lag en datos reales. **Bias máximo:** el retardo del spot ×2,65 y el co-movimiento de 0,11 en la sim. Reportarla separada y con R3-sombra.
6. **Microprecio de Stoikov / I1 a H corto.** θ ∈ {0,7; 0,9}, H ∈ {1; 5} s. Es la más predictiva y la menos monetizable (tick de 0,001 bp), lo que ilustra la distancia entre accuracy y PnL. **Bias:** L1 es la variable peor reproducida por la sim (C2ST).
7. **GBDT sobre features (I1, OFI, TI, gap perp, r_L), regresión a H ∈ {10; 60} s, umbral p99,9.** Es el "modelo ML" de referencia, más barato y tan bueno como DeepLOB/TLOB según la evidencia. **Bias:** el covariate shift en R3 mide la fidelidad de la sim más que la estrategia.
8. *(Control negativo)* **Agotamiento de cola.** q* = 0,1, H = 0,5 s. Debería quedar última en todos los entornos. Si no queda última, el entorno tiene un artefacto.

**Barrido transversal recomendado:**
- fee ∈ {10; 2; 0} bp por lado;
- entrada maker frente a taker en las variantes 2–4, con fill solo si el precio cruza el nivel;
- latencia de decisión ∈ {100; 300; 1000} ms.

Coste en R3: 8 estrategias × ~6 configuraciones por estrategia × 3 fees, compartiendo corrida cuando la estrategia no envía órdenes (las variantes sombra). Hay que acotarlo a ~40–60 corridas de 6 h ≈ 10–15 h·núcleo, que con 6 núcleos son 2–3 h de reloj.

---

## Fuentes

- Cont, Kukanov, Stoikov — *The price impact of order book events*: https://arxiv.org/abs/1011.6402
- Xu, Gould, Howison — *Multi-level OFI*: https://arxiv.org/abs/1907.06230
- Cont, Cucuringu, Zhang — *Cross-impact of OFI / OFI integrado*: https://arxiv.org/abs/2112.13213
- Kolm, Turiel, Westray — *Deep OFI*: https://papers.ssrn.com/abstract=3900141
- Su et al. — *Generalized OFI*: https://arxiv.org/abs/2112.02947
- Anantha & Jain — *Forecasting HF OFI*: https://arxiv.org/abs/2408.03594
- Stoikov — *Micro-price*: https://ideas.repec.org/a/taf/quantf/v18y2018i12p1959-1966.html ; slides: https://www.ma.imperial.ac.uk/~ajacquie/Gatheral60/Slides/Gatheral60%20-%20Stoikov.pdf
- Gould & Bonart — *Queue imbalance*: https://arxiv.org/abs/1512.03492
- Easley, López de Prado, O'Hara — VPIN: https://papers.ssrn.com/abstract=1695596 ; https://papers.ssrn.com/abstract=1695041
- Easley, O'Hara, Yang, Zhang — *Microstructure and market dynamics in crypto*: https://stoye.economics.cornell.edu/docs/Easley_ssrn-4814346.pdf
- The Microstructure Lab — *Toxic flow segmentation*: https://themicrostructurelab.substack.com/p/toxic-flow-segmentation-measuring
- Bacry, Mastromatteo, Muzy — *Hawkes in finance*: https://arxiv.org/abs/1502.04592
- Rambaldi, Bacry, Lillo: https://arxiv.org/abs/1602.07663 ; Morariu-Patrichi & Pakkanen: https://arxiv.org/abs/1809.08060
- Hawkes RL MM: https://www.alphaxiv.org/abs/2610.16524 ; colocación bajo Hawkes: https://www.alphaxiv.org/abs/2610.37324
- Hayashi & Yoshida 2005: https://doi.org/10.3150/bj/1116340299 ; Hoffmann, Rosenbaum, Yoshida: https://arxiv.org/abs/1303.4871
- Lead-lag futuros China: https://arxiv.org/abs/2501.03171
- Plazuelo Pascual et al. — *Price discovery in crypto*: https://arxiv.org/abs/2506.08718
- Albers et al. — *Bitcoin cross-impact*: https://arxiv.org/abs/2108.09750
- Binance vs Hyperliquid lead-lag: https://www.researchsquare.com/article/rs-10147582 ; ratio perp/spot: https://www.mexc.com/news/660610
- Hyperliquid impacto: https://www.alphaxiv.org/abs/2606.15715
- Reversión 15 min cripto: https://www.alphaxiv.org/abs/2608.21888 ; Quarter-hour effect: https://www.alphaxiv.org/abs/2607.09426 ; volatilidad tras tendencia: https://www.alphaxiv.org/abs/2611.04533
- Lehalle & Mounjid: https://arxiv.org/abs/1610.00261 ; Lehalle & Neuman: https://arxiv.org/abs/1704.00847
- DeepLOB: https://arxiv.org/abs/1808.03668 ; TransLOB: https://arxiv.org/abs/2003.00130 ; Sirignano & Cont: https://arxiv.org/abs/1803.06917 ; Lucchese et al.: https://arxiv.org/abs/2211.13777
- LOBCAST (Prata et al.): https://arxiv.org/abs/2308.01915 ; LOBFrame (Briola et al.): https://arxiv.org/abs/2403.09267 ; LOBench: https://arxiv.org/abs/2505.02139 ; LOB-Bench: https://arxiv.org/abs/2502.09172
- TLOB (Berti & Kasneci): https://arxiv.org/abs/2502.15757
- 2026 LOB DL: https://www.alphaxiv.org/abs/2610.02917 ; https://www.alphaxiv.org/abs/2606.25986 ; https://www.alphaxiv.org/abs/2610.21081 ; https://www.alphaxiv.org/abs/2609.31491 ; https://www.alphaxiv.org/abs/2611.02866
- Modelos fundacionales y LOB-Impact: https://www.alphaxiv.org/abs/2610.28753 ; https://www.alphaxiv.org/abs/2610.20104 ; https://www.alphaxiv.org/abs/2610.27100
- Wang — *Crypto LOB, better inputs*: https://arxiv.org/abs/2506.05764
- Bieganowski & Ślepaczuk — *Explainable patterns in crypto microstructure*: https://arxiv.org/abs/2602.00776
- ML BTC con costes (Varsovia 2026): https://www.alphaxiv.org/abs/2606.00060
- *Market Maker's Dilemma* (perp Binance): https://arxiv.org/abs/2502.18625
- Almgren & Chriss: https://doi.org/10.21314/JOR.2001.041 ; Obizhaeva & Wang: https://papers.ssrn.com/abstract=686168
- Cartea, Jaimungal, Penalva (libro): https://www.cambridge.org/core/books/algorithmic-and-highfrequency-trading/ ; Cartea, Donnelly, Jaimungal: https://papers.ssrn.com/abstract=2668277
- RL-Exec: https://arxiv.org/abs/2511.07434 ; RL market+limit: https://arxiv.org/abs/2507.06345 ; RL queue-reactive: https://arxiv.org/abs/2511.15262 ; RL sim: https://arxiv.org/abs/2510.22206
- MoE ejecución cripto: https://www.alphaxiv.org/abs/2610.03369 ; colusión RL: https://www.alphaxiv.org/abs/2605.20348 ; https://www.alphaxiv.org/abs/2610.00619
- Impacto pasivo (propagador de cola): https://www.alphaxiv.org/abs/2610.38442
- Binance fee schedule: https://www.binance.com/en/fee/schedule
