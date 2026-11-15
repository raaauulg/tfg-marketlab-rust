# 04 — Métricas y metodología estadística para el experimento de cruce de rankings (R1 / R2 / R3 / R3-sombra)

*Investigación bibliográfica, sin código ni experimentos. Fecha: 2026-11-11. Contexto: `CONTEXT.md`.*

## 0. Resumen ejecutivo

- **Métrica sobre la que se ordena:** la **PnL neta media por ventana de 6 h** con tamaño e inventario fijos, expresada en bp sobre un nocional de referencia. El Sharpe por ventana, los bp por operación y los *markouts* se reportan como métricas secundarias o de diagnóstico, pero no se ordena por ellas. Ordenar por Sharpe con pocas observaciones es mucho más inestable que ordenar por rentabilidad total (Xue 2026, ver §1).
- **Inferencia sobre los rankings, con dos objetivos que hay que separar.** (a) *Condicional a las estrategias:* ¿es estable el orden de **estas** estrategias? Se responde con un bootstrap por bloques de tiempo, pareado entre entornos. (b) *Poblacional:* ¿predice R1 a R3 para estrategias "de este tipo"? Lo limita el número de estrategias S. Con S = 12 un Spearman de 0,6 tiene un IC95 % de aproximadamente [0,0; 0,88], así que el resultado no es concluyente. Con S = 20 el IC pasa a [0,20; 0,83].
- **Techo de ruido.** Antes de interpretar ρ(R1, R3) hay que medir la fiabilidad de cada ranking dentro de su propio entorno (correlación entre mitades de las ventanas). El ρ observado entre entornos no puede superar √(fiab₁·fiab₃).
- **Descomposición telescópica pareada.** Para cada estrategia y ventana, R3 − R1 = (R2 − R1) + (R3sh − R2) + (R3 − R3sh). Gracias al simulador determinista, R3 y R3-sombra pueden usar la **misma semilla**, de modo que la diferencia R3 − R3sh aísla exactamente el impacto propio de la estrategia (números aleatorios comunes). Es el mismo diseño que el "control ciego" del *LOB-Impact Benchmark* (Nigmatulin et al. 2026).
- **Mínimos:** S ≥ 16 estrategias, mejor 20, heterogéneas a propósito. W ≥ 80 ventanas de evaluación fuera de muestra, unos 20 días en al menos tres semanas. Hipótesis confirmatorias preregistradas (como mucho 4, con Holm). Todo lo demás se declara exploratorio.

---

## 1. Métricas por estrategia adecuadas para HFT (100 ms – minutos)

### 1.1 Lista de métricas y su función

| Métrica | Definición operativa | Función |
|---|---|---|
| **PnL neta por ventana** | PnL marcada a mercado al final de la ventana (inventario liquidado al mid o con coste de cruce), tras comisión (10 bp por defecto) | **Métrica principal de ranking** |
| PnL bruta | La misma sin comisión ni impacto | Necesaria para R1 y para separar el coste |
| bp por operación (edge) | PnL neta / nocional negociado | Distingue la estrategia "buena con poco volumen" de la "mediocre con mucho volumen" |
| Sharpe por ventana | media / desviación de la PnL por ventana de 6 h, **sin anualizar** (o anualizado solo como ilustración) | Secundaria |
| Tasa de llenado | órdenes pasivas llenadas / enviadas, y llenado parcial | Diagnóstico de fidelidad: es la métrica que más cambia entre R1/R2 (llenado supuesto) y R3 (cola endógena) |
| *Markouts* a 1 s, 10 s y 60 s | m_τ = lado · (mid_{t+τ} − p_fill)/p_fill en bp, media ponderada por volumen | Selección adversa. Una curva m_τ negativa y creciente en valor absoluto indica flujo tóxico (Cartea, Jaimungal y Penalva 2015) |
| *Implementation shortfall* | (p_ejec − mid_llegada)·lado, más coste de oportunidad de lo no ejecutado (Perold 1988) | Para estrategias tomadoras y de ejecución |
| Riesgo de inventario | \|inventario\| medio ponderado por tiempo, máximo, y tiempo por encima del límite | Explica PnL "de dirección" frente a PnL "de spread" |
| Drawdown máximo intraventana | sobre la PnL marcada a mercado a 1 s | Secundaria (con 6 h es muy ruidosa) |
| Turnover y participación | nocional / volumen de mercado en la ventana | **Covariable obligatoria**: los cambios de ranking al añadir costes los explica sobre todo el turnover (Xue 2026) |
| Curva de capacidad | PnL neta en función del multiplicador de tamaño (1×, 2×, 5×, 10×) | Barata en R2 (paramétrica) y cara en R3 (endógena). La forma de la curva de R3 frente a la de R2 es una medida directa de la fidelidad del modelo de impacto (ley de la raíz cuadrada, Almgren y Chriss 2001; Nigmatulin et al. 2026) |

### 1.2 ¿Sharpe a qué frecuencia?

- La unidad estadística natural es la **ventana de 6 h**: es la unidad de remuestreo y también la de corrida en R3. Calcular el Sharpe sobre PnL a 1 s y escalar por √N supone independencia, y en HFT eso es falso por la autocorrelación del inventario y del régimen. Lo (2002) muestra que la autocorrelación sesga mucho el factor de anualización ([Lo 2002, FAJ](https://doi.org/10.2469/faj.v58.n4.2453)).
- Para comparar Sharpe entre dos estrategias se usa la prueba robusta HAC/bootstrap de Ledoit y Wolf (2008) ([JEF](https://doi.org/10.1016/j.jempfin.2008.03.002)).
- Si se reporta un "Sharpe ganador", conviene acompañarlo del **Probabilistic Sharpe Ratio** y del **Deflated Sharpe Ratio**, que corrigen por asimetría, curtosis y número de pruebas (Bailey y López de Prado, [SSRN 1821643](https://ssrn.com/abstract=1821643) y [SSRN 2460551](https://ssrn.com/abstract=2460551)).

### 1.3 Por qué ordenar por PnL neta y no por Sharpe

Xue (2026) hace con 12 políticas el mismo experimento que nosotros planteamos: la misma estrategia en 6 regímenes de ejecución, sobre rutas pareadas. Encuentra que la concordancia entre ranking ideal y ranking con fricción cae a **τ_b = 0,21 (IC bootstrap [0,00; 0,52])** si se ordena por Sharpe, frente a 0,70 si se ordena por rentabilidad total en el mismo régimen. La razón es que la desviación típica estimada con pocas observaciones es muy sensible a los llenados. Además, los cambios de ranking se concentran **entre terciles de turnover**, y el autor recomienda "re-ejecutar el tablero, no ajustar puntuaciones a posteriori" ([arXiv 2610.05077](https://www.alphaxiv.org/abs/2610.05077)).

Nuestro diseño ya cumple esa recomendación. Lo que hay que añadir es el turnover como covariable: correlación parcial y ranking dentro de cada tercil.

---

## 2. Concordancia de rankings y su incertidumbre

### 2.1 Medidas

1. **Spearman ρ_s** sobre las medias por estrategia, con rangos medios en caso de empate. Es la medida titular, por continuidad con la literatura *sim2real*: el SRCC de Kadian et al. (2020) es exactamente "correlación entre el rendimiento en simulación y en realidad de n métodos". En ese trabajo, con n = 9, el SRCC era de solo 0,18–0,60 y había 9 inversiones de orden ([arXiv 1912.06321](https://www.alphaxiv.org/abs/1912.06321)).
2. **Kendall τ_b** (corrige empates; Kendall 1945, [Biometrika](https://doi.org/10.1093/biomet/33.3.239)). Se interpreta mejor que ρ: (1 + τ)/2 es la probabilidad de que un par se ordene igual en los dos entornos. Se reporta también el **número de inversiones de pares**.
3. **Medidas ponderadas hacia arriba**, porque lo que importa en la práctica es quién está en cabeza:
   - **Rank-Biased Overlap (RBO)** (Webber, Moffat y Zobel 2010, [ACM TOIS](https://doi.org/10.1145/1852102.1852106)). Con p = 0,8, el 86 % del peso recae en las 5 primeras posiciones; es un valor razonable para S ≈ 16–20. Se reporta RBO_ext.
   - **τ ponderado de Vigna** (2015), que admite empates ([arXiv 1404.3325](https://arxiv.org/abs/1404.3325)).
   - **Jaccard top-3 / top-5**, como hace Xue (2026).
4. **Métrica de decisión: arrepentimiento por selección.** Regret₁→₃ = max_s R3(s) − R3(argmax_s R1(s)), junto con la probabilidad bootstrap de que el mejor en R1 quede por debajo de la mediana en R3. Es el análogo entre entornos del **PBO** de Bailey, Borwein, López de Prado y Zhu ([SSRN 2326253](https://ssrn.com/abstract=2326253)) y responde directamente a "¿me habría equivocado al elegir con R1?".
5. **Conjuntos de confianza de rango**, en lugar de rangos puntuales. Si dos estrategias son estadísticamente indistinguibles, su orden no es información. Opciones: Mogstad, Romano, Shaikh y Wilhelm 2024 ([REStud](https://doi.org/10.1093/restud/rdad006)), Hall y Miller 2009 ([AoS](https://doi.org/10.1214/09-AOS699)), o el *Model Confidence Set* de Hansen, Lunde y Nason ([Econometrica 2011](https://doi.org/10.3982/ECTA5771)) para el conjunto de "mejores" en cada entorno.

### 2.2 Dos fuentes de incertidumbre que no deben mezclarse

- **Muestreo de ventanas, con estrategias fijas.** Bootstrap por bloques de tiempo con los **mismos índices de bloque** en R1, R2, R3 y R3sh y para todas las estrategias, de modo que se conserve la correlación cruzada. Se recomienda el *stationary bootstrap* de Politis y Romano ([JASA 1994](https://doi.org/10.1080/01621459.1994.10476870)), con longitud media de bloque elegida según Politis–White / Patton, Politis y White ([ER 2009](https://doi.org/10.1080/07474930802459016)), o bloques de un día (4 ventanas) como alternativa sencilla (Künsch 1989, [AoS](https://doi.org/10.1214/aos/1176347265)). Sobre cada réplica se recalculan **todas** las estadísticas (ρ, τ_b, RBO, regret, descomposición) y se usa el IC percentil o BCa.
- **Muestreo de estrategias.** Si la afirmación es general ("los backtests ingenuos no predicen..."), el tamaño efectivo es S. Aproximación de Fisher-z para Spearman: Var(z) ≈ 1,06/(S − 3) (Fieller, Hartley y Pearson 1957, [Biometrika](https://doi.org/10.1093/biomet/44.3-4.470)), o la versión de Bonett y Wright (2000), (1 + ρ²/2)/(S − 3) ([Psychometrika](https://doi.org/10.1007/BF02294183)). Para Kendall, Var(z) ≈ 0,437/(S − 4).

**IC95 % aproximado de Spearman según S (Fieller):**

| S | ρ̂ = 0,6 | ρ̂ = 0,8 | S necesario para detectar ρ ≠ 0 con potencia 0,8 |
|---|---|---|---|
| 12 | [0,02; 0,88] | [0,41; 0,95] | ρ = 0,8 → S ≈ 10 |
| 16 | [0,13; 0,85] | [0,50; 0,93] | ρ = 0,7 → S ≈ 14 |
| 20 | [0,20; 0,83] | [0,54; 0,92] | ρ = 0,6 → S ≈ 20 |
| 30 | [0,30; 0,79] | [0,61; 0,90] | ρ = 0,5 → S ≈ 31 |

En resumen: **con 12 estrategias solo se distingue "fuerte" de "nulo"**. Comparar dos correlaciones dependientes, ρ(R1,R3) frente a ρ(R2,R3), que comparten R3, exige todavía más. Para esa comparación se usa el método de Zou (2007) ([Psych. Methods](https://doi.org/10.1037/1082-989X.12.4.399)) o, más sencillo, la diferencia calculada dentro del bootstrap pareado. Con S < 20 esa comparación debe presentarse como estimación con IC, no como prueba.

### 2.3 Techo de ruido (fiabilidad) y potencia en ventanas

Cada media por estrategia lleva error. Si σ_b es la dispersión real entre estrategias y σ_w la desviación de la PnL por ventana, la fiabilidad del ranking es fiab = σ_b² / (σ_b² + σ_w²/W), y el ρ observado se atenúa en un factor √(fiab₁·fiab₃) (atenuación clásica de Spearman).

- **Regla práctica para W:** fiab ≥ 0,8 exige W ≥ 4·(σ_w/σ_b)². Con σ_w/σ_b = 4, W ≥ 64; con 5, W ≥ 100.
- **Estimarlo en piloto en R2, que es casi gratis**, antes de gastar núcleos en R3.
- Se reporta la fiabilidad entre mitades (ventanas pares frente a impares, o primera frente a segunda mitad, con corrección de Spearman–Brown) de cada entorno, el ρ observado y el ρ desatenuado. Para ver la estabilidad dentro de cada entorno se usa además la W de Kendall sobre los rankings por ventana.

### 2.4 Empates y "todas pierden"

- Con 10 bp de comisión por lado, es muy probable que en R2 y R3 **todas** las estrategias tengan PnL neta negativa. El ranking sigue estando definido (pierde menos), pero entonces lo domina el turnover, y la correlación R1–R2 puede salir **negativa**: las más activas ganan en R1 y pierden más en R2. Eso no es un fallo del experimento, es un resultado.
  - **Remedio 1:** incluir anclas fijas: "no operar" (PnL 0), una estrategia aleatoria con turnover igualado y otra *buy-and-hold* de inventario. Así se distingue "ordenar mejor" de "operar menos".
  - **Remedio 2:** análisis de sensibilidad con la comisión como parámetro (0, 2 y 10 bp; maker con descuento). Se reporta ρ en función de la comisión, como hace la rejilla de Xue (2026, §5.8), que encuentra una relación monótona entre liquidez y concordancia.
  - **Remedio 3:** ranking secundario por bp por operación y Spearman parcial controlando log(turnover).
- **Empates:** se usan rangos medios (Spearman) y τ_b. Si los conjuntos de confianza de rango (§2.1-5) se solapan, se reportan "bloques de equivalencia" en lugar de posiciones.

---

## 3. Descomposición R2 − R1, R3sh − R2 y R3 − R3sh

### 3.1 Diseño

Para cada estrategia s y ventana w, con X^E_{s,w} la PnL neta (o bp por operación):

- **Δcoste** = R2 − R1: comisión, spread e impacto paramétrico, sobre datos reales.
- **Δfidelidad** = R3sh − R2: cambia el mercado (simulado frente a real) sin que la estrategia mueva nada.
- **Δendógeno** = R3 − R3sh: impacto propio y reacción de los agentes. Con **la misma semilla** en R3 y R3sh, el simulador determinista da números aleatorios comunes y esta diferencia queda libre de ruido de semilla.

**Recomendación clave:** calcular R3sh **con las mismas reglas de llenado y coste que R2**, y también con las de R1. Así se obtiene un factorial 2×2 {datos reales, simulados} × {sin coste, con coste} y se puede estimar la interacción. Sin esto, Δfidelidad mezcla "datos distintos" con "reglas de llenado distintas".

Esta tríada es la misma idea que el protocolo del **LOB-Impact Benchmark** (Oxford, ICAIF 2026): cada inyección de metaorden se ejecuta "visible" y "ciega", con las mismas ventanas y semillas, y el cociente visible/ciego atribuye la respuesta al modelo y no a la mecánica del libro. El protocolo también advierte que el **día** es la unidad independiente y que más *rollouts* no sustituyen a más días: con menos de 5 días, los IC parecen estrechos pero contienen el valor de muestra completa solo el 40–68 % de las veces ([arXiv 2610.27100](https://www.alphaxiv.org/abs/2610.27100)). Para nosotros, eso significa remuestrear por días, no por ventanas sueltas, y no fiarse de IC calculados con menos de una o dos semanas.

### 3.2 Inferencia

- Las medias de Δ por estrategia, con IC del bootstrap pareado de bloques diarios de §2.2. La telescopía es exacta en cada réplica (Δcoste + Δfid + Δend = R3 − R1), así que la contribución relativa de cada término a la caída de ρ también tiene IC.
- **Descomposición del ranking**, no solo de la PnL: se calcula ρ(R1,R2), ρ(R2,R3sh) y ρ(R3sh,R3). Una caída grande en ρ(R3sh,R3) indica que el impacto endógeno reordena. Una caída en ρ(R2,R3sh) indica que el problema es la dinámica exógena del simulador: libro vacío más allá de 1 bp, co-movimiento spot–perp de 0,11 frente a 0,61 real, retraso del spot.
- **Diagnóstico de fidelidad complementario:** curvas de *markout* y de tasa de llenado de R2 frente a R3sh frente a R3 para la misma estrategia, y la curva de capacidad R2 frente a R3. Para el realismo del mercado en sí (no de la estrategia) existen la batería de hechos estilizados (Vyetrenko et al. 2020, [arXiv 1912.04941](https://arxiv.org/abs/1912.04941); Cont 2001, [QF](https://doi.org/10.1080/713665670)), LOB-Bench (Nagy et al., ICML 2025, [arXiv 2502.09172](https://arxiv.org/abs/2502.09172)) y el C2ST (Lopez-Paz y Oquab, [arXiv 1610.06545](https://arxiv.org/abs/1610.06545)), que ya se usa en el laboratorio. La tesis de Kadian et al. aplica aquí: **un simulador se juzga por su capacidad predictiva del ranking, no por su realismo visual**, y el C2ST y el SRCC son complementarios.
- **Pareamiento R2 frente a R3sh:** solo es pareado por ventana si la ventana simulada está calibrada o sembrada a partir de la ventana real correspondiente. Si no lo está, Δfidelidad es una diferencia entre dos muestras independientes, y debe tratarse como tal (bootstrap no pareado entre esos dos entornos).

---

## 4. Contrastes múltiples y preregistro

### 4.1 Cuántas pruebas hay realmente

Con S = 16, 4 entornos, 3 Δ y varias métricas salen fácilmente más de 200 comparaciones. La literatura de sobreajuste en backtests (Harvey, Liu y Zhu 2016, [RFS](https://doi.org/10.1093/rfs/hhv059); Harvey y Liu, "Backtesting", [SSRN 2345489](https://ssrn.com/abstract=2345489); Bailey et al. 2014, *Notices AMS*, [enlace](https://www.ams.org/notices/201405/rnoti-p458.pdf)) indica que, sin corrección, siempre aparecerá algo "significativo".

### 4.2 Herramientas, según la pregunta

| Pregunta | Herramienta |
|---|---|
| Familia confirmatoria pequeña (3–4 hipótesis) | Holm (FWER) |
| ¿Qué estrategias tienen Δend ≠ 0? (S pruebas) | Benjamini–Hochberg (FDR), [JRSS-B 1995](https://doi.org/10.1111/j.2517-6161.1995.tb02031.x), o paso a paso de **Romano–Wolf** con bootstrap, que aprovecha la dependencia entre estrategias ([Econometrica 2005](https://doi.org/10.1111/j.1468-0262.2005.00615.x)) |
| ¿Bate la mejor estrategia de R3 a "no operar" teniendo en cuenta que se eligió entre S? | *Reality Check* de White ([Econometrica 2000](https://doi.org/10.1111/1468-0262.00152)) o, mejor, **SPA de Hansen**, menos sensible a estrategias malas irrelevantes ([JBES 2005](https://doi.org/10.1198/073500105000000063)) |
| ¿Es real el Sharpe del ganador? | Deflated Sharpe Ratio, con N = número de configuraciones **probadas**, no solo las reportadas |
| ¿Sobreajusta la selección dentro de R1? | PBO/CSCV sobre las ventanas (dividir las 80 ventanas en 16 grupos) |

Recientemente se han propuesto pruebas *anytime-valid* (e-values) para cuando las estrategias se generan y abandonan de forma adaptativa ([arXiv 2611.03384](https://www.alphaxiv.org/abs/2611.03384)). No hacen falta si el conjunto de estrategias se congela antes de mirar R3.

### 4.3 Preregistro

Se sigue la práctica de Nosek et al. ([PNAS 2018](https://doi.org/10.1073/pnas.1708274114)), el "outlook científico" de Harvey ([JF 2017](https://doi.org/10.1111/jofi.12530)) y el protocolo de backtesting de Arnott, Harvey y Markowitz ([JFDS 2019](https://doi.org/10.3905/jfds.2019.1.064)). Antes de ejecutar R3 se congela, con hash en el repositorio:

1. La lista de estrategias y sus parámetros, sin reoptimizar después de ver R2 ni R3.
2. La métrica principal, el nocional, la regla de liquidación del inventario al cierre y la comisión principal.
3. Las ventanas de calibración y de evaluación, las semillas y la versión (hash) del simulador y del modelo de impacto de R2.
4. Las hipótesis confirmatorias, las pruebas, α, la corrección y los umbrales de decisión (§6).
5. El script de análisis, que se ejecuta sobre datos sintéticos antes de correr R3.

Todo lo que no esté en el preregistro se etiqueta **exploratorio** en la memoria del TFG. Xue (2026) declara del mismo modo una sola familia confirmatoria con BH y deja el resto como exploratorio.

---

## 5. Reportar con honestidad: calibración frente a evaluación

- **Fuga de calibración.** El modelo de impacto de R2 y el simulador de R3 están calibrados sobre datos reales. Si se evalúan en las mismas ventanas, ρ(R2,R3) y la fidelidad quedan sobrestimadas. Hay que **dividir el periodo abierto** (21 sep–7 nov) en un tramo de calibración y otro de evaluación separados en el tiempo, por ejemplo calibración del 21 sep al ~14 oct y evaluación del ~15 oct al 7 nov, unas 90 ventanas. Se deja un día de embargo entre ambos tramos, en el sentido de la purga y el embargo de López de Prado (2018). Si las estrategias se diseñaron o ajustaron mirando datos de septiembre y octubre, R1 también es dentro de muestra y hay que decirlo.
- **Datos sellados.** No deben usarse para este experimento salvo que el protocolo de sellado del laboratorio lo prevea expresamente y se preregistre. Si se usan, debe ser una única vez y al final, como confirmación.
- **Tabla doble obligatoria:** cada número titular se reporta en calibración y en evaluación. La caída entre ambos es en sí un resultado.
- **Qué reportar siempre:** la regla de llenado (¿cola o *touch fill*?), la latencia, las comisiones, el tamaño, el inventario máximo, el número de estrategias **probadas** (no solo las mostradas), las distribuciones por ventana (no solo medias) y el diagrama de dispersión R1 frente a R3 con barras de error por estrategia (como la figura de SRCC de Kadian et al.). Además, la fiabilidad dentro de cada entorno, los IC bootstrap y los conjuntos de confianza de rango.
- **Lenguaje:** "R1 predice R3 con ρ = x [IC]" y nunca "R3 es realista". R3 es otro modelo, no la realidad. El experimento mide la **coherencia entre modelos**; la validez externa respecto del mercado real solo la aporta la comparación con R2 sobre datos reales y los diagnósticos C2ST y de hechos estilizados. Trabajos de 2026 sobre la brecha entre backtest y mercado real en cripto ([arXiv 2609.34510](https://www.alphaxiv.org/abs/2609.34510)) y sobre la "brecha de realidad" en simuladores de LOB ([arXiv 2603.24137](https://www.alphaxiv.org/abs/2603.24137)) sirven como marco para esta discusión. Como revisión general de simuladores, Jain et al. 2024 ([arXiv 2402.17359](https://www.alphaxiv.org/abs/2402.17359)), y como referencia de diseño, ABIDES ([arXiv 1904.12066](https://www.alphaxiv.org/abs/1904.12066)) y MarS ([arXiv 2409.07486](https://www.alphaxiv.org/abs/2409.07486)).

---

## 6. Recomendación concreta para el laboratorio

### 6.1 Conjunto de métricas

- **Principal (ranking):** PnL neta media por ventana de 6 h, en bp sobre un nocional fijo, con el inventario liquidado al cierre de la ventana con coste de cruce.
- **Secundarias:** Sharpe por ventana (sin anualizar), bp por operación, turnover y participación.
- **Diagnóstico de fidelidad:** tasa de llenado; *markouts* a 1 s, 10 s y 60 s; *implementation shortfall*; inventario medio y máximo; curva de capacidad a 1×, 2×, 5× y 10× (esta última solo en R2 y en un subconjunto de R3).
- **Concordancia:** ρ_s (titular), τ_b, número de inversiones, RBO (p = 0,8), Jaccard top-3, regret₁→₃ y P(mejor de R1 por debajo de la mediana de R3). Todo para los pares R1–R3, R2–R3, R1–R2, R2–R3sh y R3sh–R3.
- **Descomposición:** Δcoste, Δfid y Δend por estrategia y agregados, más la caída de ρ en cada eslabón.

### 6.2 Diseño y tamaños mínimos

- **Estrategias: S ≥ 16, objetivo 20**, elegidas para **cubrir el espectro** (lección de Kadian et al.): *makers* y *takers*, horizontes de 100 ms a minutos, turnover de bajo a alto y con y sin cobertura con el perp. A ellas se suman 3 anclas: no operar, aleatoria con turnover igualado e inventario pasivo.
- **Ventanas: W ≥ 80 de evaluación** (unos 20 días, en al menos tres semanas distintas) más un tramo separado de calibración. El bloque de bootstrap es un día.
- **Condición de interpretabilidad:** fiabilidad entre mitades ≥ 0,7 en R1 y R3 (estimada antes con un piloto en R2). Si no se alcanza, se amplía W o se agrupan estrategias.
- **R3:** una corrida por estrategia y ventana, **cada estrategia sola**, porque varias a la vez contaminarían el impacto mutuo. R3-sombra: **una sola corrida por ventana**, compartida por todas las estrategias y con la misma semilla que sus corridas R3. Coste: 20 × 80 × 0,25 h·núcleo ≈ 400 h·núcleo, unas 67 h de reloj con 6 núcleos, más 20 h·núcleo de sombra. Para medir la varianza propia del simulador conviene un subconjunto de 20 ventanas con 2 semillas.

### 6.3 Hipótesis confirmatorias (Holm, α = 0,05) y reglas de decisión

1. **H1, predictividad del backtest con costes:** se acepta "R2 predice R3" si el límite inferior del IC95 % de ρ_s(R2,R3) (bootstrap de ventanas) es > 0,5.
2. **H2, el coste importa para el ranking:** se acepta si el IC95 % de ρ_s(R2,R3) − ρ_s(R1,R3) excluye 0 por arriba. Con S < 20 se reporta como estimación, no como contraste.
3. **H3, el impacto endógeno reordena:** se acepta si el límite superior del IC95 % de ρ_s(R3sh,R3) es < 0,9 **y** al menos una estrategia tiene Δend < 0 significativo (Romano–Wolf). La relevancia práctica exige además |Δend| ≥ 10 % del edge bruto o ≥ 0,5 bp por operación. Para afirmar que "no importa" hace falta una prueba de equivalencia (TOST) con ese mismo margen, no basta con un p > 0,05.
4. **H4, coste de decisión:** la selección con R1 es costosa si P_bootstrap(regret₁→₃ > 0) > 0,9 y el regret supera el 25 % del rango de PnL de R3.

Cualquier afirmación sobre "la mejor estrategia es rentable" requiere SPA de Hansen frente a "no operar" y un DSR > 0,95 con N igual al número total de configuraciones probadas.

---

### Fuentes adicionales citadas

- Almgren y Chriss (2001), *Optimal execution of portfolio transactions*: https://doi.org/10.21314/JOR.2001.041
- Perold (1988), *The implementation shortfall*: https://doi.org/10.3905/jpm.1988.409150
- Cartea, Jaimungal y Penalva (2015), *Algorithmic and High-Frequency Trading*, CUP: https://www.cambridge.org/9781107091146
- Steiger (1980), comparación de correlaciones dependientes: https://doi.org/10.1037/0033-2909.87.2.245
- Coletta et al. (2021), *Towards realistic market simulations (GAN)*: https://arxiv.org/abs/2110.13287
- López de Prado (2018), *Advances in Financial Machine Learning*, Wiley: https://www.wiley.com/en-us/Advances+in+Financial+Machine+Learning-p-9781119482086
