# 05 — Verificación de citas, cifras y comisiones (2026-11-11)

Alcance: comprobación de 01–04 y de PROPUESTA.md. No se ha implementado nada ni se han tocado los otros ficheros.

Método:
- Artículos: arXiv/alphaXiv (API de arXiv, texto completo con `answer_pdf_queries` cuando se indica), Crossref para los DOI, y páginas oficiales.
- Comisiones y latencias: páginas de Binance y fuentes secundarias, con su fecha.

Etiquetas: **[V]** visto en la fuente (URL y fecha); **[V-sec]** visto en una fuente secundaria; **[S]** solo en fragmentos de buscador, página no abierta o bloqueada; **[I]** inferido o de memoria.

---

## 0. Resumen: qué debe cambiar en PROPUESTA.md

Debe cambiar:

1. **La comisión: barrido incompleto y simétrico.** El 10 bp por lado es correcto para Regular (7,5 bp con BNB) [V]. Pero la operativa HFT real en Binance no paga eso:
   - VIP9 paga 1,1 bp maker y 2,3 bp taker (0,825 y 1,725 con BNB) [V].
   - El **Spot Liquidity Provider Program sigue existiendo, con rebates maker negativos**: 0 / −0,4 / −0,6 / −0,8 bp desde sept. de 2024 [V].
   - La frase de 01 «Binance cerró en noviembre de 2023 su programa de liquidez spot con rebates» es **falsa**. El anuncio citado solo cerraba un tramo promocional temporal (§3.2).
   - **Cambio propuesto:** factor de comisión **asimétrico maker/taker**, con al menos {Regular 10/10; VIP9 1,1/2,3; LP −0,8/2,3; 0/0} bp. El valor «2 bp simétrico» no corresponde a ningún nivel real.
2. **«El comportamiento de las estrategias no depende de la comisión».** Esto contradice 01 §1.2, donde GLFT suma f_m a cada δ, y la recomendación de 02 de filtrar entradas por coste. Hay que elegir una de dos opciones:
   - (a) estrategias ciegas a la comisión: δ sin f_m y umbrales fijos. Se documenta que no son óptimas para cada nivel de comisión;
   - (b) correr R3 por nivel de comisión, lo que multiplica el coste de R3.

   Recomiendo (a) para el ranking principal y (b) solo para 2–3 estrategias.
3. **H1 tal como está casi no tiene potencia si se lee como afirmación poblacional** (§2.2). Exige que la cota inferior del IC95 % de ρ(R2,R3) supere 0,5.
   - Con S ≈ 14–16 estrategias independientes y ρ verdadero = 0,6, la probabilidad de aceptarla es ≈ 7–8 %. Con ρ = 0,8 es ≈ 50 %.
   - Hay que (i) declarar explícitamente que H1 es **condicional al conjunto de estrategias**, con bootstrap de ventanas, o (ii) rebajar el umbral, o (iii) ampliar S.
   - Y no contar como estrategias independientes las anclas ni las réplicas de tamaño (M3a y T4 a 1 BTC).
4. **Descomposición.** La identidad es exacta solo para el PnL de cada estrategia y ventana, no para los rangos ni para ρ (§2.3). Además:
   - R3 − R3sh no es impacto endógeno puro: mezcla impacto y reacción con el cambio de regla de llenado (modelo de cola de R2 frente al motor de casado real de la sim).
   - La misma semilla no elimina el ruido si la trayectoria de la sim diverge al recibir la primera orden [I].

   Hay que renombrar o reformular los términos.
5. **Ventanas de evaluación.** Del 16 oct al 7 nov hay 23 días, es decir **92 ventanas** de 6 h, no 83. Si faltan 9 ventanas por huecos de datos, hay que decirlo. Si no, corregir el número y el coste (≈ 18 × 92 × 0,25 ≈ 414 h·núcleo solo en R3).
6. **Tick en bp.** Con BTC ≈ 73 600 USDT (bookTicker del 2026-11-11 [V]), 1 tick = **0,0014 bp**, no 0,001 bp. Además 03 dice «~0,0001 bp», que es 10× menos de lo correcto. La conclusión cualitativa (spread ≈ 0) no cambia.
7. **Citas en PROPUESTA y 04 que hay que matizar** (detalle en §1):
   - Xue 2026: el τ_b = 0,21 frente a 0,70 es solo en el régimen de alta volatilidad (en calma es 0,82). La familia BH de Xue es otro contraste, no la concordancia.
   - Kadian et al.: su «SRCC» es una correlación de Pearson.
   - LOB-Impact Benchmark: correcto; la sombra «ciega» solo se aplica a la fase de *build-up*.
   - 2610.38442: estudia E-mini S&P, no cripto. El impacto pasivo sale 22× menor que el de órdenes de mercado.
8. **La frase «no hay datos sub-100 ms» es una limitación del laboratorio, no de Binance.** Binance publica trades y bookTicker en tiempo real y SBE depth a 20 ms (spot, desde ago. de 2026) [V]. Conviene redactarlo así en la memoria (§5).

No cambia:
- El cálculo de coste a 15 min·núcleo.
- Los periodos de calibración y evaluación, que respetan el sellado (BTC ≤ 7 nov).
- La recomendación de bootstrap por días (LOB-Impact Benchmark la respalda literalmente).
- El tamaño del tick (0,01, [V]).

---

## 1. Citas

Todas las IDs de arXiv comprobadas existen y apuntan al artículo correcto (ninguna inventada ni desplazada, incluidas las de numeración alta 2609.31260, 2610.30891, 2610.31903, 2610.37324 y 2610.38442). Ningún DOI resuelve a otro artículo. Los fallos son de **contenido atribuido**, de **metadatos** o de **enlaces web**.

«Texto» indica hasta dónde se leyó cada fuente: completo (T), solo el resumen (A), o la página web (W).

### 1.1 Artículos de los que depende PROPUESTA.md

| Referencia | ¿Existe? | Metadatos correctos | ¿Apoya la afirmación? | Corrección | Texto |
|---|---|---|---|---|---|
| arXiv 2610.27100 *LOB-Impact Benchmark* | sí | Nigmatulin, Mohl, Frey, Li, Marti-Shahandeh, Cucuringu, Calinescu, Foerster, Zohren (Oxford/UCLA); ICAIF '26, DOI 10.1145/3858063.3858909 | **sí** (a, b, c) | La literalidad de (c) es casi exacta: con < 5 días el IC contiene el valor de muestra completa solo el 40–68 % de las veces. Matiz: el control «ciego» se aplica a la fase de *build-up*, no a cada inyección. «Los generadores valoran mal el impacto» es una lectura justa de sus resultados (exponentes 0,63–1,21 frente a 0,5), no una frase literal. | T |
| arXiv 2610.38442 | sí | Hafsi, Lillo, Szymanski, «Calibration of Passive Market Impact with a Queue-Sensitive Propagator Model», oct. 2026, preprint | **sí** (tema) | Añadir: datos de E-mini S&P 500, no cripto. Un programa pasivo mueve el mid ≈ 6 % de un tick, 22× menos que el mismo volumen con órdenes de mercado. Esto apoya que en R2 se ignore el impacto pasivo como aproximación de primer orden. | T |
| arXiv 2610.05077 Xue 2026 | sí | Weicheng Xue (Virginia Tech), «How Execution Assumptions Change Short-Horizon Sharpe Rankings…», preprint cs.LG | **parcial** | Son 12 políticas (5 LLM + 7 clásicas) en 6 *execution settings*; «regímenes» en el artículo son los 3 de mercado. El 0,21 [0,00; 0,52] frente a 0,70 es **solo en alta volatilidad** (en calma, 0,82 [0,48; 0,94]); el autor dice que «no es un tamaño de efecto general». «Entre terciles de turnover»: parcial (dentro de tercil τ_b = 0,67; comprobación descriptiva con 4 políticas por tercil). La cita literal es «A leaderboard should therefore be rerun, rather than adjusted one score at a time». §5.8: sí (1,0 → 0,81 → 0,43). La familia BH es un DiD de fragilidad frente a buy-and-hold, **no** la concordancia. Jaccard solo top-3, no top-5. | T |
| TLOB/MLPLOB, arXiv 2502.15757 | sí | Berti & Kasneci 2025, preprint arXiv (sin revista encontrada) | **sí, con alcance** | El «BTC (2023)» es el perp BTCUSDT de Binance, 12 días de enero de 2023 a 250 ms; h=10 ≈ 1 s y h=100 ≈ 10 s; test de 1 día. El −6,7 F1 en INTC es solo a h=50 y con un único día de 2012. El umbral = spread medio se probó solo en TSLA y los autores lo atribuyen «probablemente» al desequilibrio de clases. «No maduro para trading»: literal. | T (hasta §7.6) |
| LOBFrame, arXiv 2403.09267 | sí | Briola, Bartolucci, Aste, «Deep Limit Order Book Forecasting: A microstructural guide», **Quantitative Finance 25(7):1101–1131, 2025** | **sí** | Citar QF 2025. Alcance: solo DeepLOB, 15 acciones NASDAQ 2017–2019. p_T 0,04–0,15 son medias por clase de tick sin umbral; por acción va de 0,01 a 0,19. | T parcial |
| LOBCAST, arXiv 2308.01915 | sí | Prata et al., **Artificial Intelligence Review 57(5):116, 2024** | **parcial** | «Se desploma» exagera: el F1 baja a 48–61 % en LOBSTER. «Baja robustez» está mal dicho: el problema es la **generalización**; en el artículo «robustez» significa reproducir lo publicado en FI-2010. Son 13 modelos + 2 *baselines*. | T |
| RL-Exec, arXiv 2511.07434 | sí | Duflot & Robineau, oct. 2025, preprint | **sí** | +2,25 [0,95; 3,60] / +7,59 / +22,96 bp. La significación bajo ×½/×2 solo se afirma a 60–120 min. Datos: 1 s, profundidad 20, entrenamiento ene. 2020 y test feb. 2020 (27 días). Las tres limitaciones las declaran los propios autores. | T |
| Kadian et al., arXiv 1912.06321 | sí | IEEE Robotics and Automation Letters 2020 | **sí, con matiz** | El «SRCC» se define como correlación de **Pearson** pese al nombre. 0,18 (éxito) / 0,60 (SPL); tras ajustar, 0,84 / 0,88. Las 9 inversiones son por SPL y bajan a 5. | T |
| Bieganowski & Ślepaczuk, arXiv 2602.00776 | sí | «Explainable Patterns in Cryptocurrency Microstructure», U. Varsovia, 2026, preprint | **sí** (VWAP: parcial) | t = −0,667. Maker BTC t = 1,25 (no significativo). «Tercera familia» es un orden de enumeración, no un ranking declarado (aunque en BTC es la feature n.º 3). El artículo es ambiguo sobre si contrasta frente a buy & hold o frente a media cero. | T |
| arXiv 2502.18625 *Market Maker's Dilemma* | sí | Albers, Cucuringu, Howison, Shestopaloff, **Quantitative Finance 25(6):919–947, 2025** | **sí** | Experimento real en el perp USDT-M: 232 897 órdenes maker mínimas, feb. 2024. Retorno medio a 5 s ≈ −0,8 bp (−0,3 bp neto de rebate). Concluye que las estrategias MM habituales son «highly unprofitable». | T |
| Wang, arXiv 2506.05764 | sí | Haochuan Wang (UChicago), 2025, preprint | **parcial** | **Un solo día** (2025-01-30). 0,65 es el máximo en bruto; con suavizado Savitzky–Golay llega a ≈ 0,73. Con 40 niveles, el test baja a ≈ 5 400 observaciones. | T |

### 1.2 Informe 01 (market making)

Todas las IDs existen. Revisadas a nivel de resumen salvo las marcadas con (T).

| Referencia | ¿Existe? | Metadatos | ¿Apoya la afirmación? | Corrección |
|---|---|---|---|---|
| 2606.01477 | sí | Feys, «Avellaneda-Stoikov and Cartea-Jaimungal as One Framework…», 2026, un solo autor | sí | Es un teorema de unicidad (φ = γσ²/2), no una no-identificabilidad estadística. |
| 2609.11614 | sí | Moret & Lillo, «Deep Learning of Robust Market Making under Regime-Switching Order Flow» | **parcial** | **No conserva la estructura GLFT.** Es un DQN distribucional (C51) comparado con GLFT. Reescribir. |
| 2605.21707 | sí | Asadulaev, «Zero-shot adaptation to order book dynamics» | sí | — |
| 2610.31903 | sí | Chávez Casillas & Gan 2026 | sí | — |
| 2508.20225 (T) | sí | Barzykin (HSBC), Bergault (Dauphine), Guéant (Paris Cité), Lemmel (EPFL), «Optimal Quoting under Adverse Selection and Price Reading» | parcial | Hay dos mecanismos distintos: selección adversa (los llenados mueven el precio) y *price reading* (el sesgo de la cotización mueve el precio). No fundirlos. |
| 2608.18195 | sí | Cheridito & Weiss 2026 | sí | — |
| 2506.11843 | sí | Sfendourakis 2025 | sí | — |
| 2605.06405 | sí | Nam Anh Le 2026, «Funding-Aware Optimal MM for Perpetual DEXs» | sí | Calibrado en Hyperliquid, no en Binance. |
| 2305.15821 | sí | Guo, Lin, Huang 2023 | sí | — |
| 2207.09951 | sí | Gašperov & Kostanjčar, IEEE Control Systems Letters 6 (2022) | sí | Añadir la revista. |
| 2509.12456 | sí | Zimmer & do Valle Costa 2025 | sí | — |
| 2610.16524 (T) | sí | Acero (J.P. Morgan), Plank, Zhang (Imperial) | sí | — |
| 2609.22785 | sí | Yang & Xu 2026 | sí | — |
| 2611.09012 | sí | Nand & Guney 2026 (6 páginas) | sí | — |
| 2610.26789 | sí | Lejmi 2026 | **parcial** | Trata de libros de **mercados de predicción** (Polymarket). Decirlo. |
| 2610.30891 | sí | Onger & Foscari 2026 | sí | — |
| 2606.05882 | sí | Ochędzan & Antulov-Fantulin 2026 | sí | — |
| 2609.31260 | sí | Rosenzweig, «Agentic Limit Order Books…» | sí | — |
| 2610.37324 | sí | Chávez Casillas & Gan 2026 | sí | Su resultado es mixto: pierde frente al benchmark de 2 ticks. |
| Moallemi & Yuan (T) | sí | Working paper Columbia 2016/2017, SSRN 2996221 | sí | El enlace es un **servidor de pruebas**. Usar https://business.columbia.edu/sites/default/files-efs/pubfiles/25461/queue-value-2016.pdf |
| Anuncio Binance 107ca50c… (W) | sí | «Limited-Time Offer: Unlock Greater Rebates With the Promotional Fee Tier in Binance Spot Liquidity Provider Program!», 2023-08-14 | **no** | Es un tramo promocional del 21 ago. al 19 nov. de 2023. El programa **no se cerró** (ver §3.2). |
| Blog nikhilpadala…/rebate-capture-maker-taker | **no** | redirige a la portada | no comprobable | Eliminar. |
| Hummingbot (3 enlaces) | sí | — | sí | El tercero redirige a hummingbot.org/blog/guide-to-the-avellaneda--stoikov-strategy/. |
| Tutorial GLFT de hftbacktest | sí | — | sí | Literal: «we will not consider the order queue position». |
| Guéant 2017, arXiv 1605.01862 (T) | sí | Applied Mathematical Finance 24(2) (revista de memoria) | sí, como caso particular | Las fórmulas de 01 son el caso Δ = 1, ξ = γ (modelo A, CARA). Decirlo. La c₂ de hftbacktest no incluye σ: no mezclar convenios. |

### 1.3 Informe 02 (señales y ejecución)

Todas las IDs existen. Revisadas a nivel de resumen salvo las de §1.1.

| Referencia | ¿Existe? | ¿Apoya? | Corrección |
|---|---|---|---|
| 2606.15715 (Barone & Lillo, Hyperliquid) | sí | sí | — |
| 2608.21888 (Kitron & Wengrowicz) | sí | sí | Añadir que el edge bruto es ≈ 1,3 bp, inferior a un coste de 5 bp por ida y vuelta: refuerza la tesis. |
| 2607.09426 (Kim & Hansen, *Quarter-Hour Effect*) | sí | sí, con otra redacción | Son ráfagas en las **fronteras** de 1, 5 y 15 min y en la hora en punto, no «minutos 1, 5 y 15». |
| 2611.04533 (Bıçkı & Akdoğan) | sí | sí | — |
| 2610.02917 (ETH, compact transformers) | sí | sí | Datos AAPL, BAC y electricidad, **no cripto**. Es un workshop de NeurIPS 2026. |
| 2606.25986, 2610.21081 (StochLOB, Coinbase), 2609.31491 (UQ-LOB), 2611.02866 (TensorLOB, solo FI-2010) | sí | sí | — |
| 2610.28753 (Mohl et al., Oxford, ICAIF 2026) | sí | sí | — |
| 2610.20104 (Acero, JPM) | sí | sí | Un solo autor. |
| 2606.00060 (Bysik & Ślepaczuk) | sí | sí | — |
| 2610.03369 (MoE ejecución) | sí | sí | Ningún modelo bate a TWAP; las conclusiones se invierten entre 30 y 100 semillas. |
| 2605.20348 / 2610.00619 (Koulouris & Campajola) | sí | parcial / sí con matiz | El primero no habla de «colusión» (solo resultados supracompetitivos). Ambos usan un juego Almgren–Chriss estilizado. |
| 2507.06345, 2511.15262, 2510.22206 (ICAIF 2025) | sí | sí | — |
| 2506.08718 Plazuelo Pascual et al. | sí | **parcial** | Es un informe de proyecto (Arfima/UC3M). El IS de CME es 0,52–0,56 en 4 de 5 eventos; en el 5-ago-2024 lideró el spot. Los retardos HY son **55–150 ms**, no «milisegundos». |
| researchsquare rs-10147582 (Lim 2026) | sí | sí | No revisado por pares; la rejilla de 5 s no resuelve adelantos menores. |
| 2108.09750 Albers et al. | sí | sí | — |
| mexc.com/news/660610 | **no accesible** (HTTP 410) | no comprobable | Sustituir por Kaiko, The Block o CryptoQuant. |
| 2501.03171 | sí | sí | **Autores mal**: es Li, Chen & Liu (2025), no «Lu et al.». |
| 2505.02139 LOBench | sí | sí | Datos de acciones A chinas. |
| 2502.09172 LOB-Bench | sí | sí | ICML 2025 confirmado. |
| Kolm, Turiel & Westray | sí | sí | Math. Finance 33(4):1044–1081, 2023. |
| Cont, Cucuringu & Zhang (2112.13213) | sí | **parcial** | El R² fuera de muestra es negativo, pero los autores afirman que los OFI cruzados rezagados **sí** mejoran el pronóstico y el PnL, con efecto de corta duración. Reformular. |
| Easley, O'Hara, Yang & Zhang 2024 | sí | parcial | Predicen el **signo de cambios** en volatilidad, autocorrelación, etc., no retornos; accuracy ≈ 0,53–0,54. |
| Almgren & Chriss | sí | sí | Año **2001** (J. Risk 3(2)), no 2000. |
| Cartea, Donnelly & Jaimungal | sí | sí | Citar Applied Math. Finance 25(1), 2018, DOI 10.1080/1350486X.2018.1434009. |
| Resto de clásicos (Gould & Bonart, HY, HRY, Hawkes, DeepLOB, TransLOB, Sirignano & Cont, Lucchese et al., Obizhaeva & Wang, Lehalle & Mounjid/Neuman, MLOFI, GOFI, Anantha & Jain) | sí | sí (metadatos) | — |

### 1.4 Informe 03 (impacto) — incluye todas las marcadas «de memoria» o «solo abstract»

| Referencia | ¿Existe? | ¿Apoya? | Corrección |
|---|---|---|---|
| 2611.10574 (Fujiwara, Sato, Kanazawa) | sí | sí | Es un teorema *no-go*: el núcleo inferido sale transitorio **aunque el impacto real sea permanente**. Refuerza la sensibilidad ±30 %. |
| 2606.07059 (Bonart) | sí | sí | — |
| 2610.10053 (Bouchaud, Mastromatteo, Tóth) | sí | sí | Es una crítica a Bonart, no un respaldo. |
| 2502.16246 (Maitrier et al., TSE) | sí | sí | — |
| Kyle 1985, Econometrica 53(6):1315–1335 | sí | **parcial** | En el modelo de una subasta, λ = σ_v/(2σ_u) = ½·√Σ₀/σ_u. En subasta continua, λ = √Σ₀/σ_u (sin ½). Decir a cuál se refiere. |
| Tóth et al. 2011 | sí | sí | Phys. Rev. X 1, 021006. |
| Cont, Kukanov, Stoikov | sí | sí | J. Financial Econometrics 12(1):47–88 (2014). |
| Cont, Stoikov, Talreja 2010 | sí | sí | Operations Research 58(3):549–563. |
| ABIDES 1904.12066 | sí | sí | Latencia por pares con ruido: confirmado. Es un preprint arXiv. |
| Said 2022 | sí | **no** para «Y ~ 0,5–1» | Said no da rango para Y. Citar Tóth et al. 2011 o Bouchaud et al. 2018. |
| Donier & Bonart 1412.4503; Donier et al. 1412.0141; Bouchaud et al. 2004 | sí | sí | MML 1(2) 2015; QF 15(7) 2015; QF 4(2) 2004. |
| Lokin & Yu 2403.02572 | sí | parcial | Son «semi-analíticas», no forma cerrada. Datos de FX spot. |
| Almgren, Thum, Hauptmann, Li 2005 | sí | sí | Risk 18(7). Exponente temporal ≈ 0,6 y permanente ≈ lineal (de memoria y de la tabla de Said). |
| Gatheral 2010, QF 10(7):749–759 | sí | sí, con precisión | Con G ~ τ^{−γ} y f ~ v^δ, las condiciones necesarias son **γ + δ ≥ 1** y γ ≥ 2 − log 3/log 2 ≈ 0,415 (vía Schneider & Lillo, arXiv 1612.07742). No son suficientes. |
| Docs de hftbacktest | sí | parcial | RiskAdverse: sí. Las etiquetas «conservador/moderado» para n = 2/3 **no** están en la documentación: presentarlas como interpretación propia. |
| Docs de NautilusTrader | sí | sí | queue_position (por defecto False), prob_fill_on_limit = 1,0 y StaticLatencyModel confirmados. URL válida: https://nautilustrader.io/docs/nightly/concepts/behavioral_models/ |

**Error numérico de 03 §5:** «tick 0,01 USDT → ~0,0001 bp» es incorrecto; el valor correcto es 0,0014 bp a 73 600 USDT (§2.4).

### 1.5 Informe 04 (métricas)

- **IDs 2026, sí y correctas:** 2611.03384 (Benhamou et al., PROMOTE), 2609.34510 (Yu et al.), 2603.24137 (Noble, Rosenbaum, Souilmi).
- **IDs anteriores:** 2402.17359 es una revisión de simuladores **de LOB**, no de mercado en general. MarS 2409.07486 correcto.
- **Vyetrenko et al. 1912.04941:** taller de NeurIPS 2019, no 2020 (salvo que se cite la versión de ICAIF '20, no verificada).
- **Constantes:**
  - Fieller: 1,06/(n−3) y 0,437/(n−4), comprobadas solo en fuente secundaria.
  - Bonett & Wright: (1+r²/2)/(n−3), correcta.
  - RBO con p = 0,8: 86,1 % del peso en el top-5, recalculado y correcto.
- **Resto de DOI** (Zou, Mogstad et al., Hall & Miller, MCS, Lo, Ledoit–Wolf, Bailey–López de Prado, Politis–Romano, Künsch, Romano–Wolf, White, Hansen SPA, HLZ, Nosek, Harvey, Arnott et al., Kendall, Perold, Steiger, Cont): resuelven al artículo correcto.
- **Harvey & Liu, «Backtesting»:** publicado en JPM 42(1), 2015.

---

## 2. Cifras y método de PROPUESTA.md

### 2.1 IC95 % de Spearman (Fisher z, ρ̂ = 0,6)

z = atanh(0,6) = 0,693; IC = tanh(z ± 1,96·SE).

| n | SE = 1/√(n−3) | SE = √(1,06/(n−3)) (Fieller, correcto) | SE = 1,06/√(n−3) (literal del encargo) | Bonett–Wright |
|---|---|---|---|---|
| 12 | [0,04; 0,87], ancho 0,83 | [0,02; 0,88], ancho 0,86 | [0,00; 0,88], ancho 0,88 | [−0,02; 0,89] |
| 16 | [0,15; 0,85] | [0,13; 0,85] | [0,12; 0,85] | [0,10; 0,86] |
| 19 | [0,20; 0,83] | [0,19; 0,83] | [0,17; 0,84] | [0,16; 0,84] |
| 20 | [0,21; 0,82], ancho 0,61 | [0,20; 0,83], ancho 0,63 | [0,19; 0,83], ancho 0,65 | [0,18; 0,84] |

- **Notación.** El factor de Fieller es de la **varianza**, no del error típico: SE = 1,03/√(n−3). Usar 1,06/√(n−3) como SE exagera un poco el intervalo.
- **Las cifras de 04** (n = 12: [0,02; 0,88]; n = 20: [0,20; 0,83]) son correctas con la fórmula de Fieller.

### 2.2 Potencia

**n necesario para detectar ρ ≠ 0** (bilateral, α = 0,05, potencia 0,8):

| ρ | n (SE simple) | n (Fieller) |
|---|---|---|
| 0,5 | 29 | 31 |
| 0,6 | 19 | 20 |
| 0,7 | 13–14 | 14 |
| 0,8 | 9–10 | 10 |

La tabla de 04 es correcta.

**Potencia para detectar ρ ≠ 0** (Fieller):

| ρ | n = 12 | n = 16 | n = 19 | n = 20 | n = 30 |
|---|---|---|---|---|---|
| 0,5 | 0,36 | 0,49 | 0,57 | 0,60 | 0,79 |
| 0,6 | 0,52 | 0,68 | 0,77 | 0,79 | 0,94 |

**Potencia de H1** (aceptar si la cota inferior del IC95 % > 0,5), como inferencia sobre estrategias, Fieller:

| ρ verdadero | n = 16 | n = 19 | n = 30 | n = 50 |
|---|---|---|---|---|
| 0,6 | 0,07 | 0,08 | 0,11 | 0,16 |
| 0,7 | 0,20 | 0,23 | 0,36 | 0,56 |
| 0,8 | 0,49 | 0,57 | 0,79 | 0,96 |
| 0,9 | 0,90 | 0,95 | ≈1 | ≈1 |

Consecuencias:
- **Tamaño efectivo.** Las 19 entradas incluyen 3 anclas y 2 réplicas de tamaño, así que S efectivo ≈ 14.
- **Anclas.** A0 tiene PnL ≡ 0 en todos los entornos, y las anclas son concordantes casi por construcción. Inflan ρ. Recomiendo calcular ρ **sin anclas** como titular y con anclas como secundario [I].
- **H1 con bootstrap de ventanas** es condicional a estas estrategias. Puede tener IC mucho más estrechos, pero entonces no generaliza a «estrategias de este tipo». Hay que escribirlo así.

### 2.3 Identidad de la descomposición

**Lo que es exacto.** R3 − R1 = (R2 − R1) + (R3sh − R2) + (R3 − R3sh) es una suma telescópica: es una identidad algebraica para cualquier X_{s,w} y en cada réplica bootstrap.

**Lo que no se sigue de ella:**
1. **No se traslada a rangos ni a ρ.** ρ(R1,R3) no se descompone aditivamente en ρ de los eslabones. La caída de ρ por eslabón es descriptiva.
2. **Qué R3sh entra en la identidad.** PROPUESTA calcula R3sh con reglas de R1 y de R2. Solo la versión R3sh-R2 entra en la identidad; R3sh-R1 sirve para el factorial 2×2 de 04.
3. **Δendógeno no es puro.** R3 − R3sh(R2) cambia a la vez (i) el impacto y la reacción de los agentes y (ii) la regla de llenado: el modelo de cola probabilístico de R2 frente al casado real del motor. El término mezcla «impacto endógeno» y «error del modelo de llenado de R2». Llamarlo «endógeno + llenado», o añadir una sombra con llenado por casado virtual si la sim lo permite [I].
4. **Comisión.** Debe aplicarse igual en los cuatro términos para que la identidad mida lo mismo a cada nivel de comisión.
5. **Semilla común.** Es determinista y reduce varianza, pero tras la primera orden la trayectoria de la sim puede divergir (efecto mariposa en el estado de los agentes). R3 − R3sh incluye entonces ruido de trayectoria [I]. Se recomienda medirlo: estrategia nula que envía y cancela una orden mínima, comparada con la sombra.

### 2.4 Tick en bp y spread

- **Tick.** PRICE_FILTER tickSize = 0,01 en BTCUSDT [V: data-api.binance.vision/api/v3/exchangeInfo, 2026-11-11].
- **Precio.** bookTicker del 2026-11-11 a las ≈ 00:30 UTC: bid 73 644,00 / ask 73 644,01 [V].
- **Conversión.** 0,01/73 644 = 1,36·10⁻⁷ = **0,0014 bp**. A 10⁵ USDT serían 0,001 bp, así que 01 y 02 valen como orden de magnitud. 03 («~0,0001 bp») está **mal en un factor 10**.
- **«Spread típicamente 1 tick».** Dos instantáneas [V] dan 1 tick. **No** encontré una estadística publicada rigurosa: Kaiko solo dice «rango estrecho» [V-sec]. Para la memoria, hay que medirlo con los datos propios (fracción del tiempo con spread = 1 tick) y no citarlo como hecho bibliográfico.

---

## 3. Comisiones de Binance

### 3.1 Spot, niveles VIP

Fuente: https://www.binance.com/en/fee/schedule, consultada el 2026-11-11 (la página no lleva fecha) [V]. Valores en %; con BNB se aplica un descuento del 25 %.

| Nivel | Volumen 30 d (USD) y saldo BNB | Maker / Taker | Con BNB |
|---|---|---|---|
| Regular | < 1 M | 0,100 / 0,100 | 0,075 / 0,075 |
| VIP1 | ≥ 1 M y ≥ 5 BNB | 0,090 / 0,100 | 0,0675 / 0,075 |
| VIP2 | ≥ 5 M y ≥ 25 | 0,080 / 0,100 | 0,060 / 0,075 |
| VIP3 | ≥ 20 M y ≥ 100 | 0,040 / 0,060 | 0,030 / 0,045 |
| VIP4 | ≥ 75 M y ≥ 500 | 0,040 / 0,052 | 0,030 / 0,039 |
| VIP5 | ≥ 150 M y ≥ 1 000 | 0,025 / 0,031 | 0,01875 / 0,02325 |
| VIP6 | ≥ 400 M y ≥ 1 750 | 0,020 / 0,029 | 0,015 / 0,02175 |
| VIP7 | ≥ 800 M y ≥ 3 000 | 0,019 / 0,028 | 0,01425 / 0,021 |
| VIP8 | ≥ 2 000 M y ≥ 4 500 | 0,016 / 0,025 | 0,012 / 0,01875 |
| VIP9 | ≥ 4 000 M y ≥ 5 500 | 0,011 / 0,023 | 0,00825 / 0,01725 |

El intervalo «~1–2 bp en niveles altos» de 02 es correcto en orden de magnitud. Ningún nivel VIP tiene maker negativo.

### 3.2 Spot Liquidity Provider Program (rebates)

- **2022-02-14 [V]:** https://www.binance.com/en/support/announcement/0a24d83ea978466a9525c603e89368ce
  - Tramos por cuota semanal de volumen maker: 0,05 / 0,15 / 0,50 / 2,00 %.
  - Maker por tramo: 0 / −0,4 / −0,6 / −1,0 bp. El taker se queda en el del nivel VIP.
- **2023-08-14 [V]:** el anuncio citado por 01.
  - Añade un tramo promocional temporal (cuota 1,25 %, −0,8 bp) del 21 ago. al 19 nov. de 2023.
  - Excluye el volumen de pares con comisión cero.
  - **No cierra el programa.**
- **2024-08-26, efectivo el 9 y 17 de sept. de 2024 [V]:** https://www.binance.com/en/support/announcement/6311b67d26804bf48c5d62f5beb91202

  | Tramo | Cuota maker semanal | Maker |
  |---|---|---|
  | 1 | 0,05 % (o 25 M USD semanales) | 0 bp |
  | 2 | 0,15 % | −0,4 bp |
  | 3 | 0,50 % | −0,6 bp |
  | 4 | 1,00 % | −0,8 bp |

  Hay prueba de 4 semanas para cuentas con > 20 M USD de volumen maker en 30 días.
- **2025-06-04 [V-sec]:** «Altcoin LiquidityBoost»: −0,5 / −1 bp en unos 18 pares de altcoins (The Block). Binance dice que los programas maker spot «en exchanges grandes» tienen techo en ≈ 0,8 bp.
- **Noviembre de 2026:** no encontré la tabla vigente. Lo más probable es que siga en 0 a −0,8 bp [I].

### 3.3 Futuros USDⓈ-M

- **Base [V]:** Regular 0,02 % maker / 0,05 % taker; 10 % de descuento con BNB. FAQ https://www.binance.com/en/support/faq/360033544231, actualizada el 2026-05-01.
- **Niveles VIP [V-sec]:** datawallet, 2026-08-01. VIP3 0,012/0,032 %; VIP9 0,000/0,017 %. La tabla oficial no se pudo renderizar.
- **Futures LP / MM Program, con rebates negativos [V]:**
  - 2022-07-20: USDT-M de −0,1 a −0,5 bp.
  - 2023-12-28, actualizado el 2024-03-22: USDT-M −0,3 / −0,4 / −0,5 bp; USDC-M −0,6 / −0,7 / −0,8 bp. Tramos por cuota maker semanal (≥ 0,20 / 0,60 / 1,50 %) o por ranking de cotización.
  - Fragmentos de buscador de 2025 [S] dan −0,5 bp (USDT-M) y −0,8 bp (USDC-M).
- **Promociones USDC-M [S]:** maker 0 % para todos los niveles hasta el 2025-09-03 y otra vez hasta el 2026-02-10.

### 3.4 Historia de las promociones BTC sin comisión (spot)

- **2022-07-08:** 0/0 en 13 pares BTC, incluido **BTCUSDT**; sin descuento BNB ni rebates [V-sec, CoinDesk 2022-07-06].
- **2023-03-22:** fin en todos los pares salvo BTC/TUSD. Kaiko midió una caída de ≈ 70 % de la liquidez de BTC-USDT [V-sec, FXStreet e Investing 2023-03].
  - Implicación para el TFG: **los datos de BTCUSDT de sept.–nov. de 2026 no están afectados por una promoción de comisión cero en ese par** [I].
- **2023-08-04:** BTC/FDUSD con 0/0 [V-sec, Cointelegraph].
- **2024-04-25 [V]:** en BTC/FDUSD, Regular y VIP1 pasan a maker 0 / taker 0,10 %; VIP2–9 y LP siguen con 0/0.
- **2026-01-29 [V]:** nota en la misma página (actualizada el 2026-01-15): taker estándar para todos en los pares FDUSD seleccionados, manteniendo maker 0 [V-sec, Coin-Turk].

**Consecuencia de diseño.** Desde 2023 parte del flujo HFT de BTC spot en Binance migró a pares con maker cero (TUSD y FDUSD), así que el flujo de BTCUSDT no es todo el mercado BTC spot de Binance [I, coherente con el dato de Kaiko].

---

## 4. ¿Cómo ganan dinero los traders algorítmicos/HFT reales con estas comisiones?

Respuesta corta: **no pagan 10 bp.** Los creadores de mercado grandes pagan 0 o cobran (0 a −0,8 bp spot, −0,3 a −0,8 bp futuros). Ganan fracciones de bp por unidad negociada con mucho volumen, y el riesgo de selección adversa se gestiona con latencia, cobertura entre venues y lectura del flujo. Con comisión retail, el HFT a 100 ms–minutos es inviable.

1. **Comisiones a escala.**
   - **[V]** La diferencia entre un taker retail (+10 bp) y un maker LP (−0,8 bp) es de ≈ 10,8 bp por lado (§3). Eso es mayor que el movimiento típico de BTC a 1 s–1 min.
   - **[V-sec]** Los MM de emisores de tokens cobran además por contrato: préstamo de tokens más opciones, o una cuota mensual (blocmates, Cointelegraph).
2. **Latencia y coubicación.** Ver §5.
   - **[V]** Aquilina, Budish & O'Neill (QJE 137(1), 2022; NBER w29011), en acciones del FTSE-100:
     - ≈ 1 carrera por minuto y símbolo, con duración modal de 5–10 µs;
     - ≈ 20 % del volumen;
     - un «impuesto» de ≈ 0,5 bp sobre el volumen y ≈ 5 000 M USD al año a escala global;
     - el top-6 de empresas gana más del 80 % de las carreras.
   - El valor está en llegar primero a cotizaciones viejas (*sniping*) o en retirarlas a tiempo.
3. **Economía del market making.**
   - **[I]** Por la teoría (Glosten–Milgrom 1985; Budish, Cramton & Shim 2015), spread efectivo = spread realizado + impacto (selección adversa). El MM gana el spread realizado neto de comisión.
   - **[V]** En el perp BTC de Binance, Albers et al. (QF 2025) miden un *markout* medio a 5 s de ≈ −0,8 bp por llenado maker. Con el rebate queda ≈ −0,3 bp. Las estrategias MM «de manual» son muy poco rentables, y funciona mejor cotizar en el toque a contracorriente del desequilibrio. **Con tick de 0,0014 bp en spot, el spread no paga nada:** el ingreso es rebate más gestión de selección adversa.
   - **[V-sec]** Virtu (10-K de 2024): ingreso neto ajustado de *trading* de 1 597,7 M USD (≈ 6,4 M USD/día), de los que 1 195 M son de MM. Es TradFi, con márgenes de fracciones de céntimo por acción.
   - **[V-sec, débil]** Wintermute 2021: ≈ 1,05 B USD de ingresos sobre ≈ 1,5 T USD de volumen, es decir ≈ 7 bp brutos (aritmética propia [I], volumen no confirmado). No usar como cifra firme.
4. **Arbitraje entre venues y base spot–perp/funding.**
   - **[V-sec]** Makarov & Schoar (JFE 2020): grandes *spreads* de arbitraje entre países, ligados a controles de capital.
   - **[V]** Schmeling, Schrimpf & Todorov, «Crypto carry» (BIS WP 1087, 2023): carry de futuros de hasta el 60 % anual y de media > 10 %, por demanda apalancada retail y escasez de capital de arbitraje; el carry alto predice *crashes*.
   - **[V]** He, Manela, Ross & von Wachter, «Fundamentals of Perpetual Futures» (arXiv 2212.06888, v7 2026-09): las desviaciones perp–spot son mayores que en FX y bajan con el tiempo; el arbitraje tiene Sharpe alto. Según un fragmento de buscador [S], es rentable incluso con las comisiones más altas de Binance.
   - **[V-sec]** Funding de BTC en Binance > 100 % anualizado en feb. de 2024 (FXStreet).
   - **[I]** El funding base del 0,01 % cada 8 h equivale a ≈ 11 % anual. La compresión de 2025 (capital tipo Ethena) no está verificada.
   - Es un negocio de horizonte de horas a días, **no de 100 ms**.
5. **Liquidaciones e internalización.**
   - **[V-sec]** Mecánica de Binance (FAQ 360033525371 y 360033525271): liquidación por *mark price*, el fondo de seguro absorbe la diferencia y hay ADL si se agota.
   - **[I]** Los MM ganan proveyendo liquidez a flujo forzado e insensible al precio durante cascadas. No encontré cuantificación.
   - **[S]** Internalización y PFOF en brókers cripto: el *working paper* de la SEC (DERA, ene. de 2025, Robinhood Crypto) habla de hasta 35 bp de nocional frente a ≈ 0,8 bp en acciones, según un resumen secundario. El PDF no se pudo leer.
6. **Edges típicos.**
   - **[V]** En equities las carreras valen ≈ medio tick (Aquilina et al.).
   - **[V]** En cripto, Albers et al. dan magnitudes de fracción de bp.
   - **[V]** Kitron & Wengrowicz 2026: reversión de 15 min con ≈ 1,3 bp brutos, por debajo de 5 bp de coste.
   - **No encontré cifras verificadas de practicantes de bp por operación ni de Sharpe en Binance.**
   - **[I]** Con 10 bp por lado, una estrategia a 100 ms–min necesita predecir movimientos de 20 bp por ida y vuelta, lo que es varias veces σ a esos horizontes. Esto confirma la «aritmética» de 01 y 02.

**Implicación para la PROPUESTA [I]:** el nivel de comisión **realista para un HFT** es LP o VIP9 (maker ≤ 0, taker ≈ 2 bp). El nivel de 10 bp representa a un aficionado. Ambos deben estar en el barrido y la memoria debe decir cuál representa a quién.

---

## 5. Latencias reales en Binance (encargo adicional)

| Aspecto | Hallazgo | Estado |
|---|---|---|
| Ubicación del motor | Binance no publica región ni AZ. Hay consenso práctico en **AWS Tokyo (ap-northeast-1)**. El 2025-04-15 Binance pausó retiros durante una incidencia de AWS Tokyo (Reuters). Glassnode Latency Monitor: WS-API y FIX van al origen en Tokyo, REST va tras CloudFront. harjus/GitHub: RTT ICMP 0,55 ms desde ap-northeast-1a a fix-md. | [V-sec]; incidencia [S] |
| AZ | Deltix (jun. de 2023) midió apne1-az1/az2/az4 con diferencias dentro del error (p50 3,8–4,6 ms). Las letras de AZ varían por cuenta; solo los AZ ID son comparables. | [V-sec]; nota [I] |
| Coubicación o conectividad privada | **No hay coubicación oficial ni PrivateLink.** Sí existen los endpoints **FAPI-MM / FSTREAM-MM** de baja latencia para futuros, solo para miembros de los programas LP, por lista blanca de IP en el VIP Portal (FAQ publicada el 2022-02-25, actualizada el 2026-01-02), sin cifras de latencia. Spot: api1–api4 («mejor rendimiento, menos estabilidad», 2023-05-26) y api-gcp (2023-06-06). | [V] |
| Ida y vuelta de órdenes | En Tokyo: WS-API spot ≈ 1,5–1,7 ms y futuros ≈ 4–6 ms (orden a actualización), mínimo ≈ 0,4 ms, según el foro dev.binance.vision. Glassnode: WS ≈ 0,7 ms, FIX ≈ 4,6 ms (sondas, no órdenes). REST GET desde Tokyo 8–23 ms, EE. UU. ≈ 164 ms, Alemania ≈ 268 ms (PapaProxy 2026-08; CCXT 2026-07). WS-API y FIX están **geobloqueados desde EE. UU.** | foro [S]; resto [V-sec] |
| Latencia del motor | «1,4 M órdenes/s» y «microsegundos» son marketing sin fuente técnica. No hay medición publicada. | [S] |
| Datos de mercado spot | JSON: trade, aggTrade y bookTicker en **tiempo real**; diff depth a 1000 ms o 100 ms. **SBE** (stream-sbe.binance.com) en producción desde el 2025-03-18: @trade y @bestBidAsk en tiempo real; @depth a 50 ms (2025-11-26), 25 ms (2026-05-05) y **20 ms (2026-08-04)**. **FIX** OE y Drop Copy desde el 2024-08-08, FIX Market Data desde el 2025-01-16; claves Ed25519; drop copy con 1 s de retraso. | [V] developers.binance.com (CHANGELOG, SBE modificado el 2026-10-30) |
| Datos de mercado de futuros | Diff depth a 100/250/500 ms; bookTicker por símbolo en tiempo real. URL dividida en /public, /market y /private; /ws y /stream antiguos retirados el 2026-04-23. No encontré SBE de futuros. | [V]; SBE [S] |
| Latencia del feed medida | Deltix (jun. de 2023), Tokyo, timestamp del exchange frente a recepción en kernel: media ≈ 4 ms, p99 < 13 ms en el agregado y p99 34–39 ms por AZ. | [V-sec] |
| Tick-to-trade en Binance | No hay cifras publicadas de practicantes. Cota: feed ≈ 1–5 ms + orden ≈ 0,5–5 ms, es decir **milisegundos**. AWS (blog Web3, 2025-07-24) dice que los HFT cripto apuntan a «low double-digit µs» de tick-to-trade *interno*; los *placement groups* recortan el RTT p50 un 37 %. | [I]; AWS [V] |
| Venues tradicionales | CME: motor en CyrusOne Aurora (DC3); fuera de Aurora ≥ 287 µs por fibra (Databento 2025-12-19) [V-sec]; mediana de entrada de 52 µs en 2012 [S]. INET (SIX): ≈ 14–37 µs ida y vuelta [S]. Microondas Aurora–Carteret: 3,98 ms ida (2016) [S], frente a ≈ 5,8 ms de suelo por fibra [I]. FPGA: STAC-T0 13,9 ns (AMD/Exegy, 2024) [V-sec]. Carreras de 5–10 µs (Aquilina et al.) [V]. | mixto |

Conclusiones para el laboratorio:

1. **La resolución del laboratorio es gruesa frente a la real.** El HFT en Binance trabaja a ≈ 1–5 ms, unas **20–100× más fino** que la resolución del laboratorio (100 ms). Es ≈ 3 órdenes de magnitud más lento que el HFT coubicado en CME o Nasdaq (µs, o ns con FPGA).
2. **El «HFT < 100 ms» simulado de la v1.0 es realista** como competidor que llega antes [I].
3. **Redacción en la memoria.** Hay que escribir «resolución del laboratorio ≥ 100 ms» y no «no existen datos sub-100 ms»: Binance da trades y BBO en tiempo real y SBE depth a 20 ms.
4. **Captura.** Capturar desde EE. UU. está geobloqueado para WS-API y FIX, y la VM está en EE. UU. Una medición propia de latencia requeriría una VM en Tokyo (enlaza con la nota de memoria sobre el geobloqueo del perp).

---

## 6. Huecos que quedan

- Tabla spot LP vigente en nov. de 2026.
- Tabla VIP de futuros oficial (no se renderizó).
- Anuncio oficial de Binance del cambio FDUSD de ene. de 2026.
- Estadística publicada de «spread = 1 tick».
- Cifras de PFOF de la SEC, en fuente primaria.
- Latencias de órdenes de Binance en fuente primaria y reproducible.
- AZ ID del motor.
- Cifras de practicantes de bp por operación y de Sharpe.
- Venues de memoria no reverificados: Guéant 2017 (AMF), Xu–Gould–Howison (MML), Gould & Bonart (MML 2016), Lehalle & Neuman (F&S 2019) y las constantes de Fieller en el original.
