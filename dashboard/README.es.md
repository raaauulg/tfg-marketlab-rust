# Terminal de MarketLab

**Un terminal web para el mercado simulado de MarketLab: el modelo de referencia 1.0 (C99H1, 365 agentes, BTCUSDT
al contado) en directo en el navegador, con el libro de órdenes completo, estudios de microestructura, alertas, un
laboratorio para cambiar el modelo e inyectar eventos, la comparación con cintas reales y los resultados publicados
del TFG.**

[Inicio rápido](#inicio-rápido) · [Pantallas](#pantallas-y-paneles) · [Órdenes](#órdenes) ·
[Reproducibilidad](#reproducibilidad) · [Pruebas](#pruebas) · [Extensión](#arquitectura-y-extensión) ·
[English](README.md)

<p align="center">
  <img src="docs/img/market-es.webp" alt="La pantalla Mercado en la disposición Línea de tiempo con una sesión en directo del modelo de referencia en la ventana del 21 de septiembre de 2026 desde las 12:00 UTC: carriles apilados sobre un eje de tiempo común (profundidad en el tiempo como mapa de calor con las operaciones, velas, perp menos spot, spread, flujo agresor por familia y cuatro estudios) con las marcas de las alertas disparadas, el aviso de la última arriba, el libro y la cinta del instante a la derecha y el rebobinador de la sesión debajo; las barras de arriba muestran las pantallas, la sesión, el transporte, el reloj simulado, el hash y la velocidad lograda" width="100%">
</p>

El terminal vive en el directorio `dashboard/` del repositorio del simulador. Añade dos crates (`marketlab-live`,
una API de pasos alrededor del simulador sin cambios, y `marketlab-dash`, el servidor) y un front en `web/`. Nada
fuera de `dashboard/` se modifica: con los parámetros por defecto y sin inyecciones, una sesión del terminal es la
misma corrida que la del binario oficial `marketlab`, bit a bit (ver [Reproducibilidad](#reproducibilidad)).

## Qué es y qué no es

- **Mercado.** Una sesión en directo del modelo de referencia: el libro nivel a nivel, la profundidad en el tiempo,
  la cinta, el precio, el spread, el perpetuo frente al spot, el flujo y el inventario de cada familia de agentes,
  las latencias, nueve estudios (VPIN, desequilibrio del libro, resiliencia, ratio órdenes/operaciones, desequilibrio
  de flujo, OFI, volatilidad, profundidad, |mid − V|) y alertas sobre ellos. Tres disposiciones de los mismos
  paneles. La misma pantalla reproduce grabaciones y cintas reales.
- **Laboratorio.** Cambiar los parámetros del modelo dentro de sus rangos seguros, inyectar una orden propia grande,
  un choque en el perpetuo o una retirada de liquidez, y ver el mundo que recibió el cambio (A) frente a su gemelo sin
  él (B), con el impacto medido. Una mesa propia con boleta opera dentro del mercado simulado.
- **Real frente a simulado.** Una ventana del estudio vista dos veces con un reloj común: la cinta real reproducida
  y el modelo movido por el mismo perpetuo, con doce medidas del tramo lado a lado.
- **Validación, Cruce R1/R2/R3, Filtrado.** Los resultados publicados del TFG (la validación del modelo 1.0, el cruce
  de rankings entre los tres entornos de backtesting y el filtrado de señales con aprendizaje automático); cada cifra
  sale de un documento del repositorio.
- **Sesiones.** La biblioteca de grabaciones (`.mlrec`): guardar, importar, verificar, reproducir y exportar.

Qué no es:

- **No es un simulador de estrés validado.** Los parámetros cambiados, las inyecciones y las retiradas son análisis
  de estrés *dentro* del modelo: el terminal marca toda sesión que sale del dominio validado, y la ficha del modelo
  1.0 cuenta los escenarios de estrés, las órdenes grandes y el impacto permanente entre los usos que descarta.
- **El modelo 1.1 es experimental.** Solo se ofrece detrás de un ajuste (`experimental_models`, más abajo), va
  rotulado como experimental allí donde aparece y nunca se marca «idéntica a la v1.0».
- **No predice el mercado.** Lo que sale es simulado; nada de esto es consejo financiero.

## Inicio rápido

### Requisitos

- **Rust.** El `rust-toolchain.toml` del repositorio elige el canal estable con `rustfmt` y `clippy`; compila con
  cualquier versión desde la 1.88. Los hashes de referencia se obtuvieron con **rustc 1.99.1**: para reproducirlos
  con exactamente el mismo compilador, instálalo (`rustup toolchain install 1.99.1`) y compila con `cargo +1.99.1`.
- **Node 26 LTS y npm** (la versión usada es la 26.13.1; `package.json` pide la 26.13.1 o posterior). Las versiones
  exactas de cada paquete están en `web/package-lock.json`.
- Cerca de 1 GB de disco para `dashboard/target` (3,2 GB con las pruebas compiladas) y 0,2 GB para
  `web/node_modules` (0,4 GB cuando las pruebas de extremo a extremo han desempaquetado su navegador).

Nada más: ni paquetes del sistema, ni base de datos, ni servicios externos. El navegador sin interfaz de las pruebas
de extremo a extremo también sale de npm ([Pruebas](#pruebas)).

### Compilar y arrancar

Desde la raíz de un clon del repositorio, en la rama que lleva `dashboard/`:

```sh
cd dashboard/web
npm ci                      # las versiones exactas de package-lock.json
npm run build               # comprobación de tipos y build del front, en dashboard/web/dist
cd ..
cargo build --release -p marketlab-dash
./target/release/marketlab-dash serve
```

`serve` lista los preajustes que ha encontrado, con el motivo de los que no están disponibles, y la dirección en la
que escucha:

```text
preset sintetico                available
preset referencia-26sep         unavailable: cannot read …/cfg_20260926T00Z.yaml: No such file or directory (os error 2)
…
listening on http://127.0.0.1:8501
```

Abre <http://127.0.0.1:8501/> en un navegador. La interfaz arranca en español; el selector `ES · EN` de la derecha
de la barra superior cambia el idioma (o abre <http://127.0.0.1:8501/?lang=en>). La primera vez se abre un
recorrido guiado por la pantalla Mercado; «Ayuda» → «Recorrido guiado de Mercado» lo vuelve a abrir.

La página se abre con el mercado sintético del navegador. Para usar el simulador, arranca una sesión en directo: en
«Sesión» (a la izquierda de la segunda barra), bajo «Nueva sesión en el servidor», elige un preajuste y pulsa «Nueva
sesión»; o usa el formulario del pie de Sesiones, o «Nueva sesión en directo» en el Laboratorio. Una sesión nueva
corre primero su calentamiento (los primeros 600 segundos simulados a velocidad máxima, con su progreso en pantalla;
de medio minuto a unos minutos, según la máquina y su carga) y después avanza a 1×. El servidor mantiene una sola
sesión en directo a la vez salvo que `--max-live` diga otra cosa; las pantallas ofrecen cerrar la que esté abierta.

El servidor solo escucha en una dirección de bucle local (`--addr` rechaza cualquier otra). Desde otro ordenador,
abre un túnel SSH a la máquina que lo ejecuta y usa la misma dirección en local:

```sh
ssh -N -L 8501:127.0.0.1:8501 <usuario>@<máquina>
```

`Ctrl+C` para el servidor. Las sesiones en directo que estaba grabando se borran al pararlo o al arrancarlo de
nuevo; la biblioteca se conserva.

### Qué funciona solo con el repositorio

Sin nada más que este repositorio, el terminal ofrece:

- el **preajuste sintético** (`sintetico`): el modelo de referencia sobre el perpetuo sintético de
  `data/synthetic-perp/`, en directo en Mercado, el Laboratorio y Sesiones (horizonte de hasta una hora);
- el **mercado sintético del navegador** de la pantalla Mercado (la fuente «Sintética», sin servidor), que es lo que
  la página enseña antes de elegir una sesión;
- las pantallas de **resultados** (Validación, Cruce R1/R2/R3, Filtrado), que van dentro del front;
- las **grabaciones** de `dashboard/protocol/fixtures/` (`synthetic-2s-seed1.mlrec`, `real/real-600s-3s.mlrec` y
  otras), que Sesiones puede importar y Mercado reproducir;
- `verify` con sus dos corridas del repositorio ([Reproducibilidad](#reproducibilidad)).

Lo que necesita **insumos de investigación** que no forman parte del repositorio:

| Preajuste o pantalla | Insumos |
|---|---|
| `referencia-26sep` (la ventana de referencia de 600 s del 26 de septiembre, semilla 101) | configuración y sidecar de la ventana, el directorio base de investigación al que apuntan sus rutas relativas, el perpetuo reproducido |
| `ventana-<ventana>` (siete ventanas de muestra de seis horas: cuatro oficiales del 21 al 28 de septiembre y tres fuera de muestra del 16 de octubre al 2 de noviembre) | lo mismo por ventana; las de fuera de muestra leen además su perfil de intensidad y el archivo diario del perpetuo |
| Real frente a simulado, `convert-real` | la cinta real del spot de la ventana (`<ventana>.npz`), además de los insumos de su lado simulado |

Un preajuste al que le faltan insumos sigue en la lista, marcado como no disponible y con el motivo (en el formulario
de nueva sesión y en `GET /api/meta`); todo lo demás sigue funcionando.

### Ajustes: `dashboard.toml`

Las ubicaciones de los insumos y de las sesiones son ajustes. Copia el ejemplo y edítalo:

```sh
cp dashboard.example.toml dashboard.toml
./target/release/marketlab-dash serve --data dashboard.toml
```

Todas las claves son opcionales y una clave desconocida es un error. El ejemplo documenta cada una; las principales:

| Clave | Qué |
|---|---|
| `research_base_dir`, `reference_configs_dir`, `reference_replay_dir` | la ventana de referencia y las ventanas oficiales |
| `window_configs_dir`, `window_replay_dir`, `window_intensity_dir`, `perp_archive_dir` | las ventanas fuera de muestra |
| `real_tapes_dir` | las cintas reales (Real frente a simulado) |
| `extra_roots` | más directorios de los que puede leer una sesión |
| `state_dir`, `library_dir`, `cache_dir` | grabaciones en directo, biblioteca y caché de pistas de las comparaciones; por defecto `sessions/live`, `sessions/library` y `sessions/cache` en el directorio **que contiene** el repositorio |
| `max_session_mib`, `max_import_mib`, `cache_max_mib` | límites de tamaño |
| `experimental_models` | `["v11"]` ofrece además el modelo 1.1 (experimental, no validado), como el preajuste `v11-sintetico` |

Sin `--data` el servidor usa sus valores por defecto, que son las ubicaciones de datos de la máquina en la que se
desarrolló el terminal: en otra no existen, y los preajustes que las necesitan salen como no disponibles.

Al arrancar, un servidor borra las grabaciones en directo sin guardar que encuentra en `state_dir`: dos servidores a
la vez (uno de ellos `--offline`, por ejemplo) necesitan `state_dir` distintos.

### La guarda de sellado

Parte de los datos de mercado están sellados: se reservan para una única prueba prerregistrada de los modelos y no
deben leerse antes. Todo insumo de una sesión (configuración, sidecar, directorio del perpetuo, cada fichero que
nombra una configuración, cada cinta real) pasa por una única guarda antes de abrirse, y la guarda rechaza:

- cualquier símbolo que no sea `BTCUSDT`, y cualquier nombre que aluda a un mercado de `ETH`;
- cualquier ventana que termine después del 2026-11-08T00:00Z, y cualquier fichero diario fechado después del
  2026-11-07;
- cualquier ruta fuera de las raíces de datos de los ajustes (los directorios de la tabla de arriba, `extra_roots`
  y el repositorio), una vez resueltos todos los `..` y enlaces simbólicos;
- cualquier ruta dentro de los directorios que la compilación declara prohibidos, sin llegar a resolver un enlace
  hacia ellos.

Una ventana rechazada responde con el código `sealed` (o `unknown_window` si no es una de las 180 del estudio), y la
interfaz lo dice con palabras. La guarda está en `crates/marketlab-dash/src/guard.rs` y sus pruebas en
`crates/marketlab-dash/tests/guard_real.rs`.

## Pantallas y paneles

Cada panel tiene un «?» que explica qué muestra, cómo se lee y en qué unidades, con enlaces al glosario. Los
paneles se pueden mover, agrupar en pestañas, dejar flotando o sacar a otra ventana. Los resúmenes de abajo salen de
esas ayudas (`web/src/content/panel-help.{es,en}.json`). Precios en USDT (tick de 0,01), cantidades en BTC (lote de
0,00001), tiempo de sesión desde el inicio de la ventana; 1 pb = 0,01 %.

### Barra común

| Elemento | Qué hace |
|---|---|
| Pantallas | Mercado, Laboratorio, Real frente a simulado, Validación, Cruce R1/R2/R3, Filtrado y Sesiones (cada una con su dirección: `#laboratorio`, `#real-simulado`, `#validacion`, `#cruce`, `#filtrado`, `#sesiones`) |
| Sesión | la fuente: el mercado sintético del navegador, una grabación (dirección o fichero) o una sesión en directo del servidor, y una sesión nueva desde un preajuste |
| Transporte | pausa y reproducción, paso de un cuanto (100 ms) en pausa, velocidad (hasta 20× y «máx.») |
| Reloj | tiempo simulado de la sesión |
| Hash | `log_hash` en curso de la sesión y su número de eventos; un clic copia el hash entero |
| Estado de la fuente | velocidad lograda y retraso frente al ritmo pedido |
| Pintado | tiempo de JavaScript del último fotograma y tramas recibidas por segundo |
| Grabar | graba lo que recibe la página y lo descarga como `.mlrec` al parar (no para una grabación) |
| Disposición | la disposición de Mercado (abajo) |
| Alertas | la campana: disparos aún no vistos; abre el panel de alertas |
| Ayuda | la ayuda del panel activo y el recorrido guiado |
| Glosario | unos cien términos del modelo, de los estudios y del TFG, con búsqueda |
| ES · EN | el idioma de toda la interfaz, números y fechas incluidos |
| Fase | una insignia con la fase del mercado (subasta, cerrado, suspendido) cuando no es negociación continua |

**Teclado** (`web/src/app/shortcuts.ts`): `Espacio` pausa y reproduce · `.` paso · `+` / `-` más y menos velocidad ·
`?` ayuda del panel activo · `g` glosario · `Alt+1`, `Alt+2`, `Alt+3` las tres disposiciones de Mercado · `←` / `→`
mueven el instante fijado 100 ms (con `Mayús`, 1 s; sin instante, `←` fija uno) · `Esc` lo suelta. Los atajos callan
mientras se escribe en un campo, las flechas se quedan en los controles que las usan (deslizadores, menús, pestañas) y
`Tab` conserva su papel de siempre.

**Parámetros de la dirección:** `lang=es|en`, `layout=terminal-denso|libro-protagonista|linea-de-tiempo`,
`tour=0|1`, y la fuente: `source=synthetic&seed=N`, `rec=<URL de un .mlrec>&t=<s>`, `session=<id>`.

### Mercado

El selector de disposición de la barra superior tiene tres composiciones de los mismos paneles y datos; el navegador
recuerda la elegida, y cambiarla no reinicia la sesión ni pierde los paneles flotantes:

- **Línea de tiempo** (`linea-de-tiempo`, la de por defecto): carriles apilados sobre un eje de tiempo común con un
  cursor compartido, el libro y la cinta del instante a la derecha y el rebobinador de la sesión debajo. Para seguir
  un episodio.
- **Terminal denso** (`terminal-denso`): todos los paneles a la vista en una rejilla fija. Para mirarlo todo a la vez
  en una pantalla grande.
- **Libro protagonista** (`libro-protagonista`): el libro en el centro en tres zonas (antes, ahora y acumulado),
  estudios y precio a la derecha, los agentes en pestañas debajo. Para estudiar la cola y la profundidad.

| Panel | Muestra | Unidades |
|---|---|---|
| Libro (escalera) | el libro completo nivel a nivel, con acumulados desde el toque; agrupación por escalón de precio; color por familia de agentes dueña (fuentes simuladas) | USDT, BTC |
| Curva de profundidad | cantidad acumulada a cada lado del mid, a ±1, ±5, ±10, ±50 pb o el libro entero | USDT y pb; BTC |
| Profundidad en el tiempo | mapa de calor de la cantidad en reposo por precio y tiempo, con las operaciones, el mejor bid y ask, el mid y el perpetuo encima | tiempo de sesión; USDT; BTC por celda (escala logarítmica) |
| Cinta | las operaciones según ocurren, la más reciente arriba, con el lado agresor; filtro por tamaño | USDT, BTC |
| Precio | velas de 1 s, 5 s o 1 min con el mid y el precio de referencia del perpetuo | USDT |
| Spread | mejor ask − mejor bid en el tiempo, con su media reciente | ticks |
| Perp frente a spot | el perpetuo al nivel del spot (V) frente al mid, como V − mid o los dos precios | pb; USDT; base en ticks |
| Flujo por tipo de agente | volumen agresor, mensajes de orden por segundo y una matriz tomador × creador por familia (fondo, creadores, ruido, perpetuo, mesa propia) | BTC; mensajes/s |
| Inventario y PnL | posición neta y PnL por grupo y por agente, con las comisiones del modelo o una tabla contable (retail, VIP9, lp_rebate, cero) | BTC; USDT; pb por lado |
| Latencias | distribución de las latencias de entrada y de salida por grupo | µs y ms, escala logarítmica |
| Franja de estudios | una ficha por estudio: último valor, cambio, minigráfico y estado de su alerta; «+» abre más | las de cada estudio |
| VPIN · Desequilibrio del libro · Resiliencia · Ratio órdenes/operaciones · Desequilibrio de flujo (TI) · OFI · Volatilidad a 60 s · Profundidad a 1/5/10 pb · \|mid − V\| | un gráfico por estudio, con sus preajustes; las definiciones están en su ayuda | adimensionales (VPIN de 0 a 1, desequilibrios de −1 a +1, resiliencia de 0 a 1, OFI como z), pb, pb/√s, USDT de nocional, mensajes por operación |
| Alertas | reglas activas e historial de disparos; una regla es una condición sobre un estudio (operador, umbral, cuánto se sostiene) más notificar, marcar y pausar | las del estudio; s |
| Mesa propia | tu asiento en el mercado simulado: posición, PnL, órdenes vivas y la boleta | BTC; USDT; ms |
| Libro de órdenes (Libro protagonista) | antes (mapa de calor), ahora (cantidad por nivel) y acumulado, sobre un mismo eje de precio | USDT; BTC |
| Spread y perp (Libro protagonista) | el spread y perp − spot lado a lado sobre un mismo eje de tiempo | ticks; pb |
| Línea de tiempo (Línea de tiempo) | la sesión como carriles: libro, velas, perp − spot, spread, flujo por familia, cuatro estudios, eventos | tiempo de sesión; el de cada carril |
| Rebobinador (Línea de tiempo) | toda la sesión en memoria: calentamiento sombreado, mid, inyecciones, alertas y la ventana visible | tiempo de sesión |
| Cajón de paneles (Línea de tiempo) | los paneles que no caben en los carriles (agentes, latencias, alertas, mesa), cada uno con su resumen | las de cada panel |

**Instante fijado.** Un clic en un carril de la Línea de tiempo, en el mapa de calor, en el precio o en el spread (y
`Mayús`+clic en el rebobinador, o «Ir a» con una hora `hh:mm:ss` o `hh:mm:ss,d`) fija un instante común a todos los
paneles de Mercado, en las tres disposiciones: una línea discontinua lo marca en cada eje de tiempo, la barra de sesión
lo nombra en una ficha («Instante 00:14:27,3 · ✕») y el libro, la curva de profundidad, la cinta, el libro
protagonista y la franja de estudios enseñan el estado exacto en él, con «en 00:14:27,3» en su cabecera; la cinta acaba
en la última operación anterior. El libro se reconstruye desde una copia periódica más los cambios de nivel que la
siguen (`web/src/core/store/bookJournal.ts`), con un límite de memoria explícito (unos 26 MiB de cambios y 24 MiB de
copias como mucho, unos 10 minutos de un libro con mucho movimiento); un panel que ya no puede enseñar el instante lo
dice en vez de enseñar el presente. El instante no se mueve aunque la sesión siga en directo; en una grabación, la
barra de búsqueda lo marca y un salto lo suelta. `←` / `→`, `Mayús` y `Esc` lo mueven y lo sueltan (véase **Teclado**).

### Laboratorio

<p align="center">
  <img src="docs/img/lab-es.webp" alt="La pantalla Laboratorio tras una retirada del 50 % de los creadores de mercado durante 10 s: a la izquierda los parámetros del modelo por grupos con sus rangos; en el centro el mercado A, que recibió la retirada, frente a su gemelo B sin ella (mid, spread y profundidad de cada uno, dos mapas de calor con las marcas de las retiradas), la línea de tiempo de la sesión con sus dos inyecciones y el impacto A − B; a la derecha el panel para inyectar una orden, un choque del perpetuo o una retirada de liquidez, y la mesa propia" width="100%">
</p>

El Laboratorio actúa sobre la sesión en directo del servidor (`?session=<id>#laboratorio`); con cualquier otra
fuente queda en solo lectura y ofrece «Nueva sesión en directo». «Activar el gemelo B» bifurca el gemelo
contrafactual; después las inyecciones se aplican ahora o se programan, y el impacto se mide frente a B.

| Panel | Muestra | Unidades |
|---|---|---|
| Parámetros | los parámetros que se pueden cambiar, por grupos (población, intensidades, latencias, creadores de mercado, comisiones, semilla, ventana y mesa), con el valor de la v1.0 y el rango permitido; «Aplicar y reiniciar» reconstruye la sesión y los valores fuera del dominio validado quedan marcados | agentes, eventos/s, µs y ms, ticks, USDT, pb, × |
| Inyectar evento | una orden propia grande (0,01–50 BTC, a mercado o límite pasiva), un choque en el perpetuo (±1–200 pb, escalón o rampa, temporal o permanente) o una retirada de liquidez (10–100 % de los creadores durante 1–300 s), ahora o programada | BTC; pb; s; % |
| Comparación A/B | A, con el cambio o la inyección, frente a B, la base o el gemelo contrafactual: mid, spread, profundidad a 1 y 5 pb y un mapa de calor cada uno | USDT; ticks; BTC |
| Línea de tiempo del Laboratorio | toda la sesión: calentamiento, el tramo comparado, el presente y las inyecciones aplicadas y programadas | tiempo de sesión |
| Impacto (A − B) | desplazamiento del mid, coste de la orden, cambio de spread y profundidad, tiempo de recuperación | pb; ticks; BTC; s |
| Estudios A · B | VPIN, desequilibrio del libro y resiliencia en A y en B a la vez | adimensionales |
| Mesa propia | como en Mercado | BTC; USDT; ms |

Una sesión con inyecciones queda determinada por su especificación y su registro de acciones: reejecutada desde
ellos, da los mismos hashes (`verify --recording`, más abajo).

### Real frente a simulado

<p align="center">
  <img src="docs/img/compare-es.webp" alt="La pantalla Real frente a simulado: la ventana del 21 de septiembre de 2026 desde las 12:00 UTC con su tramo y su semilla; a la izquierda la cinta real reproducida (mapa de calor del libro con las operaciones, escalera, precio y cinta), a la derecha el modelo 1.0 movido por el mismo perpetuo con los mismos paneles, con un solo reloj; debajo, la comparativa del tramo con el cociente simulado entre real de doce medidas" width="100%">
</p>

Elige una ventana (una de las siete de muestra), un tramo dentro de ella (10:00–25:00 por defecto) y una semilla, y
pulsa «Abrir la comparación». La primera vez, el servidor simula la ventana desde su inicio hasta el tramo a
velocidad máxima, con su progreso (menos de un minuto con el tramo por defecto en la máquina de desarrollo; un tramo
más tardío tarda más); las pistas simulada y convertida se guardan en caché (`cache_dir`) para la vez siguiente. Una
ventana a la que le faltan los insumos lo dice en lugar de abrirse.

| Panel | Muestra | Unidades |
|---|---|---|
| Columna real | la cinta reproducida paso a paso: el libro reconstruido cada 100 ms dentro de la banda que envía el servidor (unos 19–31 pb desde el mejor precio; más allá, el mapa de calor sale sombreado), las operaciones y el perpetuo | USDT; BTC |
| Columna simulada | el modelo 1.0 en la misma ventana y semilla, movido por el perpetuo real; el perpetuo se dibuja restándole la base de la ventana | USDT; BTC |
| Comparativa del tramo | doce medidas para las dos columnas con el cociente simulado / real en escala logarítmica de ÷16 a ×16; «Ver tabla» da los valores y el número de muestras | %, BTC, pb; adimensionales |

Los tramos en que la cinta real no tiene libro válido salen sombreados y quedan fuera de las medidas de las dos
columnas.

### Validación, Cruce R1/R2/R3 y Filtrado

<p align="center">
  <img src="docs/img/validation-es.webp" alt="La pantalla Validación: el estado del modelo (válido en la evaluación de diseño, no confirmado fuera de muestra, holdout pendiente), los 18 de 21 criterios de hechos estilizados con las fichas de los que fallan, la transmisión del perpetuo al spot a 1, 10 y 60 segundos para el modelo y para el mercado real, y la comparación real frente a modelo" width="100%">
</p>

Las tres pantallas de resultados enseñan lo que publica el repositorio, bloque a bloque; cada bloque tiene su ayuda
y los documentos de los que sale. Sus datos se generan a partir de los documentos con
`node web/scripts/results/extract.mjs`, que se detiene si un documento fuente cambia hasta que se revise su huella.

| Pantalla | Bloques | Unidades |
|---|---|---|
| Validación | criterios (18 de 21 hechos estilizados y las fichas de los que fallan); transmisión del perpetuo a 1, 10 y 60 s; real frente a modelo; afirmaciones fuera de muestra A1–A8 (criterios v1 y la lectura post hoc v2); error estandarizado de los 17 momentos (C99H1 y θ̂); horizonte de ejecuciones largas (24, 96, 336 h); segmentos (x_dev, transmisión, profundidad, \|mid − V\|); para qué sirve el modelo y para qué no | beta adimensional, ms, pb, z, recuentos |
| Cruce R1/R2/R3 | rankings R1 → R2 → R3sh2 → R3; las cuatro hipótesis con IC y p de Holm; concordancia (ρ de Spearman, τ_b de Kendall); PnL por estrategia y entorno; descomposición R3 − R1 en costes, fidelidad y respuesta; rotación frente a PnL; ejecución E1–E5; anexo de latencia; conclusiones. Un selector de comisión (retail, VIP9, LP con rebate, sin comisión) y el conjunto de estrategias (17 titulares o 22) | pb del nocional del clip por ventana de 6 h; pb sobre el precio de llegada |
| Filtrado | ventaja bruta frente al coste de ida y vuelta; bruto por cuantil predicho; PnL neta por entrada y entorno; mejora frente a no filtrar; llenado pasivo y selección adversa; el caso de la dislocación; resumen por pista | pb por operación; pb por ventana de 6 h; % |

### Sesiones

<p align="center">
  <img src="docs/img/sessions-es.webp" alt="La pantalla Sesiones: la sesión actual en directo arriba y después la biblioteca de grabaciones con fuente, ventana, semilla, duración, inyecciones, hash y estado de verificación, con búsqueda y filtros; a la derecha el detalle de la grabación elegida con su especificación, sus hashes y sus exportaciones, y debajo el formulario de nueva sesión" width="100%">
</p>

| Panel | Muestra | Unidades |
|---|---|---|
| Sesiones grabadas | la biblioteca: sesiones simuladas, cintas reales y comparaciones, con ventana, semilla, duración, inyecciones, `log_hash` y estado de verificación; la sesión en directo arriba; búsqueda y filtros | tiempo simulado; ventana como día y hora UTC; tamaño del fichero |
| Detalle de una grabación | fuente y modelo, ventana, semilla, horizonte, mesa y latencia, calentamiento, parámetros cambiados, inyecciones, los dos hashes; acciones (reproducir en Mercado, abrir en el Laboratorio, duplicar, verificar, renombrar, describir, borrar) y exportaciones (la grabación, su especificación, cinta y libro en CSV, los estudios) | tiempo simulado; ms; kB o MB |
| Nueva sesión | modelo, ventana, semilla, horizonte, mesa propia y calentamiento rápido (los primeros 600 s a velocidad máxima) | tiempo simulado |

«Verificar» reejecuta una grabación en el servidor desde su especificación y su registro de acciones y compara los
hashes; los estados se explican en [Reproducibilidad](#reproducibilidad).

## Órdenes

`marketlab-dash --help` y `marketlab-dash <orden> --help` listan todas las opciones (en inglés). `--repo-root`
(todas las órdenes) apunta a otra copia del simulador; por defecto, la copia con la que se compiló el binario.

| Orden | Qué hace |
|---|---|
| `serve` | sirve el terminal (front, API HTTP, WebSocket) en `127.0.0.1:8501` (`--addr`, solo bucle local). `--data <dashboard.toml>` los ajustes; `--offline` sirve solo las grabaciones y los resultados, sin simular; `--max-live <n>` máximo de sesiones en directo a la vez (1 por defecto); `--web <dir>` otro build del front; `--allow-origin <origen>` otro origen al que se permite llamarlo (el servidor de desarrollo del front, `http://127.0.0.1:8502`) |
| `record` | corre una sesión hasta su horizonte a velocidad máxima y escribe su grabación: `--preset`, `--seed`, `--duration` (`120s`, `10m`, `1h`), `--seats`, `--actions <registro.json>`, `--data`, `--out <fichero.mlrec>`. Los mismos argumentos dan el mismo fichero, byte a byte |
| `convert-real` | convierte un tramo de una cinta real en una grabación, pasando por la guarda de sellado: `--window 20260921T12Z`, `--from 600s --to 1500s`, `--depth full` o `band:<pb>` (`band:25` por defecto), `--data`, `--out` (sin él, solo convierte y mide) |
| `verify` | ejecuta las corridas de referencia y compara `log_hash`, `economic_hash` y número de eventos con los valores fijados; termina con estado distinto de cero ante cualquier diferencia. `--model v11` la corrida del modelo 1.1; `--recording <fichero.mlrec>` en su lugar reconstruye esa grabación desde su cabecera y compara sus hashes; `--skip-real`, `--no-probes`, `--data <dashboard.toml>` (las raíces de la guarda y los preajustes de `--recording`) |
| `export-static` | escribe un sitio estático (abajo): `--out <directorio nuevo o vacío>`, `--recordings a.mlrec,b.mlrec` o `--all` (de la biblioteca), `--web`, `--data` |
| `measure`, `pace`, `check-real` | las mediciones con las que se decidió el diseño, el ritmo de una sesión en directo y una comprobación de las cintas reales |

### Servidor sin conexión y sitio estático

`serve --offline` no arranca ningún simulador: Sesiones lista, reproduce, importa, renombra, describe, descarga y
borra grabaciones, Mercado las reproduce y las pantallas de resultados funcionan. Todo lo que simula o convierte
(sesiones nuevas, verificar, guardar, el Laboratorio y Real frente a simulado) queda desactivado con el motivo; esas
dos pantallas explican cómo arrancar el servidor.

`export-static` escribe un sitio que no necesita ningún servidor:

```sh
./target/release/marketlab-dash export-static --out site --all
python3 -m http.server --bind 127.0.0.1 --directory site 8080     # o cualquier otro servidor de ficheros
```

`export-static` escribe un resumen (ficheros, grabaciones, bytes) en JSON. El sitio es el front compilado con las
grabaciones en `recordings/`, sus filas en `recordings/index.json` y `static.json`, que le dice a la página que es
estática. En él funcionan Mercado (reproduciendo las grabaciones o el mercado sintético del navegador), Validación,
Cruce R1/R2/R3, Filtrado y Sesiones (solo lectura: lista, reproducción y exportación en el navegador); el
Laboratorio y Real frente a simulado explican por qué necesitan el servidor. El sitio se puede abrir en cualquier
sitio, también en otra máquina; el servidor de ficheros no necesita atender rangos.

### Grabaciones (`.mlrec`)

Una grabación guarda los mismos mensajes que el WebSocket en directo: una cabecera (la descripción de la sesión con
su especificación y su registro de acciones, y un índice de trozos) y después trozos gzip de unos diez segundos
simulados, cada uno abierto por una trama clave para que la reproducción pueda empezar en cualquiera. Las sesiones en
directo graban desde el principio; «Guardar» en Sesiones deja una en la biblioteca; `record` y `convert-real` las
escriben desde la línea de órdenes. El formato está en [`protocol/mlf1.md`](protocol/mlf1.md) §4; las grabaciones
escritas hasta ahora se siguen leyendo.

## Reproducibilidad

`verify` ejecuta las corridas de referencia del modelo como las ejecuta una sesión en directo (por cuantos de 100 ms,
con cada agente envuelto en una sonda) y compara los tres valores que fija la versión 1.0:

| Corrida | Insumos | log_hash / economic_hash | Eventos |
|---|---|---|---:|
| C99H1, perpetuo sintético, 2 s, semilla 1 | el repositorio | `89128788…` / `31ca2f2a…` | 127 754 |
| `configs/sim/default.yaml`, 5 s, semilla 1 | el repositorio | `8ad92ae9…` / `f52b3451…` | 25 121 |
| C99H1, ventana del 26 de septiembre 00Z, 600 s, semilla 101 | insumos de investigación | `083b9541…` / `d3204e8b…` | 26 289 402 |

Las dos primeras corren siempre. La tercera necesita los insumos de la ventana, que se nombran con tres variables de
entorno:

```sh
export MARKETLAB_LIVE_REF_CONFIG=<configuraciones>/cfg_20260926T00Z.yaml   # con su sidecar .ext.yaml al lado
export MARKETLAB_LIVE_REF_BASE_DIR=<directorio base de investigación>
export MARKETLAB_LIVE_REF_REPLAY_DIR=<perpetuo reproducido de la ventana>
./target/release/marketlab-dash verify
```

```text
c99h1-20260926T00Z-600s-seed101  (600 s simulated, seed 101, probes on, 20.5 s of wall time)
  log_hash       obtained 083b9541d0be8007f24f7f70bca745b876ce1699e7c9dca8553dd8f5cc4ac3ae
                 expected 083b9541d0be8007f24f7f70bca745b876ce1699e7c9dca8553dd8f5cc4ac3ae  OK
  economic_hash  obtained d3204e8b6f2f6dbbae6fe4aec024ef22d1184698021439b22db4d891136bc736
                 expected d3204e8b6f2f6dbbae6fe4aec024ef22d1184698021439b22db4d891136bc736  OK
  event_count    obtained 26289402
                 expected 26289402  OK
  => OK
3 of 3 reference runs match
```

Sin ellas, la tercera sale como `SKIPPED (the location of the real window is not configured …)` y el resumen dice
`2 of 2 reference runs match`. Estas rutas pasan por la guarda de sellado con las raíces de datos de los ajustes:
las de `--data <dashboard.toml>` si se pasa, y si no las incorporadas (el repositorio y las ubicaciones por
defecto). La comprobación entera tarda cerca de medio minuto. `verify --model v11`
comprueba la única corrida, de 90 s, del modelo 1.1.

**«Idéntica a la v1.0» y «reproducible».** Son los dos resultados buenos de verificar una grabación (en Sesiones o
con `verify --recording`):

- **reproducible**: reejecutada desde su especificación y su registro de acciones, la grabación da los mismos hashes
  que lleva. Toda sesión simulada debería serlo: los parámetros, las inyecciones y la mesa propia están en el
  registro.
- **idéntica a la v1.0**: además, la sesión *es* una de las corridas de referencia fijadas (el modelo de referencia,
  la misma ventana, semilla y horizonte, sin parámetros cambiados, sin inyecciones y sin mesa), así que sus hashes son
  los de la versión 1.0. Una sesión que difiera en cualquiera de estas cosas puede ser reproducible, pero nunca
  idéntica; tampoco lo es una sesión de un modelo experimental.

El `log_hash` depende del horizonte (cada print del perpetuo agenda el siguiente), así que los hashes solo se comparan
al final de una sesión y con el mismo horizonte. Las cintas reales y las comparaciones no llevan especificación que
reejecutar: su verificación «no aplica».

## Pruebas

Desde `dashboard/`:

```sh
cargo test --release --workspace                # servidor, API de pasos, guarda, muestras del protocolo
(cd web && npm test)                            # front: descodificador, almacenes, estudios, alertas, i18n
node --test web/scripts/results/                # extracción de los resultados publicados, con centinelas
```

Con las tres variables `MARKETLAB_LIVE_REF_*` definidas corren también las pruebas de la ventana real; las más largas
llevan `#[ignore]` y se ejecutan con `cargo test --release --workspace -- --ignored`. Algunas pruebas de integración
del servidor (preajustes, guarda, comparación, costuras) leen los insumos de investigación en las ubicaciones por
defecto y comprueban que están: en una máquina sin esos insumos fallan, y dicen qué insumo falta.

**De extremo a extremo** (`web/e2e/`): guiones que arrancan el servidor, abren las páginas en un navegador sin
interfaz, las manejan y toman capturas, cada una con la comprobación de textos que no caben. El navegador es el
Chromium sin interfaz del paquete de npm `@sparticuz/chromium` (con sus propias bibliotecas, WebGL por software y una
fuente de reserva), así que no hay que instalar nada con el gestor de paquetes del sistema: `npm ci` lo descarga y la
primera ejecución lo desempaqueta, unos 210 MB, en `web/node_modules/.cache/chromium-headless`
(`MARKETLAB_BROWSER_DIR` lo cambia de sitio). Compila antes el front y el servidor.

| Guion | Qué comprueba |
|---|---|
| `live/run.mjs` | una sesión en directo: 1× y 10×, pausa, paso, reconexión, la escalera pintada frente al libro del núcleo (`--skip-reference` sin los insumos de la ventana del 26 de septiembre) |
| `lab/real.mjs` | el Laboratorio contra el servidor: parámetros, inyecciones, gemelo, impacto, `verify --recording` |
| `compare/real.mjs` | Real frente a simulado (necesita las cintas reales) |
| `sessions/server.mjs`, `offline.mjs`, `static.mjs`, `tour.mjs` | Sesiones contra el servidor, `serve --offline`, un sitio de `export-static` y el recorrido guiado |
| `results/results.mjs` | las pantallas de resultados y sus centinelas (servidas con `npx vite preview`) |
| `visual-matrix.mjs`, `visual-states.mjs` | las tres disposiciones × dos idiomas × 1440×900 y 1920×1080 × estados, con la comprobación de desbordes |
| `shot.mjs` | una captura de cualquier dirección, con la comprobación de desbordes |

Los guiones toman sus opciones en la línea de órdenes (la cabecera de cada uno las lista) y leen estas variables:

| Variable | Por defecto | Qué |
|---|---|---|
| `CARGO_TARGET_DIR` | `dashboard/target` | dónde está el binario del servidor (`release/marketlab-dash`) |
| `DASH_E2E_DIST` | `web/dist` | el build del front |
| `DASH_E2E_SHOTS` | `web/shots` | dónde van las capturas |
| `DASH_E2E_TMP` | el directorio temporal del sistema | directorios de trabajo de los servidores que arrancan (se borran al terminar) |

Por ejemplo:

```sh
cd web
node e2e/live/run.mjs --skip-reference
node e2e/shot.mjs --url "http://127.0.0.1:8501/#validacion" --out /tmp/validacion.png --width 1440 --height 900 --lang es
```

## Arquitectura y extensión

```text
 marketlab-live (crate)              marketlab-dash (crate, binario)                web/ (TypeScript, React)
 World: el simulador sin cambios   → sesiones, grabador, guarda, biblioteca ⇄ WebSocket ⇄ almacenes → paneles,
 por cuantos de 100 ms, sondas,      API HTTP, WebSocket (MessagePack)        mlf/1      estudios, alertas;
 mesa, inyecciones, gemelo                                                               resultados publicados
```

- **`crates/marketlab-live`**: el mundo por pasos. Construye un `Kernel` a partir de una configuración exactamente
  como lo hace el runner oficial, lo avanza cuanto a cuanto, lee el libro y las cuentas, aloja la mesa propia, aplica
  las inyecciones y bifurca el gemelo contrafactual. El registro de modelos (`model.rs`) declara cada modelo con sus
  parámetros, preajustes y corridas de referencia.
- **`crates/marketlab-dash`**: el servidor (axum y tokio). Un hilo de simulación por sesión en directo, un grabador,
  la biblioteca, el conversor de cintas reales y la guarda de sellado.
- **Protocolo `mlf/1`** ([`protocol/mlf1.md`](protocol/mlf1.md)): mensajes binarios por WebSocket en MessagePack,
  con tramas de un cuanto de 100 ms (deltas del libro, operaciones, referencias, agentes), una trama clave cada 5 s,
  eventos de sesión y la API HTTP. Los mismos mensajes son los que guarda una grabación. Muestras en
  `protocol/fixtures/`.
- **`web/`**: React, dockview para el espacio de trabajo, renderizadores propios en WebGL2 y Canvas2D para el libro,
  el mapa de calor y la cinta, uPlot para las series temporales y SVG con d3 para los resultados. Toda cadena visible
  sale de los diccionarios de `web/src/i18n/` (español e inglés) y los textos largos de `web/src/content/`.

Las **costuras** para lo que venga (otro modelo sobre el mismo núcleo, una fuente externa o híbrida que emita `mlf/1`,
un instrumento enlazado como un perpetuo endógeno con su propio libro, fases de mercado y un calendario de
negociación) están puestas y documentadas en [`docs/EXTENDING.md`](docs/EXTENDING.md) (en inglés, con un resumen en
español), con recetas y lo que queda sin resolver.

### Añadir un estudio

Los estudios son plugins de la página: corren sobre cualquier fuente (en directo, grabaciones, cintas reales) y la
franja, los gráficos y el editor de alertas los recogen del registro. La guía completa, con plantilla, es
[`web/src/studies/README.md`](web/src/studies/README.md) (en inglés). En resumen:

1. `web/src/studies/<id>/index.ts`, que exporta por defecto una `StudyDefinition` (id, orden, parámetros y
   preajustes, salidas con unidades y rangos, vistas, reglas de alerta por defecto y `create(params, source)`, que
   devuelve un `update(input, values, progress)` llamado una vez por cuanto, sin mirar al futuro y sin reservar
   memoria por cuanto).
2. Sus textos en `web/src/i18n/studies.es.ts` y `studies.en.ts` (la comprobación de tipos falla si falta uno).
3. Su panel, `web/src/panels/study-<id>/index.tsx`: `export default studyPanel("<id>");`, y su ayuda en
   `web/src/content/panel-help.es.json` y `.en.json`.
4. `web/src/studies/<id>/<id>.test.ts`: un caso hecho a mano, una referencia por lotes sobre la sesión grabada y el
   calentamiento; `npx vitest run src/studies/perf.test.ts --silent=false` imprime el coste por cuanto.

### Añadir un panel

Todo `web/src/panels/<id>/index.tsx` que exporte por defecto un `PanelPlugin` es un panel; no hay que registrarlo en
ningún otro sitio.

```tsx
// web/src/panels/my-panel/index.tsx
import type { ReactElement } from "react";
import { useI18n } from "../../i18n";
import { useFeedStore } from "../shared/context";
import { PanelFrame } from "../shared/PanelFrame";
import { useRenderer } from "../shared/useRenderer";
import type { PanelPlugin } from "../types";
import { MyRenderer } from "./renderer";          // pinta en un lienzo desde el almacén, como mucho una vez por fotograma

function MyPanel(): ReactElement {
  const store = useFeedStore();                   // el flujo de la sesión: libro, operaciones, series, agentes
  const { t, fmt } = useI18n();
  const { containerRef } = useRenderer((container) => new MyRenderer(container, store, t, fmt), [store]);
  return <PanelFrame panelId={plugin.id} title={plugin.title} bodyRef={containerRef} />;
}

const plugin: PanelPlugin = { id: "my-panel", title: "panel.myPanel.title", Component: MyPanel };
export default plugin;
```

Después: el título y cualquier otro texto en los dos diccionarios (`web/src/i18n/es.ts` y `en.ts`); su ayuda en
`panels.my-panel` de los dos ficheros `panel-help` y su id en la lista de paneles de
`web/scripts/results/content.test.mjs`, que comprueba que los dos idiomas tienen los mismos paneles; y su sitio en
una disposición de `web/src/workspace/layouts/market.ts` (`{ panels: ["my-panel"] }`). `PanelFrame` le da la
cabecera, la ayuda «?», la salida a otra ventana y la leyenda; `web/src/panels/spread/` es un ejemplo pequeño y
completo. Los colores salen solo de los tokens de `web/src/ui/tokens.css`.

## Publicación

Por defecto no se publica nada: el servidor solo escucha en el bucle local. Las opciones, de la más sencilla de
compartir a la más abierta:

1. **Sitio estático** (la recomendada para enseñarlo): `export-static` con las grabaciones elegidas, servido por
   cualquier servidor de ficheros o alojamiento estático. Sin simulador y sin abrir ningún puerto de la máquina;
   funcionan Mercado, las grabaciones y los resultados, no el Laboratorio ni Real frente a simulado.
2. **Un proxy con control de identidad delante del servidor en directo**: los usuarios se identifican antes de que
   ninguna petición llegue al servicio, que sigue escuchando en el bucle local detrás del proxy. Funciona todo; cuesta
   un balanceador o un proxy en marcha, y la CPU de la máquina se reparte entre quienes estén conectados
   (`--max-live`).
3. **Una lista blanca de IP** en el cortafuegos delante de un proxy al servidor: lo más sencillo y lo menos seguro.

## Licencia

Como el resto del repositorio: el código, con la [PolyForm Noncommercial License 1.0.0](../LICENSE); la documentación
y las figuras, con [CC BY-NC 4.0](../LICENSE-DOCS). El front incluye la tipografía Inter (SIL Open Font License 1.1).
