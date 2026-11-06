# MarketLab

**Un laboratorio determinista de microestructura de mercado en Rust: un exchange tipo Binance spot poblado por
agentes heterogéneos que generan los precios de forma endógena, con una interfaz para añadir tus propios agentes.**

[English version](README.md) | [Arquitectura](docs/ARCHITECTURE.md) | [Escribir un agente](docs/EXTENDING.md) |
[Configuración](docs/CONFIGURATION.md) | [Modelo de referencia](docs/MODEL-C99H1.md) |
[Rendimiento](docs/PERFORMANCE.md)

> [!WARNING]
> **Software de investigación, versión 0.1.0.** La API de Rust y el formato de configuración pueden cambiar antes
> de la 1.0. El simulador es un laboratorio, no un predictor de mercado: su salida es simulada y nada de esto es
> asesoramiento financiero. La documentación técnica está en inglés.

## Qué es

MarketLab simula un mercado spot. Un motor de emparejamiento con precios en ticks enteros, cuentas, comisiones y
latencia de red por agente funcionan dentro de un núcleo de eventos discretos determinista. Sobre él opera una
población de agentes (de inteligencia cero, de ruido, fundamentalistas, chartistas, creadores de mercado, etc.) y
el precio, el spread, la profundidad y el volumen emergen de su interacción. Es el motor del Trabajo de Fin de
Grado de Raúl Gómez Amat (Universidad de León). Una implementación en Python fue el prototipo de investigación (no
forma parte de este repositorio); este workspace es el motor validado y mucho más rápido (unas 85 veces más rápido
en el modelo de referencia).

Propiedades principales:

- **Todo entero.** Precios en ticks, cantidades en lotes y tiempo en nanosegundos, todos enteros. Ningún `float` se
  guarda en el motor, el exchange, el estado del núcleo, el registro de eventos ni las cuentas.
- **Determinista.** La misma configuración, semilla y compilación dan el mismo hash del registro de eventos, bit a
  bit. Cada agente usa su propio flujo aleatorio derivado con SHA-256.
- **Semántica tipo Binance spot.** Órdenes límite, de mercado, stop, IOC/FOK, post-only, prevención de
  autoejecución, comisiones maker/taker y filtros de `exchangeInfo`.
- **Extensible sin tocar el núcleo.** Los tipos de agente nuevos se registran desde tu propio crate.

## Inicio rápido

Necesitas Rust 1.88 o superior ([rustup.rs](https://rustup.rs)). El repositorio incluye configuraciones y datos
sintéticos.

```sh
git clone https://github.com/OWNER/marketlab && cd marketlab
cargo build --release
./target/release/marketlab sim run --config configs/sim/default.yaml --duration 30s --seed 1 --out runs
```

Salida real:

```text
effective options: seed 1 (--seed), duration 30000000000 ns (--duration), mode fast (run.mode of the YAML)
run directory: runs/20261106T003604044834-1-bbde6e37
speed factor: 180.0x (simulated time / wall time)
```

El directorio de la ejecución contiene `events-*.parquet` (registro de eventos), `trades.parquet`,
`market_samples.parquet`, `final_balances.parquet` y `manifest.json`, que incluye `log_hash`
(`13cca499...12da115` en este ejemplo) y `economic_hash`. Repetir con la misma semilla da el mismo hash.

Modelo de referencia C99H1 (365 agentes, guiado por un feed de futuros perpetuos) con el perpetuo sintético
incluido:

```sh
./target/release/marketlab sim run --config configs/c99h1/c99h1.yaml \
    --replay-dir data/synthetic-perp --duration 10s --seed 1 --out runs
```

## Escribe tu propio agente

Un agente implementa `AgentLogic` (callbacks `on_start`, `on_timer`, `on_l1`, `on_trade`,
`on_execution_report`...) y actúa mediante `Ctx` (`subscribe`, `set_timer`, `submit`, `cancel`). Se registra con
`AgentRegistry::register` y se usa como `type:` en el YAML. El tutorial completo y probado está en
[`examples/custom-agent`](examples/custom-agent) y explicado en [docs/EXTENDING.md](docs/EXTENDING.md) (en inglés):

```sh
cargo run --release -p marketlab-example-custom-agent -- \
    sim run --config configs/examples/custom-agent.yaml --duration 20s --seed 1 --out runs
```

## Modelo de referencia y datos

C99H1 es una población calibrada en el prototipo de Python. Frente al prototipo, el motor de Rust es **exacto** a
nivel de motor y de agentes (17.384 llamadas al exchange reproducidas sin discrepancias; 25/25 casos de referencia)
y **estadísticamente equivalente** en ejecuciones completas (por ejemplo, descubrimiento de precio beta(1 s) 0,443
[0,428; 0,455]). Los datos incluidos (`data/synthetic-perp`) son **100 % sintéticos**: ilustran el funcionamiento,
no reproducen las estadísticas calibradas. Para usar datos reales de `aggTrades` de Binance USD-M, consulta la
sección "Data" del [README en inglés](README.md#data) y respeta los términos de uso de Binance; no se redistribuyen
datos de Binance. Los insumos del modelo (`configs/c99h1/inputs`, `configs/sim/inputs`) son estadísticas derivadas de capturas L2 de Binance spot (BTCUSDT), sin precios ni marcas de tiempo; incluyen además unas 250.000 observaciones por evento (tamaño, duración y censura de órdenes en reposo). Su redistribución está sujeta a la revisión del propietario de los términos de Binance.

## Rendimiento

Un solo núcleo (Intel Xeon Platinum 8581C a 2,1 GHz, máquina compartida): configuración por defecto unas 177
veces el tiempo real; modelo de referencia entre 12 y 15 veces con registro completo y unas 17 veces con
`--event-log hash-only`. Detalles en [docs/PERFORMANCE.md](docs/PERFORMANCE.md).

## Hoja de ruta

Aún no implementado: panel web en vivo con simulación continua y botones para inyectar eventos (barridos, órdenes
gigantes), para lo que ya existen `Kernel::run(until_ns)` y `Kernel::schedule_external`; puntos de control del
estado, bindings de Python, más modelos de referencia y benchmarks con criterion.

## Contribuir y licencia

Lee [CONTRIBUTING.md](CONTRIBUTING.md). Para citar el proyecto, usa [`CITATION.cff`](CITATION.cff).

Licencia: Apache-2.0 ([LICENSE-APACHE](LICENSE-APACHE)) o MIT ([LICENSE-MIT](LICENSE-MIT)), a tu elección.
