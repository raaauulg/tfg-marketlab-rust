<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo-light.svg" alt="MarketLab" width="520">
</picture>

**Un laboratorio determinista de microestructura de mercado en Rust: un exchange spot tipo Binance cuyos precios
generan agentes que interactúan, con un modelo de referencia validado de BTCUSDT.**

[![CI](https://github.com/raaauulg/tfg-marketlab-rust/actions/workflows/ci.yml/badge.svg)](https://github.com/raaauulg/tfg-marketlab-rust/actions/workflows/ci.yml)
[![Licencia: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-blue.svg)](LICENSE)
[![Versión 1.0.0](https://img.shields.io/badge/version-1.0.0-informational.svg)](CHANGELOG.md)
[![MSRV 1.88](https://img.shields.io/badge/rustc-1.88%2B-orange.svg)](Cargo.toml)
[![Docs](https://img.shields.io/badge/docs-guides-success.svg)](#documentación)

[Documentación](#documentación) · [Inicio rápido](#inicio-rápido) · [Modelo](#modelo-de-referencia-v10) · [Rendimiento](#rendimiento) · [Citar](#citar) · [English](README.md)

</div>

MarketLab es la pieza central de un Trabajo de Fin de Grado sobre microestructura de mercado (Universidad de León).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <img src="docs/assets/hero-light.png" alt="Diez minutos del modelo de referencia el 21 de septiembre de 2026 desde las 12:00 UTC: el mid spot simulado sigue al perpetuo real de BTCUSDT, y un detalle muestra cómo el mejor bid y ask simulados siguen con retraso un movimiento rápido del perpetuo" width="100%">
  </picture>
  <br>
  <sub>El modelo de referencia en su ventana real de referencia. El perpetuo es la única entrada exógena de precio;
  el libro spot lo generan 365 agentes. Dibujada por <a href="scripts/figures/hero.py"><code>scripts/figures/hero.py</code></a>
  a partir de una corrida cuyo hash figura en la <a href="docs/MODEL-CARD.md#2-reproduction">ficha del modelo</a>.</sub>
</p>

## Por qué

Un backtest sobre datos históricos no puede responder a «¿qué habría hecho el mercado si mis órdenes hubieran
estado ahí?». MarketLab simula el mercado: un exchange con reglas de emparejamiento reales, latencia y comisiones, y
una población de agentes cuya interacción produce el precio, el spread, la profundidad y el volumen, de modo que las
estrategias se prueban en un mercado que reacciona a ellas. Cada corrida es una función pura de la configuración, la
semilla y la compilación, y registra un hash que lo demuestra.

## Características

- **Todo entero.** Precios en ticks, cantidades en lotes y tiempo en nanosegundos, siempre enteros; ningún `float`
  se guarda en el motor, el exchange, el estado del núcleo, el registro de eventos ni las cuentas.
- **Determinista y auditable.** La misma configuración, semilla y compilación dan el mismo `log_hash` y
  `economic_hash`, bit a bit. Cada agente usa su propio flujo aleatorio derivado con SHA-256, así que añadir un agente
  no cambia a los demás.
- **Semántica tipo Binance spot.** Órdenes límite, de mercado, stop y stop-limit, IOC/FOK, post-only, modos de
  prevención de autoejecución, modificación, comisiones maker/taker y filtros de `exchangeInfo`.
- **Fricciones de mercado.** Distribuciones de latencia de entrada y salida por agente, conflación L1,
  suscripciones L2 y de operaciones.
- **Un modelo de referencia validado.** C99H1: 365 agentes impulsados por la réplica del perpetuo BTCUSDT, con una
  [ficha del modelo](docs/MODEL-CARD.md) que dice dónde es válido y dónde no.
- **Extensible sin tocar el núcleo.** Los tipos de agente nuevos se registran desde tu propio crate
  ([`examples/custom-agent`](examples/custom-agent)).
- **Observable.** Cada corrida escribe el registro de eventos, las operaciones, muestras del mercado por segundo,
  saldos finales y un manifiesto, en Parquet y JSON legibles con pandas, polars, DuckDB o cualquier lector Arrow.

## Inicio rápido

Necesitas Rust 1.88 o superior ([rustup.rs](https://rustup.rs)). El repositorio incluye sus configuraciones y un
conjunto de datos sintético; no hace falta nada más.

```sh
git clone https://github.com/raaauulg/tfg-marketlab-rust && cd tfg-marketlab-rust
cargo build --release
./target/release/marketlab sim run --config configs/sim/default.yaml --duration 30s --seed 1
```

Salida esperada (el nombre del directorio lleva la hora; el factor de velocidad depende de la máquina):

```text
effective options: seed 1 (--seed), duration 30000000000 ns (--duration), mode fast (run.mode of the YAML)
run directory: runs/20261107T084933544944-1-2dccc888
speed factor: 205.1x (simulated time / wall time)
```

El directorio de la corrida contiene `events-*.parquet` (el registro de eventos en trozos de 10.000 eventos),
`trades.parquet`, `market_samples.parquet`, `final_balances.parquet`, `balance_violations.jsonl` y `manifest.json`. Los hashes del manifiesto
son los mismos en cada corrida con esta semilla:

```text
$ grep -E '"(log_hash|economic_hash|event_count)"' runs/*/manifest.json
  "economic_hash": "0ca0919128bba83f23c7fb59d4dc8dd38875e894a35c48b614a2a368dc008881",
  "event_count": 229506,
  "log_hash": "13cca49950a22ce2c25843853aa2ff0f70fa0e55868cde23b1af799cc12da115",
```

Después, el modelo de referencia sobre el perpetuo sintético incluido (10 segundos simulados, alrededor de un millón
de eventos):

```sh
./target/release/marketlab sim run --config configs/c99h1/c99h1.yaml \
    --replay-dir data/synthetic-perp --duration 10s --seed 1
```

`marketlab sim run --help` lista todas las opciones; `--event-log hash-only` conserva el hash sin escribir los
ficheros de eventos, y es más rápido. Los ficheros de salida se describen en
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#outputs) (la documentación técnica está en inglés); los precios están en
ticks y las cantidades en lotes (0,01 USDT y 0,00001 BTC con el fichero de símbolo BTCUSDT incluido).

## Arquitectura

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
    <img src="docs/assets/architecture-light.svg" alt="Arquitectura: el núcleo de eventos discretos está entre el exchange y los agentes, recibe las operaciones del perpetuo reproducido y escribe cada evento en el directorio de la corrida" width="100%">
  </picture>
</p>

Los agentes nunca tocan el exchange: cada acción es un mensaje que el núcleo entrega tras una latencia simulada, y
cada informe o actualización de mercado vuelve por el mismo camino. El workspace se divide en crates pequeños:

| Crate | Función |
|---|---|
| `marketlab-core` | motor de emparejamiento, exchange (cuentas, bloqueos, comisiones, validación), núcleo de eventos, registro de eventos, flujos aleatorios |
| `marketlab-config` | lector estricto de YAML con conversiones decimales exactas y errores con ruta |
| `marketlab-agents`, `-agents-mm`, `-agents-resting` | agentes incluidos y procesos de valor fundamental |
| `marketlab-host` | registro de agentes, sidecar de comportamientos, bucle de ejecución y escritura de la corrida |
| `marketlab-c99h1` | comportamientos del modelo de referencia |
| `marketlab-cli` | el binario `marketlab` |

Los detalles, incluidos el flujo de eventos y los hashes, están en [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Escribe tu propio agente

Un agente implementa `AgentLogic`; el núcleo llama a sus callbacks (`on_start`, `on_timer`, `on_l1`, `on_trade`,
`on_execution_report`...) y el agente responde con acciones mediante `Ctx`. Una línea registra el tipo, y el YAML lo
usa por su nombre:

```rust
fn main() -> anyhow::Result<()> {
    let mut registry = marketlab_host::AgentRegistry::new();
    marketlab_example_custom_agent::register(&mut registry)?;
    marketlab_host::cli::main_with(registry)
}
```

```sh
cargo run --release -p marketlab-example-custom-agent -- \
    sim run --config configs/examples/custom-agent.yaml --duration 20s --seed 1
```

El tutorial completo y probado es [`examples/custom-agent`](examples/custom-agent); los pasos están en
[docs/EXTENDING.md](docs/EXTENDING.md).

## Modelo de referencia v1.0

La versión 1.0 incluye **C99H1 sin cambiar ningún parámetro**: una calibración formal pre-registrada
([docs/CALIBRATION.md](docs/CALIBRATION.md)) no encontró un candidato mejor. El motor reproduce el prototipo de
investigación en Python de forma exacta por componente y estadística en corridas completas:

| Nivel | Resultado |
|---|---|
| Motor de emparejamiento y exchange | 17.384 llamadas al exchange grabadas reproducidas sin discrepancias; 25/25 casos de referencia |
| Agentes | reproducción callback a callback de corridas grabadas del prototipo con sorteos guionizados (más de un millón de callbacks): idéntica |
| Corridas completas, 8 ventanas reales de 6 h × 3 conjuntos de semillas | 18 de 21 hechos estilizados dentro de banda (un criterio tomado de la corrida del prototipo), con el mismo conjunto de fallos que el prototipo; transmisión beta(1 s) 0,443 [0,428; 0,455] (semillas originales); curva de impacto 7/7 dentro del intervalo del prototipo; 158/160 valores por ventana y 14/16 comprobaciones de seguimiento (veredicto pre-registrado: aprobado parcial) |
| Frente a datos reales | transmisión beta(1 s) 0,44 frente a 0,76; libro unas 8 veces más fino a 5 pb; costes taker unas 6–11 veces más bajos (medido en el prototipo de Python); sin desenganche del perpetuo en 24 h, con desenganche en varios días |
| Determinismo | corridas de referencia reproducidas bit a bit desde este repositorio (`log_hash` `b16cd9a7…0bb3` en 10 minutos de la ventana de referencia) |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/passthrough-dark.png">
    <img src="docs/assets/passthrough-light.png" alt="Transmisión de los movimientos del perpetuo al precio spot a 1, 10 y 60 segundos: modelo 0,44, 0,84 y 0,95; real 0,76, 0,92 y 0,98" width="560">
  </picture>
</p>

**Dominio de validez.** Sirve para **ordenar y comparar estrategias simples de 1–60 s** en ventanas de 6 h (el
orden de tres estrategias simples coincidió con el real en 4 de 4 ventanas, medido en el prototipo de Python con una
semilla; una prueba débil, porque un modelo anterior y peor también la pasa) y, con más cautela, hasta un día (en
24 h solo se comprobó la estabilidad); para la mecánica, no los resultados cuantitativos, de la creación de mercado a
un tick; y para estudios de microestructura de BTCUSDT spot en el régimen de sus ventanas de referencia (21–28 de
septiembre de 2026). **No sirve** para P&L absoluto, el coste de órdenes grandes ni órdenes sueltas de más de unos
0,5 M$, impacto permanente, resultados sensibles a la posición en la cola o a la profundidad, lead-lag por debajo de
unos 400 ms, escenarios de estrés, horizontes de varios días ni otros activos. La [ficha del modelo](docs/MODEL-CARD.md) da la evidencia de cada
afirmación y los comandos para reproducir los hashes de referencia.

### Datos

`data/synthetic-perp/` es un fichero **100 % sintético** con la forma de un zip diario de `aggTrades` de Binance
USD-M: las corridas con él ejercitan todos los mecanismos, pero no reproducen las estadísticas del mercado real. No se
redistribuyen datos reales del perpetuo; [`scripts/download_aggtrades.sh`](scripts/download_aggtrades.sh) descarga
ficheros diarios del archivo público de Binance y verifica sus sumas (los datos de Binance están sujetos a sus
términos de uso). Los insumos del modelo en `configs/c99h1/inputs` y `configs/sim/inputs` son estadísticas derivadas
de capturas L2 de Binance spot (BTCUSDT), sin precios ni marcas de tiempo: rejillas de cuantiles agregadas de tamaños
y desplazamientos de órdenes y, en `event_inputs.json.gz` y `resting_inputs.json.gz`, estadísticas de colas por
tramos y unas 250.000 observaciones por evento de tamaño, duración y censura de órdenes en reposo. `intensity.json`
es sintético. La redistribución de estos insumos derivados está sujeta a la revisión del propietario de los términos
de Binance.

## Rendimiento

Cada simulación usa un núcleo; las corridas independientes (semillas, configuraciones) se paralelizan en procesos.
Medido con la compilación release de este repositorio en un Intel Xeon Platinum 8581C a 2,10 GHz (máquina virtual
en la nube, un núcleo por corrida, `nice 19`, máquina poco cargada), semilla 1. Factor de velocidad = tiempo simulado
/ tiempo de pared:

| Configuración | Simulado | Registro de eventos | Eventos | Factor |
|---|---|---|---:|---:|
| `configs/sim/default.yaml` (235 agentes) | 2 min | parquet | 948.946 | 215–226× |
| `configs/sim/heavy-synthetic.yaml` | 2 min | parquet | 4.082.391 | 40× |
| `configs/c99h1/c99h1.yaml`, perpetuo sintético (365 agentes) | 10 min | parquet | 57.293.809 | 17× |
| ídem | 10 min | hash-only | 57.293.809 | 27× |
| `configs/c99h1/c99h1-20260921T12Z.yaml`, perpetuo real | 10 min / 1 h | hash-only | 60,4 M / 302,6 M | 25× / 30× |

**Frente al prototipo de investigación en Python** (no forma parte de este repositorio), medido en la misma máquina
con el registro de eventos completo (Rust escribía además un fichero de observación): el modelo de referencia corrió
a 14,3–15,1 veces el tiempo real en Rust frente a 0,41 en Python, **unas 36 veces más rápido**. En las configuraciones
sintéticas de benchmark del repositorio de desarrollo la razón fue de 14 a 24 (configuraciones por defecto y pesada,
unas 17 y 14 veces, antes de optimizaciones posteriores; una configuración de estrés de alta actividad, unas 24 veces,
después). El registro de eventos es el mayor coste individual; de ahí `--event-log hash-only`. Método y salvedades:
[docs/PERFORMANCE.md](docs/PERFORMANCE.md).

## Documentación

| Guía (en inglés) | Contenido |
|---|---|
| [Arquitectura](docs/ARCHITECTURE.md) | crates, flujo de eventos, registro de eventos, hashes, salidas |
| [Escribir un agente](docs/EXTENDING.md) | la API de agentes y el tutorial del agente propio |
| [Configuración](docs/CONFIGURATION.md) | el YAML de simulación, perfiles de latencia, datos de réplica |
| [Modelo de referencia](docs/MODEL-C99H1.md) | la población C99H1 y sus comportamientos |
| [Ficha del modelo](docs/MODEL-CARD.md) | identidad de la v1.0, hashes de referencia, dominio de validez |
| [Calibración](docs/CALIBRATION.md) | el estudio de calibración pre-registrado y su bibliografía |
| [Rendimiento](docs/PERFORMANCE.md) | mediciones, perfil, modos del registro de eventos |
| [Cambios](CHANGELOG.md) · [Contribuir](CONTRIBUTING.md) | notas de versión; compilación, tests y reglas de determinismo |

La referencia de la API se genera en local con `cargo doc --workspace --no-deps --open`.

## Hoja de ruta

- **v1.1: validez en alta frecuencia e impacto de órdenes.** Ampliar el dominio de validez a horizontes de 1 ms–10 s
  (la respuesta al perpetuo dentro del mismo segundo, que el modelo 1.0 no reproduce: su mid tarda unos 390 ms en
  recorrer la mitad de un salto del perpetuo, frente a menos de 100 ms en la realidad, un estudio de eventos medido en el prototipo de Python) y al impacto de las órdenes
  del propio usuario, también las grandes.
- Un panel en vivo con simulación continua e inyección de eventos (ya existen `Kernel::run(until_ns)` y
  `Kernel::schedule_external`; faltan una API de avance a nivel de host y salidas en vivo).
- Puntos de control del estado de la simulación, bindings de Python, más modelos de referencia y benchmarks con
  criterion.

## Citar

Si usas MarketLab en un trabajo académico, cítalo; [`CITATION.cff`](CITATION.cff) tiene los metadatos (GitHub
muestra un botón «Cite this repository»).

```bibtex
@software{gomezamat2026marketlab,
  author  = {G{\'o}mez Amat, Ra{\'u}l},
  title   = {{MarketLab}: a deterministic market microstructure laboratory},
  year    = {2026},
  version = {1.0.0},
  url     = {https://github.com/raaauulg/tfg-marketlab-rust},
  note    = {Software of a bachelor's thesis, Universidad de Le{\'o}n}
}
```

## Licencia

MarketLab es **de código disponible para uso no comercial**. El código se publica bajo la
[PolyForm Noncommercial License 1.0.0](LICENSE); la documentación y las figuras, bajo
[CC BY-NC 4.0](LICENSE-DOCS). Las contribuciones se aceptan bajo los mismos términos (ver
[CONTRIBUTING.md](CONTRIBUTING.md#licence)). Licencia comercial disponible a petición: raulgomezamat@gmail.com.

El simulador es un laboratorio de investigación, no un predictor de mercado: su salida es simulada y nada de esto es
asesoramiento financiero.

## Agradecimientos

Los datos de operaciones del perpetuo proceden del archivo público de datos de Binance, y los del libro spot, de los
flujos públicos de datos de mercado de Binance. MarketLab se apoya en el ecosistema de Rust, en particular los crates
de Apache Arrow y Parquet, `rand`, `serde`, `clap` y `sha2`. Los métodos de calibración siguen la bibliografía citada
en [docs/CALIBRATION.md](docs/CALIBRATION.md#references).

## Autor

Raúl Gómez Amat · raulgomezamat@gmail.com
