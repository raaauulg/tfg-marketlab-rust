# Propuesta: cruce de rankings R1/R2/R3 con estrategias de alta frecuencia (borrador, sin pruebas)

Fuentes: 01-market-making.md, 02-directional-signals.md, 03-impact-R2.md, 04-metrics.md (este directorio).
Estado: propuesta para decisión del autor. Nada se ha implementado ni corrido.

## 1. Entornos
- **R1 (ingenuo, según spec §1.3):** datos reales, ejecución al mid/precio grabado, sin comisiones, sin
  impacto, sin latencia, pasivas ejecutadas cuando el precio grabado toca su nivel.
- **R2 (con costes):** comisiones; las agresivas recorren el libro grabado; pasivas con modelo de cola
  probabilístico (estilo hftbacktest) y cancelaciones delante; latencia declarada; impacto transitorio
  (propagador con f(v) de raíz cuadrada y núcleo de dos exponenciales) calibrado solo con datos públicos
  del periodo de calibración. Robustez: ranking con parámetros de impacto ±30 %.
- **R3 (agentes):** simulación v1.0 (binario v1.1 + config v1.0, hash-idéntico), la estrategia envía órdenes.
- **R3-sombra (control):** misma ventana y semilla, la estrategia observa y calcula fills con las reglas de
  R1 y de R2, sin enviar órdenes. Una corrida plana por ventana sirve para todas las estrategias.
- Descomposición exacta por estrategia y ventana:
  R3 − R1 = (R2 − R1) + (R3sh − R2) + (R3 − R3sh) = costes/impacto modelado + fidelidad + impacto endógeno.
- Comisión como factor {0, 2, 10} bp por lado. El comportamiento de las estrategias no depende de la
  comisión, así que se aplica en contabilidad: no multiplica corridas de R3.

## 2. Estrategias (ranking principal, 19 entradas)
Creadores de mercado:
- M1 toque simétrico ingenuo con tope de inventario (base)
- M2 GLFT solo inventario
- M3a / M3b GLFT + sesgo por microprecio/desequilibrio (dos intensidades)
- M4 GLFT + sesgo por lead-lag del perp — control sesgado por la v1.0, leer siempre con R3-sombra
- M5 escalera GLFT multinivel — detector del libro vacío > 1 bp
Tomadoras:
- T1a / T1b reversión a la media sin flujo, 5 y 15 min
- T2 momentum de flujo filtrado por VPIN
- T3 OFI nivel 1 (Cont–Kukanov–Stoikov)
- T4 perp→spot con coeficiente Hayashi–Yoshida — sesgada por la v1.0
- T5 microprecio / desequilibrio L1 a corto plazo
- T6 árboles de gradiente sobre las señales combinadas, entrenados solo en calibración
- T7 toma por agotamiento de cola — control negativo
Tamaño: M3a y T4 también a 1 BTC (resto 0,1 BTC).
Anclas: A0 no operar, A1 aleatoria con la misma rotación, A2 inventario pasivo.

## 3. Ranking de ejecución (aparte, misma cantidad y comisión)
E1 TWAP, E2 POV 10 %, E3 Almgren–Chriss, E4 TWAP ajustado por desequilibrio, E5 de golpe; 10 y 50 BTC
en 30–60 min. Métrica: implementation shortfall frente al mid de llegada. Referencia externa: ley de la
raíz cuadrada.

## 4. Métricas y decisiones (prerregistradas)
- Ranking por PnL neto medio por ventana de 6 h en bp de nocional fijo; secundarias: bruto, bp/operación,
  Sharpe, tasa de fill, markouts 1/10/60 s, rotación (covariable), drawdown, curva de capacidad.
- Spearman y Kendall τ_b con bootstrap emparejado por días; techo de ruido por fiabilidad split-half
  (piloto en R2).
- H1 ρ(R2,R3) cota inferior > 0,5; H2 ρ(R2,R3) − ρ(R1,R3) > 0; H3 ρ(R3sh,R3) cota superior < 0,9 y algún
  término de impacto negativo significativo (equivalencia para afirmar lo contrario); H4 la elegida por R1
  rinde peor en R3 con P > 0,9 y > 25 % del rango. Holm sobre H1–H4; Romano–Wolf por estrategia.

## 5. Periodos (solo BTC ≤ 7 nov; sellado intacto)
- Calibración de R2, entrenamiento de T6 y elección de parámetros: 21 sep–5 oct (= calibración v1.0).
- Piloto (fiabilidad en R2, prueba en seco): 6–15 oct.
- Evaluación: 16 oct–7 nov (83 ventanas de 6 h, fuera de muestra).

## 6. Coste estimado
R3: ~18 estrategias × 83 ventanas ≈ 1 500 corridas ≈ 375 h·núcleo; ejecución ≈ 55 h·núcleo; sombra
≈ 21 h·núcleo. Total ≈ 450 h·núcleo ≈ 3–3,5 días con 6 núcleos. R1/R2 despreciables. Compatible con el
holdout de diciembre si se termina antes del 1 dic.

## 7. Riesgos declarados
- v1.0 sesga M4, M5, T3, T4, T5 (cantidad en el mejor nivel, lead-lag, libro vacío > 1 bp): la sombra lo mide.
- T6 en R3 mide sobre todo fidelidad (cambio de distribución).
- A 10 bp todo pierde y el ranking mide rotación: por eso el barrido de comisión y las anclas.
- Referencias marcadas «de memoria» o «solo resumen» en 01–04 se verifican antes de citarlas en la memoria.
