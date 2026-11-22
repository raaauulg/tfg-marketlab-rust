# track0: literatura (meta-etiquetado, triple barrera, gradient boosting, validación)

Cada fuente lleva una marca:

- **[V]**: referencia bibliográfica verificada (autor, título, revista o editorial, año) en fuentes en línea en noviembre de 2026.
- **[V-sec]**: verificada solo en fuentes secundarias.
- **[R]**: referencia estándar citada de memoria y no comprobada en línea en esta pista.
- **[NV]**: no verificada; no sostiene ninguna decisión de diseño.

## 1. Meta-etiquetado y triple barrera

- **López de Prado, M. (2018). *Advances in Financial Machine Learning*. Wiley, ISBN 978-1-119-48208-6. [R]**

  Es la fuente primaria del método de esta pista.

  - **Cap. 3, etiquetado:**
    - *Método de triple barrera:* barreras horizontales de toma de beneficio y de pérdida, proporcionales a la volatilidad, más una barrera vertical temporal.
    - *Meta-etiquetado:* un modelo primario fija el lado y un modelo secundario, binario, decide si se actúa y con qué tamaño. Para el modelo secundario se mira el F1 o la precisión con la exhaustividad (recall) dada por el modelo primario.
  - **Cap. 4, pesos muestrales:**
    - Unicidad media de las etiquetas que se solapan.
    - Bootstrap secuencial.
  - **Cap. 7, validación cruzada purgada:**
    - Purga de las observaciones de entrenamiento cuya etiqueta se solapa con el bloque de prueba.
    - Embargo posterior al bloque.
  - **Cap. 10, tamaño de apuesta:** a partir de la probabilidad del clasificador, m = 2·Φ(z) − 1 con z = (p − 1/2)/√(p(1 − p)), y discretización.

  En esta pista, T3, T4 y T5 son el modelo primario: dan el lado y la regla de salida. track0 entrena el modelo secundario.

- **Joubert, J. F. (2022). "Meta-Labeling: Theory and Framework". *Journal of Financial Data Science* 4(3), 31–44. doi:10.3905/jfds.2022.1.043. [V-sec]**

  Formaliza el meta-etiquetado como filtro de falsos positivos del modelo primario y separa tres componentes: lado, filtro y tamaño.

- **Meyer, M., Barziy, I. y Joubert, J. F. (2023). "Meta-Labeling: Calibration and Position Sizing". *Journal of Financial Data Science* 5(2), 23–40. doi:10.3905/jfds.2023.1.062. [V-sec]**

  - Hallazgo: los métodos de tamaño fijo, como el del cap. 10, mejoran si las probabilidades están calibradas. Los métodos que estiman su función con los datos de entrenamiento no ganan con la calibración.
  - La lista de autores difiere entre fuentes: algunas incluyen a M. Alfeus.
  - Uso aquí: se calibran las probabilidades (isotónica sobre predicciones fuera de pliegue) antes de aplicar el tamaño de apuesta.

## 2. Gradient boosting

- **Friedman, J. H. (2001). "Greedy function approximation: A gradient boosting machine". *Annals of Statistics* 29(5), 1189–1232. [R]**
- **Ke, G. et al. (2017). "LightGBM: A Highly Efficient Gradient Boosting Decision Tree". *NeurIPS 30*. [R]**

  Es la implementación usada en esta pista: LightGBM 4.7, con 1 hilo.

- **Grinsztajn, L., Oyallon, E. y Varoquaux, G. (2022). "Why do tree-based models still outperform deep learning on typical tabular data?". *NeurIPS 2022*; arXiv:2207.08815. [V]**

  Sostiene que los árboles con boosting son la línea base tabular adecuada. Es el papel de track0 frente a track1.

## 3. Validación y sobreajuste de backtests

- **Bailey, D. H. y López de Prado, M. (2014). "The Deflated Sharpe Ratio: Correcting for Selection Bias, Backtest Overfitting and Non-Normality". *Journal of Portfolio Management* 40(5), 94–107. doi:10.3905/jpm.2014.40.5.094. [V]**

  Uso aquí: se registra el número de configuraciones probadas en desarrollo (véase DISENO.md). La evaluación oficial usa una sola configuración congelada por base, de modo que no hay selección sobre el periodo de evaluación.

- **Bailey, D. H., Borwein, J., López de Prado, M. y Zhu, Q. J. (2017). "The probability of backtest overfitting". *Journal of Computational Finance* 20(4). [R]**

- **Niculescu-Mizil, A. y Caruana, R. (2005). "Predicting good probabilities with supervised learning". *ICML*. [R]**

  Base de la calibración isotónica y de Platt para los árboles con boosting.

## 4. Señales base (contexto)

- **Cont, R., Kukanov, A. y Stoikov, S. (2014). "The price impact of order book events". *Journal of Financial Econometrics* 12(1), 47–88; doi:10.1093/jjfinec/nbt003; arXiv:1011.6402. [V]**

  Fundamenta el OFI de T3.

- **Stoikov, S. (2018). "The micro-price: a high-frequency estimator of future prices". *Quantitative Finance* 18(12), 1959–1966. [V]**

  Fundamenta T5.

- **Hayashi, T. y Yoshida, N. (2005). "On covariance estimation of non-synchronously observed diffusion processes". *Bernoulli* 11(2), 359–379. [R]**

  Fundamenta el coeficiente HY de T4.

## 5. Implicaciones para el diseño

1. **El meta-etiquetado solo puede quitar operaciones o cambiar su tamaño**, porque el lado y la salida son de la base. Con 4,6 bp de comisión de ida y vuelta (VIP9) y una ventaja bruta media de 0,07–0,5 bp por operación, el filtro necesita una cola de eventos con un bruto esperado mayor de 4,6 bp. Si esa cola no existe, la política óptima es abstenerse casi siempre, y una PnL de ≈ 0 ya mejora a la base sin filtrar.
2. **La etiqueta de triple barrera canónica no coincide con la salida real de la base**, que es vertical (H_s) o la condición de la base. Por eso la etiqueta objetivo es un hiperparámetro elegido en CV:
   - la PnL neta realizada con la regla de la base, como meta-etiqueta directa;
   - la triple barrera con barreras ±m·σ·√h.
3. **Las etiquetas se solapan mucho**, sobre todo en T5, con unos 9 000 eventos por ventana y retención de 1 s. De ahí la CV purgada por días con embargo y, si hace falta, pesos por unicidad (cap. 4).
4. **El umbral de probabilidad se elige con la PnL de la política**, que aplica la regla secuencial de disponibilidad, y no con métricas de clasificación. Con el desbalance de este conjunto (P(y) ≈ 0,1–1 %), la AUC o el F1 no indican rentabilidad.
