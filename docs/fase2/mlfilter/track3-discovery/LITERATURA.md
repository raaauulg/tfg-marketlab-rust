# Literatura: descubrimiento automático de filtros de señal con control del sobreajuste (track3-discovery)

Revisión hecha el 15 de noviembre de 2026 con arXiv/alphaXiv y búsqueda web. Cada entrada lleva una marca:

- **[V]** verificada: se consultó la ficha bibliográfica, el resumen o el texto (arXiv, editorial, repositorio).
- **[V-res]** verificada solo por resumen o fuentes secundarias fiables (sin acceso al texto completo).
- **[NV]** no verificada en esta revisión: se cita de memoria; conviene comprobarla antes de citarla en el TFG.

Al final (§7) se resume qué se toma de cada bloque para el diseño de la pista (ver `DISENO.md`).

## 1. Alcance

La pista busca **reglas compactas e interpretables** sobre el vector de rasgos de xover (16 rasgos del `VECTOR`
más el contexto L1/flujo del `FeatureState`) que decidan qué señales de T3/T4/T5 se ejecutan. Es un problema de
**búsqueda de programas con fitness ruidosa**, con tres riesgos bien conocidos en la literatura: sobreajuste por
selección (muchas pruebas), no estacionariedad (regímenes) y la «trampa de ejecución» (señales con poder
predictivo estadístico que pierden tras comisiones). La revisión cubre cinco áreas: PG/regresión simbólica para
alfas, búsqueda de programas guiada por LLM o evolución, calidad-diversidad, control de pruebas múltiples y
filtros condicionales al régimen (meta-etiquetado y mecanismos de microestructura).

## 2. Programación genética y regresión simbólica para alfas y reglas

**Clásicos (reglas técnicas por PG, con prueba fuera de muestra):**

- Allen, F. y Karjalainen, R. (1999), «Using genetic algorithms to find technical trading rules», *Journal of
  Financial Economics* 51, 245–271, doi 10.1016/S0304-405X(98)00052-X. **[V]** Aprenden reglas sobre el S&P 500
  (1928–1995) con un algoritmo genético; tras costes de transacción las reglas no baten a comprar-y-mantener fuera
  de muestra. Es el precedente directo de «una regla booleana interpretable sobre indicadores + penalización por
  complejidad + validación fuera de muestra».
- Neely, C., Weller, P. y Dittmar, R. (1997), «Is technical analysis in the foreign exchange market profitable? A
  genetic programming approach», *JFQA* 32(4), 405–426. **[V]** PG sobre seis tipos de cambio (1981–1995) con
  excedentes fuera de muestra; muestra la importancia de separar periodo de selección y de prueba.
- Koza, J. (1992), *Genetic Programming*, MIT Press. **[NV]** Origen de la PG de árboles (inicialización
  ramped half-and-half, cruce de subárboles). Operadores que reutilizamos.
- La Cava, W., Spector, L. y Danai, K. (2016), «Epsilon-lexicase selection for regression», GECCO 2016 (arXiv
  1905.13266). **[V]** Selección por casos (lexicase) con tolerancia ε, más robusta en regresión que el torneo
  agregado; La Cava et al. (2019, *Evolutionary Computation*) la analizan como método multiobjetivo implícito. La
  idea de seleccionar por rendimiento en «casos» (aquí, ventanas) en lugar de por una media agregada encaja con
  nuestro criterio de robustez entre ventanas.
- Cranmer, M. (2023), «Interpretable machine learning for science with PySR and SymbolicRegression.jl», arXiv
  2305.01582. **[NV]** Regresión simbólica con frente de Pareto precisión–complejidad; la selección sobre el frente
  (en vez de solo precisión) es la forma moderna de la penalización por complejidad.

**Minería de alfas formulaicas (2023–2026):**

- Yu, S., Xue, H., Ao, X. et al. (2023), «Generating Synergistic Formulaic Alpha Collections via Reinforcement
  Learning» (AlphaGen), KDD '23, arXiv 2306.12964, doi 10.1145/3580305.3599831. **[V]** RL sobre una gramática de
  fórmulas (notación polaca inversa); la recompensa es el rendimiento del *conjunto* de alfas combinadas, no de
  cada fórmula. Lección: la fitness debe medir lo que de verdad se despliega.
- Shi, H. et al. (2024), «AlphaForge: A Framework to Mine and Dynamically Combine Formulaic Alpha Factors», arXiv
  2406.18394. **[V-res]** Generación + combinación dinámica; separa la minería del uso.
- «Alpha Discovery via Grammar-Guided Learning and Search», arXiv 2601.22119 (2026). **[V-res]** Impone
  restricciones sintácticas y semánticas (tipos, unidades) para no buscar en expresiones inválidas: justifica
  nuestra **gramática tipada** (predicados sobre rasgos con umbrales por cuantiles, combinadores booleanos, tamaño).
- «Navigating the Alpha Jungle: An LLM-Powered MCTS Framework for Formulaic Factor Mining», arXiv 2505.11122
  (2025). **[V-res]** Búsqueda en árbol con retroalimentación cuantitativa; alternativa a la PG que no adoptamos
  (sin LLM en el bucle).
- Yu, X. et al. (2026), «Towards Autonomous Formulaic Alpha Discovery: An Evolutionary Computation Perspective»,
  arXiv 2608.01789. **[V]** Formula el problema como **optimización evolutiva simbólica ruidosa, dinámica y
  multiobjetivo**; identifica como riesgos la fitness ruidosa, el *bloat*, la redundancia semántica, la
  contaminación de la memoria con fórmulas sobreajustadas y el cambio de régimen; recomienda corrección por pruebas
  múltiples, remuestreo que respete la dependencia temporal y validación por regímenes. Es la referencia marco de
  esta pista.
- «AlphaEval: A Comprehensive and Efficient Evaluation Framework for Formula Alpha Mining», arXiv 2508.13174
  (2025) y «FactorBench», arXiv 2610.06947 (2026). **[V-res]** Protocolos de evaluación que separan calidad
  predictiva, estabilidad, rotación y coste. Tomamos la idea de medir rotación y coste como ejes aparte.
- «QuantaAlpha», arXiv 2602.07085 (2026). **[V-res]** Minería evolutiva con LLM que enfatiza el ruido de backtest
  y los cambios de régimen; controla la búsqueda con pruebas fuera de muestra.

## 3. Búsqueda de programas guiada por LLM o por evolución

- Romera-Paredes, B. et al. (2024), «Mathematical discoveries from program search with large language models»
  (FunSearch), *Nature* 625, doi 10.1038/s41586-023-06924-6. **[V]** Bucle evolucionar–evaluar con un evaluador
  automático, poblaciones en islas para mantener diversidad y búsqueda sobre **programas que generan soluciones**.
- Novikov, A. et al. (2025), «AlphaEvolve: A coding agent for scientific and algorithmic discovery», arXiv
  2506.13131. **[V]** Generaliza FunSearch a programas completos con varios evaluadores; Georgiev, Gómez-Serrano,
  Tao y Wagner (2025, arXiv 2511.02864) lo aplican a construcciones matemáticas. **[V-res]** Limitación declarada:
  solo sirve donde la solución se verifica programáticamente; aquí el «verificador» es un backtest ruidoso, lo que
  obliga al control estadístico del §5.
- «MadEvolve: Evolutionary Optimization of Trading Systems with Large Language Models», arXiv 2605.23007 (2026) y
  «AlgoEvolve: LLM-driven Meta-evolution of Algorithmic Trading Programs», arXiv 2606.26173 (2026). **[V-res]**
  Aplican el esquema AlphaEvolve a sistemas de trading; evidencian el riesgo de «sobreajuste narrativo» (el LLM
  racionaliza cualquier regla). En esta pista **no hay LLM en el bucle**: la búsqueda es programática (PG tipada +
  archivo de calidad-diversidad) y las hipótesis de mecanismo se fijan antes de mirar los resultados.
- Otros trabajos de 2026 sobre la gestión de diversidad y presupuesto en búsqueda evolutiva con LLM (AgenticEvolve
  2610.31326; «Holistic Diversity Management…» 2610.38407; FrugalEvo 2610.03675; «Evolution or Illusion?»
  2609.19799). **[V-res]** De 2609.19799 tomamos la advertencia de informar el presupuesto de evaluaciones y varias
  semillas de búsqueda, no una sola corrida.

## 4. Calidad-diversidad

- Mouret, J.-B. y Clune, J. (2015), «Illuminating search spaces by mapping elites» (MAP-Elites), arXiv 1504.04909.
  **[V]** Archivo de élites por celdas de un espacio de descriptores de comportamiento; devuelve el mejor por celda
  en lugar de un único óptimo. Útil aquí porque las reglas con distinta rotación (número de señales ejecutadas) son
  soluciones cualitativamente distintas que conviene conservar.
- Zhao, S. y Sha, T. (2026), «GoAnt: Quality-Diversity Multi-Agent Search for Alpha Factor Discovery in Market
  Microstructure Data», arXiv 2609.08719. **[V]** Lo más cercano a esta pista: QD sobre datos de libro de órdenes.
  Define la **trampa de ejecución** (alto RankIC, PnL neta negativa), propone un **objetivo por capas** (fitness =
  calidad estadística corregida por deflación; la rotación va a los ejes del archivo; la PnL neta solo valida a
  posteriori) y **descriptores sin etiqueta** (rotación, spread efectivo, profundidad del programa). Encuentra que
  optimizar directamente la PnL neta degrada mucho la calidad y la diversidad (ablación «Raw-Net»), que el archivo
  evita el colapso de modos y que la cardinalidad adaptativa ayuda. Datos: acciones A (2023–2026); 500
  evaluaciones por corrida, 5 semillas.
- ATLAS (arXiv 2608.15546) y QDEvo (arXiv 2607.11916), 2026. **[V-res]** QD guiada por embeddings y QD
  multiobjetivo para diseño de heurísticas.

## 5. Control de pruebas múltiples para estrategias buscadas

- Bailey, D. H. y López de Prado, M. (2014), «The Deflated Sharpe Ratio: Correcting for Selection Bias, Backtest
  Overfitting, and Non-Normality», *Journal of Portfolio Management* 40(5), 94–107, doi 10.3905/jpm.2014.40.5.094.
  **[V]** El SR esperado del máximo de N pruebas con varianza V de los SR es
  E[max SR] ≈ √V·[(1−γ)·Z⁻¹(1−1/N) + γ·Z⁻¹(1−1/(N·e))] (γ de Euler–Mascheroni); el DSR es la probabilidad
  (PSR) de que el SR observado supere ese umbral, con corrección por asimetría y curtosis y por la longitud de la
  muestra. Requiere N «efectivo» (pruebas independientes), que se estima agrupando pruebas correlacionadas.
- Bailey, D. H., Borwein, J., López de Prado, M. y Zhu, Q. J. (2017), «The Probability of Backtest Overfitting»,
  *Journal of Computational Finance* 20(4), doi 10.21314/JCF.2016.322 (SSRN 2326253). **[V]** Validación cruzada
  combinatoriamente simétrica (CSCV): se parte la matriz (pruebas × periodos) en S bloques; para cada mitad
  dentro-de-muestra se elige la mejor prueba y se mira su rango fuera-de-muestra; PBO = proporción de particiones
  en las que la elegida queda por debajo de la mediana. No necesita supuestos distribucionales pero sí **el
  registro completo de todas las pruebas**.
- López de Prado, M. (2018), *Advances in Financial Machine Learning*, Wiley. **[NV]** Capítulos 3 (triple
  barrera, meta-etiquetado), 7 (validación cruzada purgada con embargo), 11–12 (peligros del backtest, CPCV) y 8/14
  (número efectivo de pruebas por agrupamiento). Base del protocolo de validación interna de todas las pistas.
- White, H. (2000), «A Reality Check for Data Snooping», *Econometrica* 68(5), 1097–1126. **[V-res]** Prueba por
  bootstrap de que la mejor de muchas reglas no supera a un banco de referencia.
- Hansen, P. R. (2005), «A Test for Superior Predictive Ability», *JBES* 23(4), 365–380. **[V-res]** Versión
  estudentizada y menos conservadora del Reality Check (recentra excluyendo las reglas claramente inferiores).
  Hsu y Kuan aplican ambos a reglas técnicas. **[V-res]**
- Romano, J. P. y Wolf, M. (2005), «Stepwise Multiple Testing as Formalized Data Snooping», *Econometrica*
  73(4), 1237–1282. **[V]** Procedimiento escalonado que controla la FWER capturando la dependencia conjunta de los
  estadísticos; recomiendan estudentizar. Ya se usa en el estudio 1 (descomposición) y lo reutilizamos para las
  hipótesis de mecanismo.
- Harvey, C. R., Liu, Y. y Zhu, H. (2016), «… and the Cross-Section of Expected Returns», *Review of Financial
  Studies* 29(1), 5–68. **[V]** Umbral de t > 3,0 para factores nuevos dada la multiplicidad histórica.
- Harvey, C. R. y Liu, Y. (2015), «Backtesting», *Journal of Portfolio Management* 42(1). **[V-res]** «Haircut»
  del SR con Bonferroni, Holm y BHY dado el número de pruebas; el recorte es no lineal (muy grande para SR
  marginales).
- Benjamini, Y. y Hochberg, Y. (1995), «Controlling the False Discovery Rate», *JRSS-B* 57(1), 289–300. **[V]**
  Control de la tasa de descubrimientos falsos; Barras, Scaillet y Wermers (2010, *Journal of Finance* 65(1),
  179–216) lo aplican a alfas de fondos **[V]**, y Andrikogiannopoulou y Papakonstantinou (2019, *Journal of
  Finance* 74(5)) muestran el sesgo del estimador FDR con baja potencia **[V-res]**: advertencia pertinente, porque
  con 97 ventanas la potencia por regla es baja.

## 6. Filtros condicionales al régimen, meta-etiquetado y mecanismos de microestructura

- López de Prado (2018), cap. 3 **[NV]** y Joubert, J. F. (2022), «Meta-Labeling: Theory and Framework»,
  *Journal of Financial Data Science* 4(3), 31–44 **[V-res]**: el modelo secundario decide si actuar sobre la
  señal primaria y con qué tamaño; separa dirección de tamaño. Nuestro filtro es un meta-etiquetador **simbólico**.
- Ang, A. y Timmermann, A. (2012), «Regime Changes and Financial Markets», *Annual Review of Financial Economics*
  4, 313–337. **[V]** Los regímenes de volatilidad son los más identificables y su detección va con retraso. Por eso
  nuestras condiciones de régimen son **instantáneas y locales** (volatilidad EWMA relativa a su nivel reciente,
  spread, profundidad), no estados latentes estimados.
- Nystrup, P., Madsen, H. y Lindström, E. (2017–2020), modelos de Markov ocultos para asignación por regímenes.
  **[NV]**
- Cont, R., Kukanov, A. y Stoikov, S. (2014), «The Price Impact of Order Book Events», *Journal of Financial
  Econometrics* 12(1), 47–88 (arXiv 1011.6402). **[V]** El OFI de nivel 1 explica linealmente el cambio de precio
  a corto plazo con pendiente inversamente proporcional a la **profundidad**. Base de T3 y de la hipótesis «el OFI
  solo paga con cola fina».
- Gould, M. D. y Bonart, J. (2016), «Queue Imbalance as a One-Tick-Ahead Price Predictor in a Limit Order Book»,
  arXiv 1512.03492 (*Market Microstructure and Liquidity*, 2016 **[NV]** para la referencia de revista). **[V]**
  Regresión logística de la dirección del siguiente movimiento del mid sobre el desequilibrio de colas en 10
  acciones del Nasdaq; mucho mejor en acciones de **tick grande** (spread pegado a 1 tick). Base de T5 y de la
  hipótesis «el desequilibrio solo paga con spread de 1 tick y cola fina en el lado contrario».
- Huth, N. y Abergel, F. (2011/2014), «High frequency lead/lag relationships – Empirical facts», arXiv 1111.7103
  (*Journal of Empirical Finance* 2014 **[NV]**). **[V]** El líder (futuro) predice ~60 % del siguiente movimiento
  del rezagado, pero una estrategia de órdenes de mercado **no gana por el spread**; el efecto se intensifica en
  torno a eventos. Base de T4 y de la hipótesis «el adelanto del perp paga solo tras ráfagas de volatilidad».
- Hayashi, T. y Yoshida, N. (2005), «On covariance estimation of non-synchronously observed diffusion
  processes», *Bernoulli* 11(2). **[NV]** Estimador usado en xover para β_HY.
- Stoikov, S. (2018), «The micro-price: a high-frequency estimator of future prices», *Quantitative Finance*.
  **[NV]** Justifica `micro_bp` como rasgo de confirmación.
- Alexander, C., Heck, D. y Kaeck, A. (2021), «The Role of Binance in Bitcoin Volatility Transmission», arXiv
  2107.00298. **[V-res]** El perpetuo de Binance (margen en USDT) es la fuente principal de transmisión de
  volatilidad realizada; apoya la relevancia del adelanto perp→spot.
- «Price Discovery in Cryptocurrency Markets», arXiv 2506.08718 (2025). **[V-res]** Adelanto de decenas de ms
  del futuro de CME sobre el spot de Binance en un evento; evidencia de que el lead-lag en cripto es muy corto.

## 7. Lo que se toma para el diseño

| Decisión de diseño | Fuente |
|---|---|
| Reglas booleanas tipadas (predicado = rasgo ⋚ cuantil; conjunción/disyunción/negación; profundidad ≤ 3) | Allen–Karjalainen 1999; 2601.22119 |
| Penalización por complejidad en la fitness y frente precisión–complejidad | Koza 1992; PySR; 2608.01789 |
| Fitness robusta entre ventanas (cota inferior de la media, no la media) y selección por casos | La Cava et al. 2016; 2608.01789 |
| No optimizar la PnL neta cruda como única fitness (trampa de ejecución); rotación como descriptor del archivo | GoAnt 2609.08719 |
| Archivo MAP-Elites con descriptores sin etiqueta (señales ejecutadas por ventana, complejidad) | Mouret–Clune 2015; GoAnt |
| Registrar **todas** las evaluaciones (matriz pruebas × ventanas) para CSCV/PBO y DSR con N efectivo | Bailey et al. 2017; Bailey–LdP 2014; AFML |
| Validación interna solo con CV purgada por días con embargo, en 21 sep–15 oct | AFML cap. 7; regla 2 de CONTEXT.md |
| Umbral exigente de significación y recorte no lineal del SR | Harvey–Liu–Zhu 2016; Harvey–Liu 2015 |
| Hipótesis de mecanismo fijadas a priori y probadas con Romano–Wolf, además de la búsqueda ciega | Romano–Wolf 2005; CKS 2014; Gould–Bonart 2016; Huth–Abergel 2011 |
| Condiciones de régimen instantáneas (vol relativa, spread, profundidad), no estados latentes | Ang–Timmermann 2012 |
| Informar presupuesto de evaluaciones y varias semillas de búsqueda | 2609.19799; GoAnt |
| Sin LLM en el bucle de búsqueda | §3 (riesgo de sobreajuste narrativo) |
