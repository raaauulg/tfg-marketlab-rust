# track0: diseño (meta-etiquetado con GBM, línea base del estudio mlfilter)

## 1. Qué se prueba

¿Puede un meta-etiquetador estándar (López de Prado, 2018) volver rentables con VIP9 las señales T3, T4 y T5?

- **Variante v1, solo entrada:** el meta-etiquetador decide qué señales ejecutar.
- **Variante x, acciones ampliadas** (interfaz v2 del arnés): decide también el horizonte y si la entrada es pasiva.

track0 es la línea base de referencia para las pistas 1–3: un método conocido, barato y con pocas decisiones.

## 2. Exploración inicial (calibración, CV purgada por días) y lo que implica

**Ventaja predecible con la salida de la base.** LightGBM con hiperparámetros fijos, regresión Huber sobre `exec_gross_bp` y 5 pliegues purgados con 1 día de embargo. Los 4,6 bp de la ida y vuelta con VIP9 no se alcanzan en ningún cuantil:

| Base | Bruto medio (bp) | Top 10 % | Top 1 % | Top 0,1 % | Spearman(pred, bruto) |
|---|---|---|---|---|---|
| T3 | 0,49 | 0,82 | 0,69 | 0,98 | 0,16 |
| T4 | 0,07 | 0,32 | 0,55 | 0,99 | 0,32 |
| T5 | 0,19 | 0,61 | 0,93 | 1,13 | 0,32 |

Los valores de los cuantiles son el bruto medio del cuantil superior según la predicción fuera de pliegue. P(bruto > 4,6 bp) es como mucho del 1,5–5 %, incluso en el top 0,1 %.

**Horizontes de 10, 30 y 60 s** (mid, sin coste de cruce): el top 1 % predicho se queda en 1–2 bp. La única excepción es T4 a 60 s, con 5,6 bp en el top 0,1 %, pero son 55 eventos; se trata como ruido.

**Conclusión:** un filtro que solo decide la entrada como taker está acotado estructuralmente por la comisión. Esto se anotó y motivó la interfaz v2 del arnés: salida y ejecución pasiva. Con entrada pasiva el coste de ida y vuelta con VIP9 baja a 3,4 bp (maker/taker) o 2,2 bp (maker/maker).

**Pero los llenados pasivos tienen selección adversa.** Una entrada en el toque, con una cola de unos 3 BTC por delante, se llena en 5 s:

| Entorno | T3 | T5 |
|---|---|---|
| R1 (regla del toque) | 75 % | 69 % |
| R2 (modelo de cola) | 11 % | 14 % |

En `devreplay` y en el piloto, el bruto de las operaciones pasivas llenadas es negativo en R2 (ejemplo de `common/examples`). La CV usa los tiempos de llenado de R2 del conjunto de desarrollo y la trayectoria del mid desde el llenado.

## 3. Método

**Modelo primario:** la base congelada (T3, T4 o T5) fija el lado.

**Modelo secundario:**

- Un regresor LightGBM por acción, con pérdida L2 porque la política necesita la media condicional y no la mediana. En una prueba con Huber, las entradas pasivas no llenadas, que cuentan 0, arrastraban la predicción hacia 0.
- Objetivo: la PnL neta esperada con VIP9 de esa acción. Una entrada pasiva no llenada cuenta 0.
- Rasgos: los 29 del arnés sin los dos de reloj de ventana (`n_bars`, `t_s`), más las versiones con signo de los 21 direccionales y el lado.
- Hiperparámetros fijos: no hay búsqueda de hiperparámetros.

**Menú de acciones (variante x):**

| Acción | Entrada | Salida |
|---|---|---|
| `base` | mercado | regla de la base |
| `m_H{1,5,30}` | mercado | a mercado tras h s |
| `p{1,5}_H{1,5,30}` | pasiva en el toque con TTL τ; si no se llena, se descarta | a mercado h s después del llenado |

La variante v1 usa solo `base`.

**Política:**

- a* = argmax_a de la predicción.
- Se actúa si pred(a*) ≥ θ; si no, se abstiene.
- θ se elige en la rejilla {−1; −0,5; 0; 0,25; 0,5; 1; 2; +∞} maximizando la PnL media por ventana fuera de pliegue. La regla final añade que el límite inferior del IC 95 % sea > 0 (PREREG §2).
  - Esa PnL se calcula con la regla secuencial en línea: una acción ocupa la base su duración más 1 s.
  - Si el máximo es ≤ 0, se elige θ = +∞, es decir, abstenerse siempre.

**Validación:**

- 5 pliegues purgados por bloques de días dentro de la calibración (21 sep–5 oct), con 1 día de embargo.
- Un único vistazo al piloto (6–15 oct): el modelo se entrena con toda la calibración.
- `devreplay` R1/R2 sobre el piloto con el filtro real.

**Modelo final:** se reentrena con calibración y piloto, con el mismo θ y los mismos hiperparámetros. θ está en unidades de bp esperados, así que su significado no cambia al reentrenar.

**Configuraciones probadas,** para el registro del sesgo de selección (Bailey y López de Prado, 2014):

- 3 bases × (8 umbrales de v1-reg + 10 de v1-clf + 8 de x) = 78 configuraciones (PREREG §2).
- La exploración del §2 tuvo 2 objetivos y 4 horizontes, sin selección.

## 4. Iteraciones y lo aprendido

1. **Exploración (§2):** la ventaja predecible queda muy por debajo del coste de VIP9 con cualquier horizonte de hasta 60 s. Se propuso y se aprobó la interfaz v2.
2. **CV completa,** con 3 bases × 2 variantes de regresión, más los clasificadores de manual (y_vip9 y triple barrera): en ninguna configuración el límite inferior del IC 95 % de la CV es > 0. La tabla está en PREREG §2 y los detalles en `runs/cv/*.json`.
   - Operar siempre con la acción de la base pierde −1142 (T3), −3903 (T4) y −21 750 (T5) bp por ventana con VIP9. La mejor acción fija del menú x, pasiva con salida pasiva y H = 30 s, pierde entre −44 y −292 bp: unas 10–25 veces menos, pero sigue perdiendo.
   - Las entradas pasivas reducen mucho la pérdida, porque se ejecutan pocas veces, pero las que se llenan tienen bruto negativo (selección adversa), y no superan ni el coste maker de VIP9 ni la rebaja de lp_rebate. Una prueba parcial con lp_rebate en T3 lo mostró.
   - Clasificadores: con y_vip9 (positivos 0,07–1,3 %) la probabilidad casi nunca llega a 0,5. Con la triple barrera, que tiene positivos del 16–34 %, operar con p ≥ 0,5–0,8 pierde en todos los casos, porque una barrera de 1·σ·√h a 1–5 s queda muy por debajo de los 4,6 bp de coste.
   - Tras ver la CV, la regla de elección se endureció para exigir un IC con límite inferior > 0. La regla inicial elegía dos políticas de una sola operación en 58 ventanas (T4-x con θ = 2 y T3-clf con p* = 0,7). Se declara en PREREG §2.
3. **Decisión congelada:** abstenerse siempre en T3, T4 y T5. Es un resultado nulo válido: con estas señales, horizontes de hasta 60 s y ejecución taker o pasiva, un meta-etiquetador GBM no encuentra en desarrollo ninguna política rentable con VIP9.
