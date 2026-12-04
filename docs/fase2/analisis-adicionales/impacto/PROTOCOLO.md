# Protocolo M1 — Curva de impacto del modelo de referencia v1.0 en R3

Estado: **análisis exploratorio posterior a los prerregistros del trabajo** (el del estudio 1 se congeló el 11 nov 2026,
sha256 2d176c95…; este experimento no figuraba en él). No contrasta ninguna hipótesis prerregistrada y no cambia ningún
resultado publicado. Es un **diagnóstico** del modelo, no una validación: el resultado se publica sea cual sea.
Este documento se congela (sha256 y hora en `CONGELADO.txt`) antes de la primera ejecución no piloto. Lo que cambie
después se anota en la sección «Desviaciones», al final.

## 1. Pregunta

¿Cómo responde el precio medio del mercado simulado (modelo de referencia v1.0, C99H1, tal como lo usó R3 en el
estudio 1) a una orden agresiva propia, según su tamaño?

1. Coste de ejecución (déficit de implementación frente al precio medio de llegada) en función del tamaño.
2. Desplazamiento del precio medio respecto de la misma ejecución sin la orden: en el pico, al terminar y a 1, 10, 60
   y 300 s de terminar (parte transitoria y parte que persiste).
3. Forma funcional: I = Y·σ·(Q/V)^δ. Estimar δ e Y con intervalo; situar δ frente a 1 (lineal) y 0,5 (raíz cuadrada).
4. Comparación con: (i) la ley de la raíz cuadrada con los parámetros de R2 del estudio 1; (ii) el coste que R1 y R2
   asignan a las mismas órdenes sobre los datos reales de la misma ventana e instante; (iii) el dato publicado de que
   10 y 50 BTC cuestan lo mismo en R3; (iv) el ruido de divergencia caótica medido con una orden ínfima.

No hay datos reales de impacto de órdenes propias. La comparación es con la forma funcional de la literatura y con lo
que asignan R1/R2; ninguna de las dos es una verdad de referencia.

## 2. Qué se ejecuta (sin tocar el modelo)

- Binario `xover-r3` del estudio 1 (binario 1.1 + crate del puente, configuración 1.0 de cada ventana; sha256
  `778ac4d1d49f9a4e3c99a8dc5d0a3d540237c244adfe5f5150b343bd7b5daa52`, el que recoge la tabla A5 de la memoria),
  repositorio xover en el commit 70a6f21 (solo lectura).
- Configuración de cada ventana: `val-v1-full/cfg/cfg_<ventana>.yaml` + sidecar, más el grupo del puente con la
  misma latencia constante de 2 ms y los mismos parámetros que en el estudio 1 (rejilla 100 ms, inicio 600 s,
  20 niveles, retraso de operaciones 10 ms y del perpetuo 100 ms). Ningún parámetro del modelo se cambia.
- La única diferencia con el estudio 1 está en el lado Python del puente: un controlador mínimo duerme hasta el
  instante de inserción, ejecuta UNA orden madre y vuelve a dormir hasta el final. Dormir no altera ningún evento
  simulado (el puente se limita a no hacer la llamada).
- Comprobación de equivalencia (piloto): con este controlador se reproduce la ejecución E5 de 50 BTC de la ventana
  20261016T00Z (semilla 7600, 2 700 s) del estudio 1 y se exige el mismo `log_hash` y las mismas ejecuciones.

## 3. Diseño

### 3.1 Contrafactual emparejado
Para cada unidad (ventana, semilla) se hace una ejecución de **control** sin ninguna orden. Cada ejecución
**tratada** es la misma ventana y semilla con una sola orden madre insertada en el instante t₀. Como el simulador es
determinista, tratada y control coinciden hasta t₀ y la diferencia posterior de precio medio es la respuesta a la
orden (más la divergencia caótica que la propia orden desencadena; véase el control de ruido, §3.5).

Controles de determinismo: (a) en las tres primeras unidades se repite el control y se exige el mismo `log_hash`
y la misma serie L1; (b) en TODAS las ejecuciones tratadas se exige que la serie L1 (100 ms) sea idéntica a la del
control hasta t₀ incluido (regla de exclusión, §6).

### 3.2 Modos
- **I (inmediata)**, la estrategia E5 del estudio 1: una orden a mercado por toda la cantidad en t₀; lo que el motor
  no ejecuta (la orden a mercado expira si se agota el lado contrario) se reenvía en el siguiente paso de 100 ms hasta
  completarla. La primera orden hija es la «orden a mercado única» (se informa aparte su fracción ejecutada y los
  niveles que recorre).
- **T (metaorden TWAP)**, la estrategia E1 del estudio 1 con horizonte 600 s: 60 hijas a mercado cada 10 s con
  objetivo acumulado X·(j+1)/60; en t₀+600 s se envía de una vez lo que falte.

### 3.3 Tamaños y lados
Compra y venta de 0,1; 0,3; 1; 3; 10 y 30 BTC en ambos modos, más el tamaño de control de ruido: 0,001 BTC en el modo I
(100 lotes, el de la prueba R3-tiny del estudio 1) y 0,006 BTC en el modo T (10 lotes por hija). 7 tamaños × 2 lados ×
2 modos = 28 ejecuciones tratadas por instante.

### 3.4 Ventanas, semillas, instantes
- Ventanas: las del periodo de evaluación del estudio 1 (16 oct – 7 nov 2026, 83 ventanas válidas) con índice
  i ≡ 2 (mod 5) en el orden de `xover/configs/windows.json`: 16 ventanas (índices 2, 7, …, 77), repartidas entre días
  y entre las cuatro horas de inicio. La ventana del piloto (índice 0) no entra en la muestra. Nada posterior al 7 nov.
- Semillas: la del estudio 1 para cada ventana (7500 + índice global) en las 16 ventanas; y una segunda semilla
  (la del estudio + 10 000) en las 8 primeras ventanas de la lista, que se calculan al final (bloque de menor
  prioridad). 24 unidades (ventana, semilla).
- Instantes de inserción: t₀ ∈ {720, 1 080, 1 440} s desde el inicio de la ventana (después de los 600 s de
  calentamiento del estudio 1). Duración de la ejecución: t₀ + 320 s en el modo I; t₀ + 600 + 320 s en el modo T;
  control: 1 440 + 920 s.
- Por celda tamaño × lado × modo: 24 × 3 = 72 observaciones (48 con la primera semilla); la unidad estadística
  independiente es la ventana (las dos semillas de una ventana comparten la cinta del perpetuo y forman un mismo
  conglomerado en el bootstrap).
- Orden de cálculo predeclarado: unidad a unidad, en el orden anterior. Si el cálculo tuviera que detenerse por
  falta de tiempo de CPU, se analizan solo las unidades completas (regla fijada aquí, no dependiente de los datos);
  el mínimo para informar es de 10 unidades (30 observaciones por celda). Las 16 unidades de la primera semilla van
  antes que las 8 de la segunda.

### 3.5 Control de ruido
La orden ínfima (0,001 BTC en I; 0,006 BTC en T) mide cuánto divergen dos trayectorias cuya única diferencia es una
perturbación mínima. Su distribución (media, desviación típica, percentiles 5–95) en cada horizonte es el suelo de
ruido. Un impacto se considera distinguible del ruido en un horizonte si su IC 95 % no se solapa con el IC de la
orden ínfima en ese horizonte.

## 4. Medidas (por ejecución tratada; signo: positivo = en contra de quien opera)
- Precio medio m(k) = (mejor compra + mejor venta)/2 en la rejilla de 100 ms (serie L1 grabada por el puente, sin
  órdenes propias; si un lado está vacío, se arrastra el último medio válido y se cuenta la fracción de pasos
  unilaterales).
- Llegada: m_C(k₀) del control (= m_T(k₀)).
- **Déficit de implementación** IS = lado·(PMP − m(k₀))/m(k₀)·10⁴ pb, sin comisiones (la tabla VIP 9 sumaría 2,3 pb).
  Es la definición del estudio 1 y la que se compara con sus cifras publicadas.
- **Coste emparejado** (medida principal de coste): IS_emp = lado·Σ qᵢ·(pᵢ − m_C(kᵢ)) / (Q·m(k₀))·10⁴, donde kᵢ es el
  paso de rejilla de cada ejecución y m_C el medio del CONTROL (en R1/R2, el medio real, que no reacciona). Quita la
  deriva exógena del mercado durante la ejecución, que en el piloto domina el IS del TWAP (σ·√600 s ≈ 7 pb frente a
  costes de décimas de pb). En el modo I, IS e IS_emp prácticamente coinciden.
- **Impacto emparejado** Δ(k) = lado·(m_T(k) − m_C(k))/m(k₀)·10⁴. k_fin = primer paso de rejilla en o tras la última
  ejecución. Se informan: Δ(k_fin) («al terminar»), máximo de Δ en (k₀, k_fin + 1 s] («pico») y Δ a 1, 10, 60 y 300 s
  de k_fin. Persistencia = Δ(300 s)/Δ(k_fin).
- Impacto no emparejado (clásico) U(h) = lado·(m_T(k_fin+h) − m(k₀))/m(k₀)·10⁴, solo para mostrar cuánto ruido
  elimina el emparejamiento.
- Profundidad: profundidad visible del lado contrario (20 niveles) y del mejor nivel en t₀; fracción ejecutada por la
  primera hija; niveles recorridos por ella; número de hijas; duración de la ejecución.
- Normalización por unidad, medida en el control sobre [600 s, fin]: σ = desviación típica de los rendimientos
  logarítmicos de 1 s del medio (pb/√s) y V = volumen negociado del mercado (lotes/s, sin operaciones propias).
  Q/V queda en segundos de volumen, igual que en el modelo de impacto de R2.

## 5. Estadísticos
- Por celda tamaño × lado × modo (y con los lados agrupados): n, media, mediana e IC 95 % de la media por bootstrap de
  conglomerados por ventana (B = 4 000, remuestreo de ventanas completas con todas sus observaciones).
- Ajuste I/σ = Y·(Q/V)^δ por mínimos cuadrados no lineales sobre las observaciones individuales (excluido el tamaño de
  control), para IS_emp (principal), IS, pico, al terminar y a 300 s, en cada modo; IC 95 % de Y y δ por bootstrap de ventanas (B = 1 000).
  Secundario: pendiente log-log de las medias por tamaño. Se informa la fracción de réplicas con δ ≥ 1 y con δ ≤ 0,5.
- Interpretación de δ (fijada antes de ver los datos): si el IC de δ contiene 0,5 y excluye 1, compatible con la raíz
  cuadrada; si contiene 1 y excluye 0,5, lineal; si excluye ambos, se describe tal cual (p. ej. δ < 0,5 = más
  cóncavo que la raíz, típico de un impacto que se satura); si contiene ambos, no concluyente. En el modo I por encima
  de la profundidad visible la orden no es «una orden» sino un barrido repetido, y el ajuste se informa también sin
  esos tamaños.
- Comparaciones (i)–(iii): mismas celdas, tabla lado a lado R1, R2, R3 (IS_emp; también IS) y la referencia Y·σ·√(Q/V) de R2 (con su
  tope Q/V ≤ 60 s) calculada con σ y V del mercado real (estadísticos de R2 en t₀) y con σ, V del simulado. El
  desplazamiento que predice el propagador de R2 (núcleo de dos exponenciales congelado) se compara con el perfil
  temporal medido.

## 6. Reglas de exclusión
- Ejecución tratada cuya serie L1 difiere de la del control en algún paso ≤ k₀: se excluye y se cuenta (indicaría
  que el contrafactual no es válido).
- Ejecución que falla (código de salida ≠ 0): se reintenta una vez; si vuelve a fallar, se excluye y se informa.
- No se excluye nada por su resultado.

## 7. Qué resultado se leería como qué
- Impacto que crece con Q y decae poco: el modelo tiene impacto permanente; si decae casi por completo en 60–300 s,
  el impacto es transitorio, coherente con un precio anclado al perpetuo exógeno.
- δ ≈ 0,5 en el modo T: forma de raíz cuadrada; δ ≈ 1: lineal; δ ≪ 0,5 o meseta: el libro se repone y el tamaño
  apenas cuenta, que es lo que sugiere el dato publicado de 10 vs 50 BTC.
- Si el impacto medido no se distingue del ruido de la orden ínfima, el modelo no tiene impacto medible a ese tamaño.
- Si R3 queda muy por debajo de R2 y de la raíz cuadrada para tamaños grandes, R3 infravalora el coste de las
  órdenes grandes (o R2 lo sobrevalora; con estos datos no se puede decidir cuál, solo cuánto difieren).

## 8. Cálculo
Ejecución mediante `/data/scratch-operator/rustport/marketlab/rust/tools/cpu.sh` (semáforo de la máquina), con como
mucho dos trabajadores; cada trabajador conserva su ranura mientras recorre la cola de trabajos (`scripts/worker.sh`). Coste estimado en el piloto: ver §9. R1/R2 se calculan con el código del estudio 1 (solo
lectura) sobre las cintas reales de las mismas ventanas.

## 9. Piloto (no entra en la muestra)
Ventana 20261016T00Z, semilla 7600 (fuera de la muestra), 3 dic 2026 16:39–16:52 UTC:
- Reproducción de E5 50 BTC del estudio 1 con el controlador de este experimento (2 700 s): `log_hash` 67c46be1…,
  `economic_hash` 4ea73026…, 134 034 010 eventos y las 428 ejecuciones idénticas a `xover/runs/eval/r3/20261016T00Z/E5_50.json`.
  El controlador reproduce exactamente R3 del estudio 1.
- Dos controles idénticos (`log_hash` d8bb6767…). En las 5 ejecuciones tratadas de prueba la serie L1 coincide con la
  del control hasta k₀ incluido y difiere desde k₀+1.
- Tiempo por ejecución: 14–20 s (modo I), 22–29 s (modo T), 57 s (control de 2 700 s): unas 36 min por unidad en una
  ranura; 24 unidades ≈ 14 h·ranura ≈ 7 h con dos ranuras si se consiguen. R1/R2: unos 5 s por (ventana, instante).
- Observaciones que motivaron cambios antes de congelar: (a) el IS del TWAP está dominado por la deriva del mercado
  (−7,2 pb para 1 BTC), de ahí el coste emparejado; (b) la profundidad visible del lado contrario en t₀ es de unos
  5,8 BTC, casi toda en el mejor nivel, con diferencial de 1 tic (0,0012 pb): 1 BTC se ejecuta entero al mejor precio.
  Ningún resultado del piloto entra en el análisis.

## Desviaciones
(Sección añadida después de la congelación; el resto del documento no ha cambiado. El sha256 de `CONGELADO.txt` es el
del texto congelado, con esta sección en «(ninguna todavía)».)

1. **Reinicio de la máquina (3 dic 2026, hacia las 21:30 UTC).** La máquina se reinició (cambio a 10 vCPU) con la
   campaña en curso: 67 trabajos de la cola completos (h0000–h0066: R1/R2 y 9 unidades enteras más 3 de los 7 trabajos de la décima) y dos a medias (h0067, h0068).
   Inventario a las 21:53 UTC: las 810 ejecuciones con salida se comprobaron una a una (JSON legible, `log_hash` y número
   de eventos presentes, `npz` legible, sha256 de la serie L1 igual al registrado, último paso L1 = duración); las 810
   eran válidas y no había salidas truncadas (el controlador escribe el JSON el último). Se borraron solo los dos
   directorios de trabajo a medio escribir de este experimento y se liberaron los dos trabajos a medias; el
   controlador salta las ejecuciones ya completas, así que nada se repite. Antes de reanudar se repitió una ejecución
   ya hecha (20261016T12Z, semilla 7602, compra inmediata de 1 BTC en t₀ = 1 080 s) para comprobar que la huella es la
   misma tras el reinicio. No cambia el diseño.
2. **Ranuras.** Tras el reinicio la máquina tiene 10 vCPU y el coordinador subió `cpu.slots/N` de 3 a 8 y autorizó
   hasta 6 trabajadores. Desde las 21:55 UTC la campaña sigue con 6 trabajadores (todos dentro de `cpu.sh`). Con ello
   se completa el diseño entero congelado (las 24 unidades, incluido el bloque de la segunda semilla, que §3.4
   preveía recortar si faltaba tiempo). El orden de la cola, el diseño y el análisis no cambian. La repetición de
   control tras el reinicio dio `log_hash`, serie L1 y ejecuciones idénticos a los originales.
3. **Ajustes añadidos tras ver los primeros datos.** En `analyze.py` se añadieron el ajuste del modo I solo con
   tamaños ≤ 3 BTC (previsto en §5 y ausente del código) y el de Y con δ fijado en 0,5 y en 1 (descriptivo,
   adicional). No cambian ninguna otra cifra.
4. **«Pico» del modo T.** El máximo en 600 s resultó dominado por el ruido (1,87 pb con la orden de control). Se
   informa, pero no se interpreta.
5. **Cierre.** La cola terminó el 4 dic a las 02:23 UTC: 169 trabajos, 2 016 ejecuciones tratadas y 27 controles, sin
   fallos. No queda ningún proceso de cálculo en marcha.
6. **Corrección de la comparación R1/R2/R3 (4 dic).** La unión de R1/R2 con R3 por ventana duplicaba filas en las
   ventanas con dos semillas (240 por celda en lugar de 144 para R3; R1/R2 contados doble o cuádruple). Se corrigió
   en `analyze.py`: R1 y R2 con una fila por (ventana, instante, lado), 96 por celda, y R3 con una fila por (unidad,
   instante, lado), 144 por celda, resumidos por separado con bootstrap de ventanas. Solo cambian
   `comparacion_r1_r2_r3.csv` y `_obs.csv`; la figura `impacto_curva` dibuja ahora la referencia de raíz cuadrada de R2
   con el tope Q/V ≤ 60 s. Sin simulaciones nuevas.
