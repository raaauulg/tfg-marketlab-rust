# Estado del arte para un filtro de señales por refuerzo (track2-rl)

Revisión hecha el 15 de noviembre de 2026 para el estudio mlfilter (filtrado de T3/T4/T5 en BTCUSDT spot con
comisión VIP9 y evaluación en R1/R2/R3). Se consultaron arXiv/alphaXiv y la web.

**Leyenda de verificación.** Cada entrada lleva una marca:

- **[V-pdf]** texto del artículo leído (al menos las secciones citadas).
- **[V-abs]** ficha de arXiv comprobada (título, autores, año) el 15 nov 2026.
- **[V-sec]** título, autores e identificador vistos en resultados de búsqueda o en la bibliografía de otro artículo
  verificado; el contenido se resume a partir del resumen o de una fuente secundaria.
- **[NV]** no verificado en línea (libro, actas sin versión arXiv o cita de memoria). Usar con cautela.

Las conclusiones operativas para nuestro diseño van en §7.

---

## 1. Bandidos contextuales para decidir si se ejecuta una señal

**Marco.** Decidir, señal a señal, entre «ejecutar» y «abstenerse» (y con qué tamaño u horizonte) es un problema de
*policy learning* con una acción de referencia segura (no operar, recompensa 0). Cuando la recompensa de todas las
acciones es observable a partir de los datos, el problema es de información completa (aprendizaje sensible al coste);
cuando solo se observa la recompensa de la acción tomada, es un bandido contextual con retroalimentación parcial y
hacen falta correcciones por propensión o modelos de recompensa.

- Li, Chu, Langford y Schapire (2010), *A contextual-bandit approach to personalized news article recommendation*,
  WWW 2010, arXiv:1003.0146. **[V-abs]** Algoritmo lineal con intervalos de confianza (conocido como LinUCB) y, muy
  relevante aquí, un protocolo de evaluación *offline* por reproducción (*replay*) de registros con tráfico aleatorio.
- Agrawal y Goyal (2012–2014), *Thompson sampling for contextual bandits with linear payoffs*, arXiv:1209.3352.
  **[V-abs]** Muestreo de Thompson con pagos lineales; alternativa bayesiana al LinUCB con garantías de regret.
- Dudík, Langford y Li (2011), *Doubly robust policy evaluation and learning*, ICML 2011, arXiv:1103.4601. **[V-abs]**
  Estimador doblemente robusto (modelo de recompensa + modelo de propensión) para evaluar y aprender políticas a partir
  de registros de bandido. Es la herramienta estándar para evaluar un filtro con datos registrados cuando la señal
  base no ejecutó todas las alternativas (nuestro caso en R3).
- Swaminathan y Joachims (2015), *Counterfactual risk minimization: learning from logged bandit feedback*,
  arXiv:1502.02362. **[V-abs]** Principio CRM: ponderación por propensión más penalización de la varianza del
  estimador; algoritmo POEM. Justifica elegir políticas por cotas inferiores y no por la media puntual.
- Sawarni, Jin, Whitehouse y Syrgkanis (2025–2026), *Policy learning with abstention*, arXiv:2510.19672 (v3, enero
  2026). **[V-pdf]** Formalizan el aprendizaje de políticas con una opción de abstención que recibe una pequeña
  recompensa aditiva; un aprendiz en dos etapas (conjunto de políticas casi óptimas y abstención donde discrepan)
  obtiene regret rápido O(1/n) con propensiones conocidas y lo extiende con un objetivo doblemente robusto. Conectan
  la abstención con la robustez a cambios de distribución (abstenerse equivale a optimizar el peor caso en una bola
  de Wasserstein) y con la mejora segura de políticas respecto a una referencia (prueba de hipótesis con cota
  inferior de confianza). Enlazan con la clasificación con opción de rechazo de Chow (1970) **[V-sec]**.
- *Pessimistic risk-aware policy learning in contextual bandits* (2026), arXiv:2605.15620. **[V-sec]** Aprendizaje
  pesimista de políticas óptimas bajo criterios de riesgo generales a partir de registros.
- *Improved offline contextual bandits with second-order bounds: betting and freezing* (2025), arXiv:2502.10826.
  **[V-sec]** Cotas de segundo orden para selección y aprendizaje de políticas fuera de línea.
- Zeng et al. (2026), *When is inaction a mistake? Continuation-aware auditing of PPO trading policies*,
  arXiv:2609.12536. **[V-pdf]** Auditoría en cuatro etapas de la inacción de políticas PPO congeladas: ocupación,
  proyección a la información disponible, desviaciones aisladas con continuación de la política titular y despliegue
  repetido de reglas alternativas. En simulación lineal–gaussiana, el 99,3 % de la «ventaja perdida» por no operar
  se revierte cuando la política titular retoma el control; en una reproducción histórica de BTCUSDT (minutos), una
  intervención congelada mejora 135 pb diarios netos sobre 50 políticas PPO, casi todo por menor rotación (el bruto
  cambia −3,7 pb/día y los costes bajan 138,7 pb/día). Recuerdan que la referencia «siempre plano» vale cero por
  definición y que las ganancias relativas no establecen rentabilidad absoluta.
- Mguni et al. (2023), *Timing is everything: learning to act selectively with costly actions and budgetary
  constraints*, ICLR 2023. **[V-sec]** RL con acciones costosas: aprender cuándo merece la pena actuar.
- Davis y Norman (1990) y de Lataillade, Deremble, Potters y Bouchaud (2012), *Optimal trading with linear costs*.
  **[V-sec]** Con costes proporcionales la política óptima tiene una banda de no operación: las señales débiles no
  justifican la rotación. Es la versión de control estocástico de nuestro umbral de ejecución.
- López de Prado (2018), *Advances in Financial Machine Learning*, Wiley (meta-etiquetado, triple barrera, CV
  purgado con embargo). **[NV, libro]** Base conceptual de la pista track0 y de nuestra validación interna.

**Lectura para track2-rl.** En R1 y R2 el mercado no reacciona a la estrategia, de modo que la recompensa de *todas*
las alternativas (abstenerse, ejecutar con cualquier horizonte) se puede calcular desde la cinta: no hay problema de
retroalimentación parcial y el «bandido» es aprendizaje sensible al coste con información completa (método directo,
sin ponderación por propensión). La retroalimentación parcial y el impacto propio solo aparecen en R3.

## 2. RL fuera de línea sobre señales registradas (CQL, IQL, Decision Transformer)

- Kumar, Zhou, Tucker y Levine (2020), *Conservative Q-learning for offline reinforcement learning*, arXiv:2006.04779.
  **[V-abs]** Regularizador que hace que la Q aprendida sea una cota inferior del valor real, contra la
  sobreestimación por desplazamiento de distribución.
- Kostrikov, Nair y Levine (2021), *Offline reinforcement learning with implicit Q-learning*, arXiv:2110.06169.
  **[V-abs]** Evita evaluar acciones fuera del conjunto de datos: regresión de expectiles para V y extracción de la
  política por clonación ponderada por ventaja.
- Chen et al. (2021), *Decision Transformer: reinforcement learning via sequence modeling*, arXiv:2106.01345.
  **[V-abs]** RL como modelado de secuencias condicionado al retorno deseado.
- Caunhye y Jeewa (2025), *A comparison between Decision Transformers and traditional offline RL algorithms*,
  arXiv:2511.16475. **[V-sec]** En control continuo, los métodos basados en valor (CQL, IQL) resisten mejor con
  recompensas densas y datos de buena calidad; CQL es el más estable entre calidades de datos.
- Yun (2024), *Pretrained LLM adapted with LoRA as a Decision Transformer for offline RL in quantitative trading*,
  arXiv:2411.17900. **[V-sec]** DT inicializado con GPT-2 frente a CQL, IQL y clonación de comportamiento; no es un
  estudio de libro de órdenes.
- *Diverse transformer decoding for offline RL using financial algorithmic approaches* (Intel/Technion, 2025),
  arXiv:2502.10473. **[V-sec]**
- Hambly, Xu y Yang (2021–2023), *Recent advances in reinforcement learning in finance*, arXiv:2112.04553. **[V-abs]**
  Panorámica de RL en ejecución, creación de mercado, carteras, cobertura y enrutamiento.
- Pippas, Turkay y Ludvig (2025), *The evolution of reinforcement learning in quantitative finance: a survey*, ACM
  Computing Surveys 57(11). **[V-sec]** Subraya ruido, no estacionariedad y dificultades de evaluación.
- *Machine learning-based Bitcoin trading under transaction costs: evidence from walk-forward forecasting* (Univ. de
  Varsovia, 2026), arXiv:2606.00060. **[V-sec]** Pregunta si las predicciones de retornos horarios de BTC-USDT
  sobreviven a los costes de transacción; el marco (walk-forward, costes explícitos) es el mismo que el nuestro a
  otra escala temporal.

**Lectura para track2-rl.** No hay comparativas publicadas de CQL/IQL/DT sobre datos de libro de órdenes. La evidencia
general (Caunhye y Jeewa) favorece los métodos conservadores basados en valor con recompensas densas, que es nuestro
caso (recompensa neta por operación). El DT exige secuencias largas y cómputo que no aporta nada evidente a una
decisión por evento con 16–24 rasgos.

## 3. RL para creación de mercado y ejecución en simuladores de agentes

**Simuladores y marcos.**

- Amrouni, Moulin, Vann, Vyetrenko, Balch y Veloso (2021), *ABIDES-Gym: Gym environments for multi-agent discrete
  event simulation and application to financial markets*, arXiv:2110.14771 (DOI ACM 10.1145/3490354.3494433).
  **[V-abs]** Envoltorio Gym sobre ABIDES-Markets con dos entornos (inversor diario y ejecución).
- Frey et al. (2023), *JAX-LOB: a GPU-accelerated limit order book simulator to unlock large scale reinforcement
  learning for trading*, ICAIF 2023, arXiv:2308.13289. **[V-sec]** Simulador de libro en JAX con aceleración de al
  menos 7× frente a CPU; demostración con ejecución óptima.
- Mohl, Frey et al. (2025), *JaxMARL-HFT: GPU-accelerated large-scale multi-agent reinforcement learning for
  high-frequency trading*, ICAIF 2025, arXiv:2511.02136. **[V-sec]** Entorno multiagente sobre JAX-LOB y JaxMARL;
  hasta 240× menos tiempo de entrenamiento; agentes de ejecución y creación de mercado con PPO independiente sobre un
  año de órdenes (≈400 M), que superan a referencias estándar «con espacios de acción y recompensas cuidadosamente
  diseñados».
- *ABIDES-MARL: a multi-agent RL environment for optimal execution with endogenous liquidity* (ETH Zúrich, 2025),
  arXiv:2511.02016. **[V-sec]** Cuando los creadores de mercado se adaptan estratégicamente, tratar el impacto como
  exógeno es una mala especificación estructural; la liquidez es endógena.
- Nagy et al. (2023), *Generative AI for end-to-end limit order book modelling*, arXiv:2309.00638. **[V-abs]**
  Generador autorregresivo de mensajes del libro con red de espacio de estados, acoplado a un simulador en JAX.
- Li et al. (2024–2025), *MarS: a financial market simulation engine powered by generative foundation model*, ICLR
  2025, arXiv:2409.07486. **[V-sec]** Simulador generativo de Microsoft; informa de una respuesta con forma de raíz
  cuadrada a órdenes TWAP inyectadas.
- Nagy et al. (2025), *LOB-Bench*, ICML 2025. **[V-sec]** Comparación distribucional de flujos generados frente a
  datos reales.
- Jain et al. (2024), *Limit order book simulations: a review*, arXiv:2402.17359 (JP Morgan/UCL). **[V-sec]**
- Noble, Rosenbaum y Souilmi (2026), *Bridging the reality gap in limit order book simulation*, arXiv:2603.24137.
  **[V-pdf]** Simulador *queue-reactive* proyectado sobre (desequilibrio, spread), con tiempos entre eventos no
  exponenciales (modo en la latencia de ida y vuelta del exchange, ≈29 µs, carreras de latencia) y un mecanismo de
  retroalimentación con núcleo de potencia que reproduce el impacto cóncavo y la reversión parcial. Dos lecciones
  directas: (i) la probabilidad de llenado de una orden agresiva debería *decrecer* con la fuerza de la señal, porque
  una señal fuerte la comparten más competidores; (ii) un simulador que excluye el propio impacto «sobreestima
  sistemáticamente la rentabilidad, precisamente en el régimen agresivo» (su caso de estudio es una estrategia de
  desequilibrio L1 como nuestra T5).

**Agentes.**

- Nevmyvaka, Feng y Kearns (2006), *Reinforcement learning for optimized trade execution*, ICML 2006. **[NV]**
  Primer RL de ejecución sobre libros reales.
- Ning, Lin y Jaimungal (2018–2020), *Double deep Q-learning for optimal execution*, arXiv:1812.06600. **[V-abs]**
- Spooner, Fearnley, Savani y Koukorinis (2018), *Market making via reinforcement learning*, AAMAS 2018,
  arXiv:1804.04216. **[V-abs]** TD con codificación por teselas y recompensa con penalización de inventario.
- Hafsi y Vittori (2024–2025), *Optimal execution with reinforcement learning*, arXiv:2411.06389. **[V-abs]** Agente
  de ejecución entrenado en ABIDES con rasgos del libro; supera a estrategias estándar.
- *Reinforcement learning-based market making as a stochastic control on non-stationary LOB dynamics* (USP, 2025),
  arXiv:2509.12456. **[V-sec]**
- *Reinforcement learning with Hawkes-structured networks for market making* (JP Morgan/Imperial, 2026),
  arXiv:2610.16524; *Robust market making with Hawkes order flow and price impact via adversarial RL* (2026),
  arXiv:2609.22785; *Deep learning of robust market making under regime-switching order flow* (SNS Pisa, 2026),
  arXiv:2609.11614; *Multi-level market making with RL* (2026), arXiv:2608.18195. **[V-sec]** Tendencia 2026:
  flujo de órdenes con dependencia temporal (Hawkes, regímenes) y entrenamiento adversario para robustez.
- *Towards robust reinforcement learning market making: lessons from loss function experimentation* (UBC, 2026),
  arXiv:2611.09012. **[V-sec]** Experimentos con la función de pérdida para estabilizar el entrenamiento.
- *Optimal regret for online market making with limit order book* (Politecnico di Milano, 2026), arXiv:2610.09691.
  **[V-sec]** Aprendizaje en línea con garantías de regret.

## 4. Transferencia sim-to-real y aleatorización de dominio

- Peng et al. (2017), *Sim-to-real transfer of robotic control with dynamics randomization*, arXiv:1710.06537.
  **[V-sec]** Origen de la aleatorización de dinámica en robótica.
- *Statistical guarantees for offline domain randomization* (Berkeley/Polytechnique, 2025), arXiv:2506.10133.
  **[V-sec]** Garantías estadísticas para la aleatorización de dominio con datos fuera de línea.
- *Regularised RL improves sim-to-real transfer* (Mila/McGill, 2026), arXiv:2610.32855. **[V-sec]** La
  regularización (entropía, etc.) tiene garantías de robustez que facilitan la transferencia.
- Vyetrenko et al. (2019), *Get Real: realism metrics for robust limit order book market simulations*,
  arXiv:1912.04941. **[V-abs]** Catálogo de métricas de realismo; «los mercados simulados siguen difiriendo
  sustancialmente de los reales». El estudio 1 de este laboratorio encontró lo mismo en R3 (VPIN 0,21 frente a 0,37).
- Nigmatulin, Mohl, Frey et al. (2026), *LOB-Impact Benchmark: emergent market impact in generative limit order book
  models*, ICAIF 2026, arXiv:2610.27100. **[V-pdf]** «Si un simulador fija mal el impacto, los agentes aprenden
  políticas óptimas en el simulador pero erróneas en el mercado real». Inyectan metaórdenes en cinco generadores
  neuronales sobre cinco acciones del NASDAQ: el impacto emerge, pero con exponentes 0,63–1,21 (frente a 0,5 de la ley
  de raíz cuadrada), amplitudes Y = 2,2–8,6 (frente a ≈0,5 empírico) y *sin relajación* tras la ejecución. Proponen
  medir la fidelidad interactiva por separado de la distribucional (la correlación entre ambas clasificaciones es
  inestable y a menudo negativa) y un control «ciego» para separar el impacto mecánico del inducido.
- Noble, Rosenbaum y Souilmi (2026), arXiv:2603.24137. **[V-pdf]** Receta «proyectar, estimar, validar, adaptar»; la
  rentabilidad de las estrategias de caso de estudio «se vuelve muy sensible a los parámetros de ejecución».
- Teurlings (2025), *Reinforcement learning with self-play and domain randomisation for robust market making*,
  tesis de máster, TU Delft. **[V-sec]** Aleatorización de dominio y autojuego en ABIDES-Gym. Tesis, no revisada.
- *An interactive simulation framework by ensemble imitation learning agents for training robust trading policies*
  (AAAI 2025). **[V-sec]** Simulador interactivo a partir de agentes imitados en regímenes históricos distintos.
- *Bayesian robust financial trading with adversarial synthetic market data* (NTU/Beihang, 2026), arXiv:2601.17008.
  **[V-sec]**
- *Robust reinforcement learning in finance: modeling market impact with elliptic uncertainty sets* (Maryland, 2025),
  arXiv:2510.19950. **[V-sec]** Los agentes entrenados con datos históricos (sin reacción del precio) se despliegan
  en mercados que sí reaccionan; proponen conjuntos de incertidumbre sobre el impacto. Es exactamente la diferencia
  R2 → R3 de este estudio.
- *Realistic market impact modeling for reinforcement learning trading environments* (2026), arXiv:2603.29086.
  **[V-sec]** Los entornos abiertos asumen costes nulos o fijos y los agentes aprenden conductas que fallan en real.

## 5. Recompensas sensibles al riesgo y conscientes del coste

- Tamar, Glassner y Mannor (2014), *Optimizing the CVaR via sampling*, arXiv:1404.3862. **[V-abs]** Gradiente del
  CVaR como esperanza condicional; estimador por razón de verosimilitud.
- FinRL-DeepSeek (2025), arXiv:2502.07393. **[V-sec]** PPO con restricción de CVaR (CPPO) para agentes de trading.
- *Risk-sensitive actor-critic with static spectral risk measures for online and offline RL* (York, 2025),
  arXiv:2507.03900; *Provably efficient risk-sensitive offline RL via optimized certainty equivalents* (2026),
  arXiv:2610.21870; *Decoupling time and risk: risk-sensitive RL with general discounting* (2026), arXiv:2602.04131.
  **[V-sec]** RL distribucional y medidas de riesgo espectrales, también fuera de línea.
- *FR-LUX* (2025), arXiv:2510.02986. **[V-sec]** RL de ejecución con costes proporcionales y de impacto en la
  recompensa; deriva bandas de inacción de los costes proporcionales.
- Swaminathan y Joachims (2015) **[V-abs]** (penalización de varianza) y Sawarni et al. (2025) **[V-pdf]** (abstención
  como cobertura ante desplazamientos de distribución), ya citados.
- Gatheral (2010), *No-dynamic-arbitrage and market impact*, Quantitative Finance. **[V-sec]** Convención de impacto
  que ya usa el R2 de xover (la orden paga la mitad de su propio impulso).
- Estudio 1 de este laboratorio (xover, RESULTS.md §7): las variantes M2fa que tienen en cuenta la comisión reducen
  las pérdidas en un orden de magnitud sobre todo por rotación.

## 6. Escollos documentados

**Sobreajuste al simulador.**

- Nigmatulin et al. (2026) **[V-pdf]**: impacto demasiado empinado y sin relajación → «un simulador así puede premiar
  programas de ejecución que un libro real castigaría».
- Noble, Rosenbaum y Souilmi (2026) **[V-pdf]**: sin impacto propio el simulador sobreestima la rentabilidad en el
  régimen agresivo; con carreras de latencia, la probabilidad de llenado cae con la fuerza de la señal.
- Vyetrenko et al. (2019) **[V-abs]**; estudio 1 (xover): el término dominante de R3 − R1 es la fidelidad del
  mercado simulado, R3 absorbe 50 BTC casi sin coste y la agrupación del signo de las órdenes es más débil que en la
  cinta real. Un filtro entrenado en R3 puede aprender a aprovechar esa benignidad.
- *What do foundation models for market microstructure learn? A controlled study with synthetic LOBs* (JP Morgan,
  2026), arXiv:2610.20104 y *Do LLMs understand limit order book dynamics?* (2026), arXiv:2608.23706. **[V-sec]**
  Los modelos generativos reproducen secuencias válidas pero su modelo implícito del mundo falla en contrafactuales.

**Colusión y conductas supracompetitivas en mercados compartidos.**

- Dou, Goldstein y Ji (2025), *AI-powered trading, algorithmic collusion, and price efficiency*, NBER WP 34054 (R&R
  en American Economic Review). **[V-sec]** Especuladores informados con aprendizaje por refuerzo sostienen
  beneficios colusorios sin acuerdo ni comunicación, por estrategias de gatillo de precio o por sesgo de «sobrepoda»
  en el aprendizaje; es un resultado de modelo y simulación, no evidencia de mercados reales.
- *When AI trading agents compete: adverse selection of meta-orders by RL-based market making* (2025),
  arXiv:2510.27334. **[V-sec]** Creadores de mercado RL en un libro Hawkes aprenden a seleccionar adversamente a
  los agentes de frecuencia media: la respuesta de los demás agentes es parte del entorno.
- *Agentic limit order books: phase transitions and market impact* (2026), arXiv:2609.31260. **[V-sec]** Dinámica
  macroscópica de libros poblados solo por agentes RL.
- ABIDES-MARL (2025) **[V-sec]**: liquidez endógena cuando los demás se adaptan.

**Varianza de semilla y evaluación en RL profundo.**

- Henderson et al. (2018), *Deep reinforcement learning that matters*, AAAI 2018, arXiv:1709.06560. **[V-abs]** La
  no determinación de los entornos y la varianza intrínseca de los métodos hacen difícil interpretar los resultados;
  proponen pautas de reporte.
- Agarwal et al. (2021), *Deep reinforcement learning at the edge of the statistical precipice*, NeurIPS 2021,
  arXiv:2108.13264. **[V-sec]** Con pocas corridas por tarea hay que informar intervalos, perfiles de rendimiento y
  agregados robustos (media intercuartílica); biblioteca rliable.
- Zeng et al. (2026) **[V-pdf]**: 50 semillas de PPO para una sola configuración; 11/50 políticas «falsamente
  inactivas» en el régimen de coste alto.
- Mohl et al. (2025) **[V-sec]**: los agentes superan las referencias solo «con espacios de acción y recompensas
  cuidadosamente diseñados».

## 7. Consecuencias para el diseño de track2-rl

1. **Información completa en R1/R2, parcial en R3.** La cinta real no reacciona, así que para cada evento de señal se
   puede valorar cualquier alternativa (abstenerse; ejecutar y salir a 1, 2, 5, …, 600 s; salir por reversión). El
   aprendizaje fuera de línea sobre R2 es aprendizaje sensible al coste con método directo y evaluación exacta; los
   estimadores por propensión (Dudík et al.; Swaminathan y Joachims) solo se necesitan con registros de R3.
2. **La abstención es la acción por defecto y el listón.** Con comisión de ida y vuelta de 4,6 pb, la regla de
   rechazo de Chow/banda de no operación dice: ejecutar solo si la esperanza condicional del bruto supera 4,6 pb más
   un margen. La política «nunca operar» vale 0 pb y ya supera a las señales sin filtrar; por eso el criterio de éxito
   debe ser **neto positivo con intervalo que excluya 0**, no «mejor que sin filtro» (Zeng et al.).
3. **El horizonte es parte de la acción.** El análisis de punto de equilibrio (DISENO.md §1) muestra que, con los
   horizontes base (1–5 s), ni un oráculo cubre la comisión; la única palanca con esperanza es alargar o acortar la
   permanencia según el contexto. El problema es de varios brazos (abstener, H ∈ rejilla, salida por reversión).
4. **Pesimismo en la selección.** Al elegir entre muchos brazos con estimaciones ruidosas, la media puntual sufre la
   maldición del optimizador: usar cotas inferiores (CRM, CQL/IQL) y seleccionar la política final por la cota
   inferior bootstrap por días de la PnL neta en desarrollo.
5. **Secuencialidad.** Con una posición a la vez, una permanencia larga bloquea señales posteriores. Como el valor
   medio de una señal es ≈0 tras comisiones, el coste de oportunidad es pequeño y el bandido es una buena
   aproximación; se comprueba con IQL/CQL sobre el MDP (estado = rasgos, posición, tiempo en posición).
6. **Transferencia R2 ↔ R3 como pregunta central.** Entrenar en R2 (cinta real, sin reacción) y en R3 (agentes, con
   impacto y respuesta) y evaluar cruzado. Esperable según Nigmatulin et al. y el estudio 1: una política entrenada en
   R3 puede aprender a explotar la benignidad del simulador (absorbe tamaño, poca agrupación de flujo). La
   aleatorización de dominio aquí es entrenar sobre la unión de entornos y sobre perturbaciones de comisión/latencia.
7. **Semillas e intervalos.** Al menos cinco semillas por aprendiz estocástico; intervalos bootstrap por días (22
   días en evaluación, 25 en desarrollo); métricas robustas (mediana/IQM) además de la media.
8. **Inferencia en CPU dentro del bucle.** La decisión ocurre a lo sumo una vez por segundo y por señal; modelos de
   árboles o MLP pequeños predicen en ≲1 ms por llamada en un hilo (T6 de xover: 0,7 ms). Se medirá y se informará.
