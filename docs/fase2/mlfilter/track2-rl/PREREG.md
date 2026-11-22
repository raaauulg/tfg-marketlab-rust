# Prerregistro de track2-rl (filtro de señales por aprendizaje con información completa)

Se congela con su sha256 en `FROZEN` antes de la evaluación oficial. Después no se modifica. Todo lo que sigue se
decidió con datos de desarrollo (21 sep–15 oct 2026) únicamente; no se ha leído ninguna ventana de evaluación
(16 oct–7 nov) ni ningún dato sellado (BTC ≥ 8 nov, ETH). El periodo de evaluación ya se usó en el estudio 1 con
otras preguntas; se declara.

## 1. Política evaluada

Bandido contextual con información completa (método directo) sobre el espacio de acción v2 del arnés común
(`mlfcommon.actions.Decision`). Por evento de señal de la base B ∈ {T3, T4, T5}:

- Brazos desplegables (30 para T4/T5, 28 para T3): entrada ∈ {mercado, pasiva post-only en el toque con TTL 1, 5 o
  10 s y caducidad «cancelar, conservar el parcial»} × salida ∈ {mercado, pasiva en el toque opuesto con TTL 5 s y
  luego mercado} × horizonte H desde la entrada (mercado) o desde el primer llenado (pasiva): entrada a mercado con
  H ∈ {1, 2, 5, 10, 30, 60} s (salida por tiempo), con salida de la base (H ∈ {1, 5} s, solo T4/T5) o pasiva con
  H ∈ {1, 5, 30} s; entrada pasiva con H ∈ {1, 5, 30, 60} s.
- Modelo: regresión ridge (λ = 10, rasgos estandarizados, imputación de ausentes por la media de entrenamiento) por
  brazo y base, objetivo = recompensa neta a VIP9 del brazo (pb del nocional del clip), etiquetas contrafactuales
  calculadas con el ejecutor de xover (reglas R2: cola; o R1: toque) sobre las 97 ventanas de desarrollo. Rasgos: los 31
  del arnés (`mlfcommon.events.FEATURES`), los direccionales multiplicados por el lado de la señal, más cola propia y
  opuesta relativas, log-profundidad propia y opuesta, |estadístico| e indicador de base (37 en total).
- Decisión: brazo de mayor predicción si supera el margen m (pb); si no, abstenerse. Tamaño 1 clip (0,1 BTC).
- Inferencia: un producto matriz-vector (30 × 38) por evento en CPU. Medido en 20 000 eventos de desarrollo
  (`decide()` completo, con la construcción de rasgos): media 37–42 µs, p99 81–91 µs, máximo < 0,5 ms, muy por debajo
  del presupuesto de 1 ms por llamada. Sin aleatoriedad (`rng` no se usa).

## 2. Entradas congeladas

`official.json` (sha256 `9e17fe90baf92b1716c73cf11f263c671c1ea89584a7662bd40d39eec0864708`), módulo `filter.py` (clase `RLFilter`, sha256
`220849127038512f6d03cc29437a09953b8a6567adede4872552cee651b62334`), artefactos `artifacts/policy_R2.npz`
(entrenado con etiquetas R2; sha256 `cd3ec5f1e82755c5978f3a96de1e07ad896a72a38c98feac9d862f508375363b`) y
`artifacts/policy_R1.npz` (etiquetas R1; sha256 `b63e90948ef7bdafbabb0cfbbcef3bdc42676e8ebd59773c38a3d28e3bc55dd8`).

| Entrada | Base | Artefacto | m (pb) | Papel |
|---|---|---|---|---|
| t2_T3 | T3 | policy_R2 | 2,0 | política principal |
| t2_T4 | T4 | policy_R2 | 2,0 | política principal |
| t2_T5 | T5 | policy_R2 | 2,0 | política principal |
| t2_T5_x | T5 | policy_R2 | 0,0 | sonda de transferencia: política «pasiva barata» aprendida con el modelo de cola de R2 |
| t2_T5_r1 | T5 | policy_R1 | 0,0 | sonda de transferencia inversa: aprendida con el modelo de toque de R1 |

**Regla de elección de m (principal), fijada antes de la evaluación:** por base, el m ∈ {0,25; 0,5; 1; 2} con mayor
cota inferior del IC 95 % bootstrap por días del neto VIP9 en la CV purgada de desarrollo (5 pliegues por días,
embargo de 1 día, emulación secuencial de la cadencia real). Resultado: m = 2 en las tres bases.

**Comportamiento esperado en desarrollo (CV; DISENO.md §3.5):**

| Entrada | Operaciones/ventana | Neto VIP9 [IC 95 %] (etiquetas R2) | Neto con llenados de toque (R1) |
|---|---|---|---|
| t2_T3 | 0,05 | −0,3 [−0,8; +0,0] | −0,3 |
| t2_T4 | 0,09 | +0,3 [−1,0; +1,7] | +0,3 |
| t2_T5 | 0 (ninguna en 97 ventanas) | 0 | 0 |
| t2_T5_x | 8,9 (decide en el 39 % de los eventos; la mayoría de las órdenes pasivas no se llenan) | −39,8 [−46,7; −33,5] | −565,6 [−629; −496] (247 op./ventana) |
| t2_T5_r1 | 0,9 (R1) / 0,3 (R2) | −1,6 [−3,7; +0,2] | −2,0 [−4,5; +0,2] |

Referencias: la base sin filtrar (estudio 1: T3 −1 303, T4 −3 104, T5 −8 670 pb/ventana en R3 a VIP9), track0, y
«nunca operar» (0 por construcción).

## 3. Hipótesis, predicciones y criterios

Métrica: media por ventana (83 ventanas de evaluación) de la PnL neta en pb del nocional del clip, IC 95 % bootstrap
por días (B = 10 000, semilla 20261111), por entorno (R1, R2, R3sh1, R3sh2, R3) y tabla de comisión. Titular: R3,
VIP9. Se informan también sin comisión y con lp_rebate.

- **H1 (rentabilidad).** Neto VIP9 en R3 de t2_T3, t2_T4 y t2_T5 > 0 con IC que excluya 0.
  *Predicción: no se cumple.* La esperanza del bruto de las señales se satura en 0,5–1,4 pb por operación en todos los
  horizontes y ningún brazo (mercado o pasivo) tiene esperanza positiva a VIP9; la mejor política aprendida es
  abstenerse (DISENO.md §1–§3).
- **H2 (frente a la base y a track0).** Para B = T3, T4, T5: neto VIP9 en R3 de t2_B − base B sin filtrar > 0
  (diferencia emparejada por ventana, IC que excluye 0); y t2_B − track0_B ≥ −10 pb/ventana (no inferioridad).
  *Predicción: se cumple en los seis contrastes.*
- **H3 (no inferioridad frente a abstenerse).** IC 95 % del neto VIP9 en R3 de t2_B contenido en [−10, +10]
  pb/ventana. *Predicción: se cumple.* Es el contenido empírico del resultado nulo.
- **H4 (transferencia, política aprendida con el modelo de cola de R2).** Para t2_T5_x, dos contrastes emparejados
  por ventana (IC 95 % que excluye 0): (a) neto(R1) − neto(R2) < 0; (b) neto(R3) − neto(R2) < 0. Además se informa la
  fracción de entradas pasivas llenadas (`passive_entry_fill`) por entorno.
  *Predicción: (a) se cumple (desarrollo: −566 frente a −40 pb/ventana con etiquetas; −716 frente a −42 en
  reproducción real; llenado 48 % frente a 0,6 %). (b) NO se cumple: en la sesión R3 de desarrollo (20261006T12Z) el
  motor de casamiento llenó el 0,3 % de las 832 entradas pasivas (29 llenados, neto +9,9 pb), menos aún que la cola
  de R2; se predice neto(R3) ≈ neto(R2) dentro de ±20 pb/ventana, con llenado pasivo en R3 ≤ R2 ≪ R1.* Lectura:
  la política sobreajustada a la rareza de los llenados pasivos es castigada por el modelo de toque (R1), no por el
  simulador de agentes (R3), que en esto se parece a R2.
- **H5 (transferencia inversa, política aprendida con el modelo de toque de R1).** Para t2_T5_r1: |neto(R2) −
  neto(R1)| y |neto(R3) − neto(R1)| ≤ 10 pb/ventana (IC 95 % de la diferencia emparejada contenido en [−10, +10]).
  *Predicción: se cumple.* La política es selectiva (≈ 1 operación/ventana); en desarrollo −2,3 (R1), −3,3 (R2) en
  reproducción real y +9,0 pb en la sesión R3 (57 entradas pasivas, 1,8 % llenadas, 2 llenados).
- **H6 (concordancia).** ρ de Spearman del ranking de las 5 entradas entre R2 y R3 (VIP9), descriptivo (S = 5, sin
  prueba). *Predicción: alto (≥ 0,8), porque el orden lo fija la sonda t2_T5_x.*

Pruebas: Holm sobre H2 (6 contrastes) y sobre H4–H5 (4 contrastes), α = 0,05, unilaterales en el sentido indicado;
H3 y H5 por inclusión de IC. Se informa `tab_accept` (tasa de aceptación, fracción maker) para documentar la actividad.

## 4. Comprobaciones de desarrollo que respaldan las predicciones

- CV purgada por días de los aprendices v1 (18 brazos de mercado) y v2 (45 brazos), con evaluación cruzada entre
  etiquetas R2 y R1 (DISENO.md §2–§3.5).
- Validación del precio contrafactual: reproducción de la campaña del piloto (ρ por ventana 0,99 / 0,91 / 0,999) y
  concordancia con el simulador pasivo del arnés (99,6 % en el primer llenado).
- Reproducción real en R1 y R2 (`mlfcommon.devreplay`, envoltorio oficial) de las 5 entradas en 10 ventanas del
  piloto (DISENO.md §4.1): t2_T3 y t2_T5 no operan; t2_T4 +0,7 pb/ventana (0,1 % de aceptación); t2_T5_x −716
  pb/ventana en R1 (llenado pasivo 48 %, 617 llenados/ventana) frente a −42 en R2 (llenado 0,6 %); t2_T5_r1 −2,3
  (R1) y −3,3 (R2). Coincide con las predicciones de la CV con etiquetas contrafactuales (−566/−40 y −2,0/−1,6).
- Sesiones R3 de desarrollo (envoltorio oficial, ventana 20261006T12Z, semilla del arnés): t2_T5_x 4 172 eventos,
  832 entradas pasivas, llenado 0,3 %, 29 llenados, neto VIP9 +9,9 pb (bruto +17,6); t2_T5_r1 4 538 eventos, 57
  entradas pasivas, llenado 1,8 %, 2 llenados, neto +9,0 pb. Las sesiones de las otras dos ventanas del plan (y
  t2_T5) siguen en cola del semáforo de la máquina al congelar; se documentan en DISENO.md §4.2 sin alterar nada
  de lo congelado.

## 5. Lo que no se hace y por qué

- Tamaño variable: no (la métrica es por nocional del clip y en R2 el impacto es irrelevante a este tamaño).
- Salida «modelo» (`on_position`) y RL secuencial (IQL/CQL): no ejecutados. Con todos los brazos de esperanza
  negativa, la política óptima del MDP por eventos es abstenerse (el coste de oportunidad de bloquear la base es ≤ 0),
  y una salida aprendida no puede cerrar un hueco de 3–4 pb cuando el bruto se satura en ≈ 1 pb con cualquier regla.
- Entrenamiento en línea en R3: no; el presupuesto de R3 se dedica a la transferencia.
- GPU: no necesaria.
- Coste previsto de la evaluación oficial: 5 entradas × 83 ventanas en R3 (≈ 11 min cada una). Si la coordinación
  necesita recortar, las sondas t2_T5_x y t2_T5_r1 son las últimas que deberían caer: son el contenido de H4–H5.
