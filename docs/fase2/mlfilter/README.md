# Estudio 2: filtrado de señales con aprendizaje automático

Continuación del cruce de rankings (`../RESULTS.md`). Las señales de microestructura T3 (OFI nivel 1), T4
(perp → spot) y T5 (microprecio / desequilibrio L1) tienen ventaja bruta en R3 sin comisión, pero pierden con
comisiones reales porque operan demasiado. Pregunta: ¿puede un filtro aprendido (decidir qué señales se ejecutan,
con qué salida y con qué tipo de orden, o abstenerse) volverlas rentables con la tabla VIP9 (1,1 / 2,3 pb), y se
conserva el orden entre R1, R2 y R3?

El código del estudio (arnés común y los cuatro enfoques) está en
[`fase2/mlfilter/`](../../../fase2/mlfilter/README.md), documentado en inglés.

## Diseño

- **Cuatro enfoques independientes**, cada uno con su estado del arte, diseño iterativo y prerregistro propio:
  - `track0-metalabel`: meta-etiquetado con triple barrera y gradient boosting (línea base).
  - `track1-deep`: aprendizaje profundo sobre secuencias del libro y del flujo (TCN), más una regla de dislocación.
  - `track2-rl`: bandidos contextuales / aprendizaje por refuerzo con recompensa neta de comisiones.
  - `track3-discovery`: descubrimiento automático de reglas (programación genética tipada) con control de sobreajuste
    (PBO por CSCV, Sharpe deflactado).
- **Arnés común** (`arnes/HARNESS.md`): conjunto de desarrollo (21 sep – 15 oct 2026, 97 ventanas), interfaz de
  decisión v2 (tamaño o abstención, horizonte, regla de salida, ejecución a mercado o pasiva en el mejor precio) y
  un único evaluador oficial para las cuatro pistas.
- **Disciplina de evaluación:** desarrollo y validación (CV con purga y embargo) solo en 21 sep – 15 oct.
  Prerregistro congelado con sha256 (`FROZEN`) antes de la evaluación oficial, que corre sobre las 83 ventanas de
  16 oct – 7 nov en R1, R2, R3-sombra y R3, con las cuatro tablas de comisión. El periodo de evaluación ya se usó en
  el estudio 1; se declara.
- **Desviación declarada:** los prerregistros de track1 y track3 se congelaron después de publicarse los resultados
  oficiales de track0 (y track2 en el caso de track1). Ambos lo declaran en su §1 y no cambiaron nada por ello.

## Resultados (VIP9, R3, pb por ventana de 6 h)

| Pista | Mejor entrada | PnL neta R3 | Lectura |
|---|---|---|---|
| track0 | abstenerse siempre | 0 | Mejora frente a la señal sin filtrar en +1 303 / +3 104 / +8 670 (T3/T4/T5), p < 10⁻⁴ |
| track1 | TCN (T3/T4/T5) | 0 | El modelo no acepta ningún evento |
| track1 | regla de dislocación T4 | +6,0 [2,5; 10,2] | Negativa en R1/R2: artefacto de fidelidad, prerregistrado |
| track2 | bandido contextual | ≈ 0 (−0,06 / +0,57 / +0,12) | No supera a la abstención |
| track3 | reglas descubiertas | −24,9 / −10,6 / −681,2 | Ventaja bruta 1,2–1,4 pb por operación, insuficiente frente a 4,6 pb |

Conclusiones:

1. **Techo estructural.** La ventaja bruta predecible en las señales más seguras es de ~1–1,4 pb por operación,
   frente a un coste de ida y vuelta de 4,6 pb como tomador. Con comisiones reales, lo óptimo es no operar.
2. **El filtrado sí sirve como gestión de riesgo:** abstenerse elimina pérdidas de cientos a miles de pb por
   ventana.
3. **Ejecución pasiva:** en las tres entradas con órdenes pasivas frecuentes, el llenado cae de R1 a R2 y R3:
   t2_T5_x 44,7 % → 1,0 % → 0,2 %; t2_T5_r1 22,2 % → 6,5 % → 0,4 %; t3_T4 78,0 % → 67,1 % → 27,2 %
   (`tab_accept`). La selección adversa en R2/R3 anula la ventaja de cobrar el spread.
4. **Fidelidad del simulador:** las ganancias que solo aparecen en R3 (dislocaciones perp–spot) se deben a que el
   mercado simulado genera muchas más dislocaciones que la cinta real.
5. **Cambio de régimen:** la regla de T5 descubierta en desarrollo acepta el doble de eventos en evaluación y pierde
   más del doble.

## Guía de lectura

| Fichero | Contenido |
|---|---|
| `arnes/HARNESS.md` | Interfaz común, conjunto de desarrollo, evaluador y atajo «nunca opera» |
| `trackN/LITERATURA.md` | Estado del arte de cada enfoque (fuentes verificadas y marcadas) |
| `trackN/DISENO.md` | Iteraciones, fracasos y lo aprendido |
| `trackN/PREREG.md` | Prerregistro congelado; su sha256 coincide con `trackN/FROZEN` |
| `trackN/official.json` | Entradas evaluadas y artefactos con sha256 |
| `trackN/RESULTS.md` | Hipótesis, PnL por entorno y comisión con IC, ρ entre entornos |
| `trackN/tablas/` | Tablas oficiales del evaluador (`tab_pnl`, `tab_delta`, `tab_rho`, `tab_accept`, `tab_envdiff`) |

Las rutas absolutas que aparecen en los documentos se refieren al entorno de ejecución del estudio. Los modelos
entrenados y el código de cada pista no se incluyen aquí; sus sha256 están en `official.json` y en cada PREREG.
Todo usa BTCUSDT hasta el 7 nov 2026; los periodos de holdout no se han leído.
