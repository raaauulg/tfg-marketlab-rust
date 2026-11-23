# Figuras y tablas del capítulo de cruce de rankings

Todas las figuras se generan con `tools/figures.py`, solo a partir de análisis: no se lanzó ninguna simulación nueva.

**Fuentes de datos:**

- `runs/eval/analysis.json` y `runs/eval/extra.json`.
- Las salidas por ventana de `runs/eval/`.
- `runs/pilot/report.json`.
- Para la referencia de la ley de raíz cuadrada, las cintas reales de evaluación (16 oct – 7 nov 2026).

**Formato:**

- Cada figura está en PNG (200 ppp) y en PDF vectorial.
- Su tabla de datos es `tab_<figura>.csv`.
- `tab_pnl_completa.csv` contiene la PnL neta media por estrategia, entorno y comisión, con IC 95 % por bootstrap de días.

**Convenciones comunes:**

- PnL en bp del nocional del clip por ventana de 6 h.
- 83 ventanas de evaluación y 22 días de bloque.
- Bootstrap emparejado por días: B = 10 000, semilla 20261111.
- Paleta Okabe–Ito, apta para daltonismo.

**Colores fijos:**

| Elemento | Color |
|---|---|
| Familia: creadores de mercado | azul |
| Familia: tomadoras | bermellón |
| Familia: dos patas | verde |
| Familia: anclas | gris |
| Entorno R1 | naranja |
| Entorno R2 | celeste |
| Entorno R3sh2 | púrpura |
| Entorno R3 | negro |

**Número de entradas:**

- Titulares (S = 17): M1–M5 (con M3a y M3b), T1a, T1b, T2–T7, P1a, P1b y P2.
- Ranking completo (22): las 17 titulares, las réplicas M3a_1btc y T4_1btc, y las anclas A0–A2.

---

**Figura 1. Rangos del conjunto titular** (`fig1_rangos`; apoya RESULTS §1 y §2)

- Cada punto es una de las 17 estrategias titulares.
- Se compara su rango en R1, R2 y R3sh2 (eje horizontal) con su rango en R3 (eje vertical), con la comisión VIP9. La diagonal indica concordancia perfecta.
- El título de cada panel da el ρ de Spearman con su IC 95 % bootstrap por días: R1 0,838; R2 0,941; R3sh2 0,971.
- Lo que más aleja a R1 son M1 (último en R1 y noveno en R3) y T7.
- T2 y T6 encabezan R3 porque apenas operan: T2 no opera nunca en R3.
- Tabla: `tab_fig1_rangos.csv`.

**Figura 2. Descomposición R3 − R1 por estrategia** (`fig2_descomposicion`; apoya RESULTS §4)

- Para cada estrategia titular se muestran los tres términos de la identidad R3 − R1 = (R2 − R1) + (R3sh2 − R2) + (R3 − R3sh2):
  - costes modelados;
  - fidelidad del mercado simulado;
  - respuesta del entorno.
- La raya negra marca el total. Son medias de 83 ventanas con VIP9, en escala symlog.
- La identidad es exacta en PnL, no en rangos.
- El término de fidelidad domina en la mayoría de las estrategias.
- La respuesta del entorno solo es negativa y significativa en P2 (−123 bp; Romano–Wolf con p ajustado < 10⁻⁴).
- Tabla: `tab_fig2_descomposicion.csv`.

**Figura 3. Distribución bootstrap de ρ con R3** (`fig3_bootstrap_rho`; apoya RESULTS §1, H1–H3)

- Histogramas de las 10 000 réplicas bootstrap por días del ρ de Spearman entre R1, R2 o R3sh2 y R3. Comisión VIP9, conjunto titular.
- La línea de puntos marca el umbral 0,9 de H3. El umbral 0,5 de H1 queda fuera del eje: ninguna réplica de R2 frente a R3 se acerca a él.
- Las distribuciones son discretas porque ρ se calcula sobre 17 rangos.
- El IC bootstrap solo recoge el muestreo de ventanas, condicionado al conjunto de estrategias. El IC poblacional de Fisher para ρ(R2, R3) es [0,836; 0,980].
- Tabla: `tab_fig3_bootstrap_rho.csv`.

**Figura 4. PnL neta media por estrategia, entorno y tabla de comisión** (`fig4_pnl_por_estrategia`; apoya RESULTS §3 y §7)

- Media por ventana de 6 h de las 22 entradas del ranking completo en R1, R2, R3sh2 y R3. Hay un panel por tabla de comisión: retail, VIP9, LP con rebate y sin comisión.
- Las barras son el IC 95 % bootstrap por días. El eje es symlog y la línea vertical marca el cero.
- Con retail y VIP9, ninguna estrategia titular gana en ningún entorno: todas pierden, salvo T2, que no opera en R3 ni en R3sh2 (0 bp).
- Con LP con rebate hay dos medias positivas: M1 en R1 (véase abajo) y M3a en R3 (+3,5 bp, IC [−22,3; 29,0], indistinguible de cero).
- Sin comisión, varias tomadoras (T3, T4, T5, T7) ganan en la mayoría de los entornos, y P2 gana en R1.
- El caso de LP con rebate en R1 (M1 en +10⁴ bp) es un artefacto del llenado al toque: R1 llena todas las órdenes pasivas que toca el precio, y el rebate se cobra sobre ese volumen.
- Tablas: `tab_fig4_pnl_por_estrategia.csv` y `tab_pnl_completa.csv`.

**Figura 5. Rotación y PnL** (`fig5_rotacion_vs_pnl`; apoya RESULTS §3)

- **Panel (a):** log₁₀ del nocional negociado medio por ventana en R3 frente a la PnL neta en R3 con VIP9.
  - El ρ de Spearman es −0,968. Con la covariable de RESULTS (media del log de la rotación en R2 y R3) es −0,970.
  - Cuanto más rota una estrategia, más pierde. Es la lectura preregistrada: el ranking mide sobre todo la rotación.
- **Panel (b):** residuos de los rangos en R2 y en R3 después de regresarlos sobre el rango de la rotación.
  - El ρ parcial es 0,328, frente a un ρ bruto de 0,941. Descontada la rotación, la concordancia entre R2 y R3 es débil.
- Este análisis es descriptivo y su especificación se fijó después de la congelación (RESULTS §8).
- Tabla: `tab_fig5_rotacion_vs_pnl.csv`.

**Figura 6. Concordancia con R3 por tabla de comisión** (`fig6_rho_por_comision`; apoya RESULTS §2)

- ρ de Spearman (a) y τ_b de Kendall (b) entre R1, R2, R3sh2 o R3sh1 y R3, para cada tabla de comisión, con IC 95 % bootstrap por días. La línea de puntos marca 0,9, el umbral de H3.
- R3sh2 frente a R3 es el par más concordante en todas las tablas.
- La ventaja de R2 sobre R1 aparece con retail, VIP9 y LP con rebate, y desaparece sin comisión (0,951 frente a 0,949).
- R3sh1 queda por debajo de R3sh2: las reglas de R2 sobre el mercado simulado se parecen más a R3 que las de R1.
- Los IC de ρ y τ_b son descriptivos: el PREREG pedía informar estos valores sin prueba.
- Tabla: `tab_fig6_rho_por_comision.csv`.

**Figura 7. Ejecución E1–E5** (`fig7_ejecucion`; apoya RESULTS §5)

- Implementation shortfall medio (bp, VIP9) de las cinco estrategias de ejecución para órdenes padre de 10 y 50 BTC en 30 min, en R1, R2 y R3.
- Como referencia se dibuja la ley de raíz cuadrada IS = Y·σ_T·√(Q/V_T):
  - Y = 0,281, calibrado;
  - σ₃₀ₘᵢₙ = 16,0 bp y V₃₀ₘᵢₙ = 240 BTC, medianas de las cintas reales de evaluación;
  - se dibuja sola y sumada a la comisión taker de 2,3 bp.
- En R1 el IS no depende del tamaño.
- R2 penaliza el tamaño muy por encima de la ley de raíz cuadrada: de 6 a 12 bp a 50 BTC, porque suma el recorrido del libro y el propagador.
- R3 queda cerca de la referencia más la comisión (unos 3–3,5 bp).
- El orden de E1–E5 cambia entre entornos y tamaños: el ranking de ejecución no se transfiere.
- Tablas: `tab_fig7_ejecucion.csv` y `tab_fig7_referencia_raiz.csv`.

**Figura 8. Anexo exploratorio por debajo de 100 ms** (`fig8_anexo_latencia`; apoya RESULTS §6)

- **Exploratorio. Describe solo el modelo:** no hay datos propios del libro por debajo de 100 ms.
- PnL neta (a) y número de llenados (b) de M1, M3a, T4, T5 y P1b en R3 con rejillas de decisión de 1, 10 y 50 ms y latencia constante de 1 ms. Son 4 ventanas del 16 oct.
- El punto de 100 ms (zona sombreada) es la corrida principal, con 2 ms de latencia. La comparación con él mezcla rejilla y latencia.
- Con rejillas más finas, T5 duplica sus llenados y pierde más, y P1b también pierde más. M1 apenas cambia.
- Coste: unos 50–58 min de pared por ventana de 6 h a 1 ms, frente a unos 16 min a 100 ms.
- Tabla: `tab_fig8_anexo_latencia.csv`.

**Figura 9. Fidelidad del flujo de órdenes** (`fig9_fidelidad`; apoya RESULTS §3 y PREREG §9)

- **Paneles (a) y (b):** distribución, entre las 83 ventanas, de los cuantiles intraventana (p50, p80, p95 y p99; muestreo cada segundo) de VPIN y de |TI₅ₛ|.
  - Se compara la cinta real, vista en R1, con el mercado simulado de R3.
  - Las líneas discontinuas son los umbrales de T2: VPIN > 0,428 y |TI₅ₛ| > 0,7.
  - En la simulación el VPIN apenas llega a 0,30 incluso en el p99. La agrupación del signo de las órdenes es más débil que en el mercado real.
- **Panel (c):** fracción de ventanas en que T2 y T6 tienen algún llenado, por entorno.
  - T2 queda inactiva en todo el mercado simulado (R3sh1, R3sh2 y R3). En el real opera en el 63 % de las ventanas.
- Solo se guardaron los cuantiles por ventana, no las series completas.
- Tabla: `tab_fig9_fidelidad.csv`.

**Figura 10. Descomposición apilada por familia** (`fig10_descomposicion_por_familia`; apoya RESULTS §4)

- Para cada estrategia titular, agrupada por familia (creadores, tomadoras y dos patas), se apilan los tres términos de R3 − R1. El rombo marca el total.
- Fila superior: VIP9. Fila inferior: sin comisión. Cada panel tiene su propia escala lineal.
- Sin comisión, el término de costes de M1 baja de +31 965 a +1 442 bp. La mayor parte de la diferencia R2 − R1 de los creadores son comisiones sobre el volumen extra que genera el llenado al toque de R1.
- Para las tomadoras sin comisión, el término de costes es negativo (recorrido del libro y latencia) y del mismo orden que los demás.
- Tabla: `tab_fig10_descomposicion_por_familia.csv`.

**Figura 11. Fiabilidad y techo de ruido** (`fig11_fiabilidad`; apoya RESULTS §1, regla de informatividad)

- **Panel (a):** fiabilidad entre mitades (días pares/impares, corregida con Spearman–Brown) del ranking titular, por entorno y tabla de comisión.
  - Piloto: 39 ventanas y 10 días, solo R1 y R2.
  - Evaluación: 83 ventanas y 22 días.
  - Todas superan 0,98.
- **Panel (b):** ρ observado con R3 (marcador) frente al techo de atenuación √(fiab_A·fiab_B) (raya).
  - Todos los techos superan 0,98, muy por encima del umbral de informatividad de 0,7. H1 y H3 son informativas.
  - La distancia entre el ρ observado y el techo es discrepancia real entre entornos, no ruido de muestreo de ventanas.
- Tabla: `tab_fig11_fiabilidad.csv`.

---

## Tablas

| Fichero | Contenido |
|---|---|
| `tab_pnl_completa.csv` | PnL neta media, IC 95 % por días, 22 entradas × 7 entornos (R1, R2, R2lo, R2hi, R3sh1, R3sh2, R3) × 4 comisiones |
| `tab_fig1_rangos.csv` | Rangos de las titulares en R1, R2, R3sh2 y R3 (VIP9) |
| `tab_fig2_descomposicion.csv` | Términos de la descomposición (VIP9) |
| `tab_fig3_bootstrap_rho.csv` | Cuantiles de la distribución bootstrap de ρ y fracciones ≤ 0,5 y ≥ 0,9 |
| `tab_fig4_pnl_por_estrategia.csv` | PnL media e IC por estrategia, entorno (R1, R2, R3sh2, R3) y comisión |
| `tab_fig5_rotacion_vs_pnl.csv` | Rotación (log₁₀ USDT) en R2 y R3, PnL y residuos de rango |
| `tab_fig6_rho_por_comision.csv` | ρ, τ_b, sus IC y Jaccard top-3 por comisión y par |
| `tab_fig7_ejecucion.csv`, `tab_fig7_referencia_raiz.csv` | IS y fracción ejecutada de E1–E5; curva de referencia |
| `tab_fig8_anexo_latencia.csv` | PnL neta y bruta, llenados y coste de pared por rejilla |
| `tab_fig9_fidelidad.csv` | Cuantiles de VPIN y \|TI₅ₛ\| (mediana, p10 y p90 entre ventanas); fracción de ventanas activas de T2 y T6 |
| `tab_fig10_descomposicion_por_familia.csv` | Términos de la descomposición con VIP9 y sin comisión |
| `tab_fig11_fiabilidad.csv` | Fiabilidad (piloto y evaluación) y techo de atenuación frente al ρ observado |
