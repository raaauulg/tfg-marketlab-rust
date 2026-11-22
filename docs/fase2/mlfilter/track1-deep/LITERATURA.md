# Literatura: filtros profundos de señales sobre el libro de órdenes y el flujo (track1-deep)

Revisión del estado del arte relevante para construir un filtro de señales (ejecutar / dimensionar / abstenerse)
sobre las señales base T3 (OFI), T4 (perp→spot) y T5 (desequilibrio L1) de BTCUSDT spot, que debe sostenerse en
R1, R2 y el simulador de agentes R3 con comisión VIP9 (1,1/2,3 pb).

**Convenciones de verificación.** Cada entrada lleva una marca:

- **[V]** texto del artículo consultado (arXiv/alphaXiv) y los números citados se han leído en él;
- **[V-res]** verificado solo por resumen, ficha bibliográfica o fuente secundaria fiable; números no comprobados en el texto;
- **[NV]** no verificado en esta revisión: se cita de memoria o por referencia cruzada en otro artículo; tratar con cautela.

Fecha de la revisión: 15 de noviembre de 2026.

---

## 1. Aprendizaje profundo sobre el libro de órdenes (LOB)

### 1.1 Modelos canónicos y qué aportan

| Modelo | Referencia | Idea | Datos de la publicación | Marca |
|---|---|---|---|---|
| DeepLOB | Zhang, Zohren, Roberts, *IEEE TSP* 67(11) 2019; arXiv:1808.03668 | Conv. espaciales sobre niveles + módulo Inception + LSTM; 100 instantáneas × 40 rasgos; ≈1,4·10⁵ parámetros; 1,31 ms de inferencia | FI-2010 y LSE | [V-res] (cifras de la tabla 1 de LOBCAST, leída) |
| TransLOB | Wallbridge 2020; arXiv:2003.00130 | Conv. causal dilatada + autoatención | FI-2010; F1 declarada 87,3 → 59,4 al reproducirla | [V-res] (vía LOBCAST) |
| (BiN-)CTABL | Tran et al. 2018/2021 | Bilineal con atención temporal + normalización bilineal adaptativa | FI-2010; el mejor y más reproducible en LOBCAST (F1 82,6) | [V-res] (vía LOBCAST) |
| Axial-LOB | Kisiel y Gorse 2022 | Atención axial (tiempo × rasgos) | FI-2010 | [V-res] |
| TLOB / MLPLOB | Berti y Kasneci 2025; arXiv:2502.15757 | Transformer con doble atención (temporal y espacial) + MLP isotrópico; 10⁷ parámetros, 2,24 ms | FI-2010, TSLA/INTC 2015, **BTCUSDT perp Binance 2023 a 250 ms** | [V] |
| Universalidad | Sirignano y Cont, *Quant. Finance* 19(9) 2019; arXiv:1803.06917 | LSTM (3 capas × 50) sobre ≈1 000 acciones NASDAQ; predice el signo del siguiente cambio de mid | Modelo universal > modelos por acción (+≈10 % de exactitud sobre lineal), estable 18 meses, generaliza a acciones no vistas; 5 000 pasos (≈2 h) mejor que 100 | [V] |

Lecturas útiles para nuestro caso:

- **Representación > arquitectura.** Lucchese, Pakkanen y Veraart (*Int. J. Forecasting* 40(4) 2024; arXiv:2211.13777) [V] comparan deepLOB (libro bruto), deepOF (flujo de órdenes, Kolm et al.) y deepVOL (volumen por tick) sobre 10 acciones NASDAQ con *model confidence sets*: la predictibilidad es ubicua hasta 50–300 actualizaciones del libro (ms a medio segundo), pero deepLOB bruto entra en el conjunto de modelos superiores solo ≈10 % de las veces frente a 85–90 % para flujo o volumen (L2); L2 > L1; el decodificador multihorizonte seq2seq mejora a los modelos monohorizonte. Concluyen que queda por demostrar que esa predictibilidad sea negociable.
- **Flujo estacionario.** Kolm, Turiel y Westray (*Mathematical Finance* 33(4):1044–1081, 2023; SSRN 3900141) [V-res]: redes "de catálogo" sobre OFI multinivel (estacionario) superan a las que ven estados del libro; el horizonte eficaz es ≈2 cambios de precio; 115 acciones NASDAQ 2019-2020.
- **Fragilidad de la representación por niveles.** Wu, Mahfouz, Magazzeni y Veloso (ICML 2021 workshop; arXiv:2110.04752) [V]: colocar órdenes de 1 lote en niveles vacíos (sin mover el mid) baja la exactitud de DeepLOB de 77,2 % a 47,5 % (F 22,2 %), peor que una regresión logística; piden representaciones suaves, eficientes, estocásticas y válidas. Para nosotros: usar rasgos de flujo e imbalances agregados (como hace `xover.features`), no precios/cantidades por nivel.
- **Historia de eventos frente a instantáneas.** Schaurecker, Strand, O'Sullivan y Jakob (NeurIPS 2026 workshop; arXiv:2610.02917) [V]: MBOFormer, transformer causal de **7 203 parámetros** sobre los 128 últimos eventos L3, obtiene la mejor macro-F1 en 11 de 12 ajustes frente a TLOB de 1,2·10⁶ y MLPLOB de 3,1·10⁶, con **latencia mediana < 0,5 ms y p99 < 0,9 ms en un hilo de CPU** (Apple M2); subir TLOB de 24k a 1,2M parámetros no aporta. Admiten que el umbral de etiqueta se calcula sobre todo el test (fuga declarada). Mensaje: modelos compactos sobre la historia de eventos bastan y caben en un bucle de 100 ms.
- **Cripto.** Wang (2025; arXiv:2506.05764) [V]: BTC/USDT Bybit a 100 ms, un solo día; tras suavizado Savitzky–Golay, XGBoost y regresión logística igualan o superan (1–2 puntos) a DeepLOB y CNN+LSTM; 40 niveles mejoran la exactitud (0,58 → 0,72) a costa de cobertura. Limitación fuerte: un día de datos. TLOB [V] en BTC perp 2023 (250 ms): F1 74,7 / 61,7 / 48,5 / 41,5 a 1 / 2,5 / 5 / 10 s, con clases balanceadas por umbral y sin costes.

### 1.2 Benchmarks, reproducibilidad y utilidad económica

- **LOBCAST** (Prata, Masi, Berti, Arrigoni, Coletta, Cannistraci, Vyetrenko, Velardi, Bartolini; arXiv:2308.01915; *Artificial Intelligence Review* 2024) [V]. 15 modelos, 5 semillas, horizontes 1–10. Robustez: muchos no alcanzan la F1 declarada (TransLOB 87,3 → 59,4; ATNBoF 67,1 → 40,9); la mitad de las corridas de búsqueda de hiperparámetros divergió (F1 ≤ 33 %). Generalización a LOBSTER 2021/2022: todos caen a 48–61 % de F1; BiN-CTABL pierde ≈19,6 puntos. Ninguno de los tres mejores usa 100 instantáneas de historia. La simulación de trading sobre LOB-2021 deja la rentabilidad "lejos de estar garantizada". Causas señaladas: código no publicado, hiperparámetros no declarados, FI-2010 preprocesado y poco líquido, sobreajuste al benchmark.
- **LOBFrame** (Briola, Bartolucci, Aste; arXiv:2403.09267; *Quant. Finance* 25(7) 2025) [V]. 15 acciones NASDAQ 2017–2019 con DeepLOB. La predictibilidad depende del tamaño del tick (las *large-tick* son más predecibles, MCC ≈0,26 sin umbral); las métricas de ML no miden utilidad: proponen la probabilidad de ejecutar una transacción correcta p_T, que queda en 0,04–0,15, y muestran que subir el umbral de probabilidad **rompe la secuencia de señales** (mejora MCC pero empeora la gestión de posiciones). Rechazan los backtests sobre histórico por sus supuestos (siempre ejecutado, impacto cero, coste cero).
- **TLOB** [V]: la predictibilidad decae con el tiempo (INTC 2012 → 2015: −6,7 de F1); definir el umbral de tendencia como el spread medio (coste principal) hunde la F1 (41 → 31 a horizontes 50–200 en TSLA); FI-2010 está saturado y es poco informativo.
- **Desequilibrio de etiquetas con coste** (Zhao, Zhang, Wen, Liu, Ma 2025; arXiv:2503.09988) [V]. Futuros chinos a 0,5 s; etiqueta ternaria con umbral = comisión → ≈80 % de clase 0. La ponderación de la pérdida (fija o proporcional) supera a focal loss y al remuestreo, que a veces empeoran la línea base; Mamba ≈ LSTM > MLP, pero Mamba entrena mucho más lento. Admiten que normalizar con estadísticas de todo el conjunto (fuga) había inflado los resultados: ejemplo real de fuga sutil.
- **Frontera cómputo–inferencia** (Hedges 2026; arXiv:2606.25986) [V-res]: ley de potencia entre cómputo de inferencia y F1 en FI-2010; cita de 2610.02917.

### 1.3 Modelos de espacio de estados (SSM), Mamba y modelos fundacionales del LOB

- **LOBS5** (Nagy, Frey, Sapora, Li, Calinescu, Zohren, Foerster; ICAIF 2023; arXiv:2309.00638) [V]. Generador autoregresivo de mensajes tokenizados con capas S5, 6,3·10⁶ parámetros, LOBSTER GOOG/INTC, inferencia con el simulador JAX-LOB y corrección de referencias. Correlación de retornos generados con realizados ρ ≈ 0,1 (GOOG) y ≈ 0,2 (INTC), significativa hasta 80–100 mensajes; sobrerrepresenta ejecuciones.
- **LOB-Bench** (Nagy et al.; ICML 2025; arXiv:2502.09172) [V]. Evaluación distribucional (L1 y Wasserstein sobre spread, imbalances, OFI, tiempos, volúmenes, funciones de respuesta de impacto y discriminador). LOBS5 de 35M es el mejor, pero: deriva autoregresiva ("trampa autoregresiva") creciente con el horizonte; discriminador ROC 0,83; y **añadir datos sintéticos al entrenamiento de un MLP de predicción de tendencia no ayuda y en algunos casos la empeora**. Relevante para la idea de entrenar con R2 + simulación: hay que medir, no suponer.
- **SSM fundacional Mamba-3** (Mohl, Bismuth, Marti-Shahandeh, Nigmatulin, Li, Zohren, Foerster, Cucuringu, Calinescu; ICAIF 2026; arXiv:2610.28753) [V]. 8,2·10⁶ parámetros, 13 capas, ocho acciones 2022–2025. El estado recurrente codifica OFI (R² ≈ 0,59), volumen y volatilidad y es dirigible causalmente; pero su **información hacia delante es limitada**: una lectura lineal del estado predice el movimiento del mid a 25 mensajes con R² ≈ 0,04, igual que el libro visible; exactitud direccional 61 % frente a 50 % a H=25 y se desvanece a H=500. Conclusión para nosotros: un modelo fundacional del flujo no añade predictibilidad frente a rasgos de flujo bien construidos.
- **LOBERT** (Linna, Baltakys, Iosifidis, Kanniainen 2025; arXiv:2511.12563) [V-res]: codificador BERT sobre 512 mensajes L3, 1,1·10⁶ parámetros, preentrenado con 4,7·10⁸ mensajes. MarketGPT (arXiv:2411.16585) y TradeFM (arXiv:2602.23784) [V-res]: 10⁸–5·10⁸ parámetros, generativos.
- **Mamba para predicción directa del mid desde el libro**: la búsqueda (arXiv/alphaXiv/web) no ha encontrado un trabajo específico y verificable; MambaStock (arXiv:2402.18959) y CryptoMamba (arXiv:2501.01010) son sobre precios diarios/horarios [V-res]. Mamba aparece como *backbone* en 2503.09988 [V] con resultados ≈ LSTM.
- **Incertidumbre en el LOB.**
  - **UQ-LOB** (Manoharan, Linna, Baltakys, Dong, Kanniainen 2026; arXiv:2609.31491) [V]: cabeza de incertidumbre "en contexto" (procesos neuronales atentos) sobre un codificador D-TABL; **siete criptoactivos de Kraken, 5,2·10⁹ eventos**, horizontes 5/10/15 s. La variante de regresión da una gaussiana calibrada (cobertura 68 % nominal 68,1–68,2 %; la de 95 % subcubre, 90,4–90,7 %, por colas pesadas) y la **selección por SNR = |μ|/σ sube la macro-F1 direccional +0,11–0,15 en el decil más confiado**; sin evaluación económica; distribución de régimen muy distinta entre entrenamiento y test en BTC.
  - **BDLOB** (Zhang, Zohren, Roberts; NeurIPS 2018 BDL workshop; arXiv:1811.10041) [V]: MC-dropout (100 pasadas) sobre DeepLOB; la entropía predictiva fija el tamaño (1,5× / 1× / 0,5×) y la salida; mejora beneficios y DDR en 5 acciones de la LSE, **sin costes de transacción** y con ejecución a mid.
  - Regresión cuantílica para el LOB (Zhang, Zohren, Roberts 2019; arXiv:1906.04404) [NV].

---

## 2. Meta-etiquetado

- **Origen:** López de Prado, *Advances in Financial Machine Learning*, Wiley 2018, cap. 3 (triple barrera y meta-etiquetado: un modelo primario fija el lado y un secundario decide si se ejecuta y con qué tamaño) y cap. 7 (validación cruzada *purged* con embargo) [V-res: índice de la editorial localizado; contenido conocido].
- **Formalización:** Joubert, "Meta-Labeling: Theory and Framework", *Journal of Financial Data Science* 4(3):31–44, 2022 [V-res]; Meyer, Barziy y Joubert, calibración y dimensionamiento de posiciones, *JFDS* 5(2):23–40, 2023 [V-res]; un tercer trabajo del mismo grupo sobre arquitecturas de conjunto para meta-etiquetado [NV]. Los modelos secundarios de esa literatura son regresión logística y árboles potenciados; **no se ha encontrado literatura revisada por pares que use redes profundas sobre secuencias como meta-etiquetador**, que es precisamente el hueco de esta pista.
- **Dimensionamiento a partir de probabilidades:** reglas todo-o-nada por umbral, escalado por percentil o por z de la probabilidad [V-res]. BDLOB (§1.3) es el precedente más cercano con una red.
- Enlace con nuestra tarea: la señal base (T3/T4/T5) es el modelo primario; nuestro modelo decide `p(acierto neto | contexto)` y el tamaño. La etiqueta natural es la **PnL neta a VIP9 del viaje redondo que ejecutaría la señal**, no la dirección del mid: evita la paradoja de Briola (buenas métricas, mala gestión) y la de TLOB (umbral = coste hunde la F1).

---

## 3. Predicción selectiva, abstención y pérdidas conscientes del coste

### 3.1 Abstención

- Chow (1970) y El-Yaniv y Wiener (*JMLR* 2010) fundan la clasificación selectiva (riesgo–cobertura) [V-res, vía 2110.14914 y 1901.09192].
- **Softmax Response + SGR** (Geifman y El-Yaniv, NeurIPS 2017; arXiv:1705.08500) [V-res]: umbral sobre la probabilidad máxima con garantía de riesgo por búsqueda binaria y cota de Hoeffding; línea base fuerte.
- **SelectiveNet** (Geifman y El-Yaniv, ICML 2019; arXiv:1901.09192) [V]: tres cabezas (predicción f, selección g ∈ [0,1], auxiliar h); pérdida L = α·[r̂(f,g) + λ·max(0, c − φ̂(g))²] + (1−α)·r̂(h) con cobertura objetivo c, λ = 32, α = 0,5; **la cabeza auxiliar es imprescindible** (sin ella se sobreajusta al subconjunto equivocado); la cobertura realizada se desvía del objetivo (3,6 puntos de media) y se calibra post hoc con un percentil de g en validación; mejora el riesgo selectivo 8–27 % frente a SR y MC-dropout en CIFAR-10. Un modelo por cobertura.
- **Deep Gamblers** (Liu, Wang, Liang, Salakhutdinov, Morency, Ueda; NeurIPS 2019; arXiv:1907.00208) [V]: clase extra de reserva y pérdida −log(p̂_y + p̂_{m+1}/o) derivada de la tasa de duplicación de una carrera de caballos (teoría de carteras); solo tiene sentido 1 < o < m; con o pequeño la red colapsa en abstener y hay que precalentar con entropía cruzada; no depende de la cobertura (un solo modelo, umbral calibrado después); mejor que SR y comparable a SelectiveNet. Es la pérdida de abstención con interpretación financiera más directa: o es la ganancia relativa de acertar.
- **Trading via Selective Classification** (Chalkidis y Savani, ICAIF 2021; arXiv:2110.14914) [V]: futuros de metales (CME) en barras de 30 min 2011–2019; SGR sobre LR, RF, MLP y LSTM, binario y ternario, validación *walk-forward*; cobertura resultante 37–63 % (binario) y 17–55 % (ternario); la selectividad mejora la exactitud en todos los casos (1–3 puntos) y el Sharpe con slippage; **los LSTM nunca son rentables** y los conjuntos de rasgos más ricos no ayudan. Sugieren optimizar el umbral por backtest en lugar de por MCC.
- **UQ-LOB** y **BDLOB** (§1.3) son los únicos trabajos encontrados de abstención/dimensionamiento con incertidumbre sobre el LOB; ninguno incluye comisiones.

### 3.2 Selección adversa de las órdenes pasivas (relevante para el espacio de acción v2)

- Glosten y Milgrom (*J. Financial Economics* 1985) [V-res, citado en 2609.31491]: el proveedor de liquidez pierde
  frente a los agentes informados; la orden límite se ejecuta precisamente cuando llega información adversa. Es el
  mecanismo que medimos en el conjunto v2: la entrada pasiva en la dirección de la señal se llena cuando el precio
  atraviesa la cola propia, es decir, cuando la señal falla (DISENO §2.3).
- Cont, Kukanov y Stoikov, "The price impact of order book events" (*J. Financial Econometrics* 12(1) 2014) [V-res,
  citado en 2610.02917 y 2610.28753]: el OFI de nivel 1 explica linealmente los cambios de precio a corto plazo; base
  de T3 y de los rasgos `ofi_z*`.
- Modelos de posición en cola y probabilidad de llenado de una orden límite (Moallemi y Yuan 2016; Guéant, Lehalle y
  Fernandez-Tapia 2012, ejecución óptima con órdenes límite) [NV]: justifican que el llenado dependa de la cola por
  delante (`q_touch_same`, mediana 5–9 BTC frente a un clip de 0,1 BTC) y de la llegada de órdenes contrarias; en
  nuestros datos la probabilidad de llenado es predecible (AUC 0,79–0,84) pero el llenado sigue siendo adverso.

### 3.3 Pérdidas conscientes del coste

- **Deep Momentum Networks** (Lim, Zohren, Roberts 2019; arXiv:1904.04912; *J. Financial Data Science*) [V]: la red emite la posición X ∈ [−1,1] directamente y se entrena **maximizando el Sharpe** de la estrategia (ec. 16); las salidas directas superan a regresión/clasificación + regla; rentable hasta 2–3 pb de coste; con **regularización de rotación** c·|X_t/σ_t − X_{t−1}/σ_{t−1}| en la pérdida (ec. 35) el LSTM pasa de Sharpe −5,3 a +0,91 con c = 10 pb. Precedente directo de "optimizar la PnL neta".
- **Deep Hedging** (Buehler, Gonon, Teichmann, Wood; *Quant. Finance* 2019; arXiv:1802.03042) [V]: optimiza una medida de riesgo convexa (entrópica, CVaR) de la PnL terminal con costes proporcionales C_T(δ); con costes la red necesita la posición previa como entrada (estructura semirrecurrente); reproduce la ley ε^{2/3} del precio de indiferencia. Marco general para una pérdida con comisión explícita.
- **Aprendizaje sensible al coste** y pérdida ponderada por clase (§1.2, 2503.09988) [V]; conformal sensible al coste con abstención (arXiv:2607.27143, 2026) [V-res, solo resumen].

---

## 4. Conformal, calibración y cambio de distribución (sim ↔ real)

- **Calibración bajo shift** (Ovadia, Fertig, Ren, Nado, Sculley, Nowozin, Dillon, Lakshminarayanan, Snoek; NeurIPS 2019; arXiv:1906.02530) [V]: la calidad de la incertidumbre se degrada con el shift en todos los métodos; **temperature scaling calibrado en validación i.i.d. no garantiza calibración bajo shift** y en Criteo empeora el Brier; los **deep ensembles (M ≈ 5 basta)** son los más robustos; dropout en toda la red > dropout de última capa; el orden relativo es estable salvo en MNIST.
- Temperature scaling: Guo, Pleiss, Sun, Weinberger (ICML 2017; arXiv:1706.04599) [V-res].
- **Adaptive Conformal Inference** (Gibbs y Candès, NeurIPS 2021; arXiv:2106.00170) [V]: actualización en línea α_{t+1} = α_t + γ(α − err_t) (descenso de gradiente sobre la pérdida pinball), γ ≈ 0,005; garantiza la frecuencia de cobertura a largo plazo **sin intercambiabilidad**; el score debe ser casi estacionario (normalizar por σ̂ es crítico, ej. volatilidad bursátil y GARCH). Directamente aplicable al umbral de abstención en R3, donde la distribución de los rasgos difiere de R2.
- **Conformal Risk Control** (Angelopoulos, Bates, Fisch, Lei, Schuster; ICLR 2024 / arXiv:2208.02814 v4 2025) [V]: controla E[ℓ(C_λ̂(X), Y)] ≤ α para pérdidas monótonas en λ con λ̂ = inf{λ : n/(n+1)·R̂_n(λ) + B/(n+1) ≤ α}; extensión a **covariate shift con pesos w(x) = dP_test/dP_train** (generaliza a Tibshirani, Foygel Barber, Candès y Ramdas 2019, arXiv:1904.06019 [V-res]) y cota de variación total para shift arbitrario; no funciona con pérdidas no monótonas. Útil para fijar el umbral del filtro controlando, p. ej., la fracción de operaciones perdedoras retenidas. *Learn then Test* (arXiv:2110.01052) [V-res] para riesgos no monótonos.
- **Sim ↔ real en mercados.** LOB-Bench [V] cuantifica la deriva de los generadores y muestra que los datos sintéticos no mejoran la predicción de tendencia; en el estudio 1 de este laboratorio la simulación R3 tiene **VPIN mediano 0,21 frente a 0,37 en la cinta real** y |TI₅ₛ| 0,52 frente a 0,82 (agrupación del signo de las órdenes más débil), lo que desactiva T2 en R3. El tratamiento estándar del covariate shift es la ponderación por importancia (Shimodaira 2000; Sugiyama, Krauledat y Müller, *JMLR* 2007) [V-res, citados en 2503.09988] y, en robótica, la aleatorización de dominio (Tobin et al. 2017; arXiv:1703.06907) [NV]. UQ-LOB [V] observa que la fracción estacionaria en BTC pasa del 70 % al 27 % entre entrenamiento y test y aun así el *gating* funciona: la selección por confianza es más robusta que la predicción puntual.

---

## 5. Modos de fallo conocidos y cómo los evitamos

1. **No reproducibilidad** (LOBCAST [V]): resultados inflados por falta de código, hiperparámetros sin declarar, divergencias de entrenamiento y sobreajuste al benchmark. → Cinco semillas por configuración, hiperparámetros y artefactos con sha256 en PREREG, y toda iteración (incluidas las fallidas) en DISENO.md.
2. **Fugas de información.**
   - Normalización con estadísticas de todo el conjunto (admitida en 2503.09988 [V]) o umbral de etiqueta calculado sobre el test (declarado en 2610.02917 [V]). → Estadísticas de normalización y umbrales solo con el pliegue de entrenamiento; en la estrategia, normalización en línea (EWMA) como hace `FeaturePipeline`.
   - Etiquetas suavizadas con medias que miran hacia atrás y hacia delante, y ventanas de etiqueta que cruzan la frontera train/test. → Validación *purged* con embargo (López de Prado cap. 7) sobre 21 sep–15 oct; la etiqueta de una señal usa solo la PnL de su propio viaje redondo.
   - Selección de umbral/cobertura sobre el conjunto de prueba (Briola [V]; Chalkidis [V] eligen por MCC en validación). → Umbrales fijados en el pliegue interno y congelados en PREREG.
3. **Métricas de ML ≠ utilidad económica** (Briola [V], TLOB [V], UQ-LOB [V] sin evaluación económica, BDLOB [V] sin comisiones). → La métrica de desarrollo es la PnL neta por ventana con VIP9 en R2, no la F1.
4. **Sobreajuste de backtest y pruebas múltiples**: Bailey, Borwein, López de Prado y Zhu, "The probability of backtest overfitting" (2014/2017) [NV]; Harvey y Liu (2015) [NV]; Arnott, Harvey y Markowitz, "A Backtesting Protocol in the Era of Machine Learning", *JFDS* 1(1):64–74, 2019 [V-res]: hipótesis previa razonable, no tratar el modelo como caja negra, no iterar sobre el fuera de muestra. → Prerregistro antes de la evaluación oficial y un único conjunto de evaluación que no se toca.
5. **Fragilidad de la representación por niveles** (Wu et al. [V]) y decaimiento del alfa con el tiempo (TLOB [V]). → Rasgos de flujo e imbalances agregados; validación por bloques temporales; informar de la deriva entre pliegues.
6. **Trampa autoregresiva y fidelidad de los simuladores** (LOB-Bench [V]): el simulador es más benigno y menos agrupado que el mercado real (estudio 1). → No entrenar solo en simulación; si se usa, medir el efecto; calibrar el umbral de abstención con ACI/CRC ponderado para absorber el shift R2 → R3.
7. **Colapso de la abstención** (Deep Gamblers [V]): con recompensa pequeña la red aprende a abstenerse siempre. → Precalentamiento con la pérdida base y control de la cobertura mínima.

---

## 6. Implicaciones de diseño para track1-deep

1. El modelo debe ser **compacto** (10⁴–10⁵ parámetros), sobre **secuencias de rasgos de flujo e imbalances** (OFI, TI, imb1/imb5, microprecio, retornos perp–spot, volatilidad), no sobre el libro bruto por niveles: es lo que la evidencia (Lucchese, Kolm, Wu, Schaurecker, Wang) señala como robusto y lo que cabe en < 1 ms por llamada en CPU.
2. La tarea es **meta-etiquetado con etiqueta económica** (PnL neta VIP9 del viaje redondo de la señal), con una **cabeza de abstención** (Deep Gamblers o SelectiveNet) y, como alternativa, **salida directa de tamaño** entrenada con una pérdida de PnL neta regularizada por rotación (Lim et al., Deep Hedging).
3. **Incertidumbre barata y robusta al shift**: conjunto pequeño (M = 3–5) en lugar de MC-dropout; calibración del umbral por **conformal** (CRC/ACI), no por temperature scaling.
4. **Validación**: purged k-fold con embargo por días sobre 21 sep–15 oct; cinco semillas; métrica = PnL neta por ventana en R2; sin tocar 16 oct–7 nov.
5. **Sim/real**: medir explícitamente la caída de rendimiento al pasar de R2 a R3-sombra en desarrollo (si hay cintas) y usar el ajuste conformal adaptativo; cualquier uso de datos simulados en el entrenamiento se evalúa como ablación, no se asume.
6. Un modelo de libro bruto tipo DeepLOB/TLOB se entrena **solo como línea base de comparación** (en GPU si se concede), para documentar si la complejidad aporta algo sobre los rasgos de flujo en este problema.
