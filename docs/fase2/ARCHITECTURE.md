# Arquitectura de xover

Laboratorio para comparar rankings de estrategias HFT en tres entornos: R1 (ingenuo), R2 (costes modelados) y R3
(simulación de agentes MarketLab v1.0, más su sombra R3sh). El diseño del estudio está en `docs/PREREG.md` y el
protocolo de cable en `docs/PROTOCOL.md`. Las decisiones tienen su ADR en `docs/adr/`.

## 1. Principio: una estrategia, cualquier entorno

```
             Strategy (SDK)                       <- xover.sdk: Obs -> [acciones]; no importa nada de entornos
                  |
             StrategyHost                         <- tracker de órdenes, FeaturePipeline, liquidación, registro,
                  |                                  emulador perp común (PerpVenue), load/unload, inyección
        obs dict  |  act dict  (protocolo v1)
   +--------------+---------------+-------------------+
ReplayEnv(R1)  ReplayEnv(R2...)  BridgeEnv(R3)      ReplayEnv(R1/R2) sobre cinta de sombra (R3sh1/R3sh2)
   |              |                 |  socket Unix, tramas JSON con longitud
 MarketTape     MarketTape        xover-r3 (binario v1.1 + crate xover-bridge, crates v1.0/v1.1 sin modificar)
 (real)         (real)             agente XoverBridge dentro del kernel
```

- **Lock-step:** el entorno avanza un intervalo (100 ms por defecto; 1, 10 o 50 ms solo en R3) y entrega una
  observación. La estrategia devuelve sus acciones. En R3 la sim queda parada dentro del temporizador del agente
  puente hasta la respuesta (ADR-0001).
- **Aislamiento:** las estrategias solo importan `xover.sdk` y `xover.features`. Lo que una estrategia puede saber
  está en `SessionInfo` (semilla, duración, paso, inicio): nunca la fecha ni el entorno.
- **Piezas intercambiables:** `env/models.py` define `Rules` (modelo de mercado, modelo pasivo, potencia de la cola,
  latencia, agotamiento, impacto) y `ImpactParams`. Los entornos se construyen por nombre desde
  `configs/study.yaml` (`xover/campaign/study.py`). Las comisiones no forman parte del entorno: son configuración
  contable (`analysis/metrics.py`, ADR-0003).

## 2. Paquetes

| Ruta | Contenido |
|---|---|
| `xover/sdk/` | `types` (Obs, Book, acciones, wire), `strategy` (base), `host` (StrategyHost, OrderTracker), `registry` |
| `xover/features/` | `FeaturePipeline`: reloj de barras de 100 ms independiente de la rejilla; `VECTOR` (16 rasgos) para T6 y gym |
| `xover/tape/` | `MarketTape` (npz), `book` (LevelBook), `real` (reconstrucción desde datos Binance, control de sellado), `sim` (lectura de la cinta del puente), `synth` (tests) |
| `xover/env/` | `base` (Environment, RunResult), `models` (Rules, impacto, MarketStats), `replay` (R1/R2/R3sh), `bridge` (R3), `perp` (emulador perp común) |
| `xover/strategies/` | M1–M5, M2fa, T1–T7, P0–P2, A0–A2, PING, E1–E5 |
| `xover/calib/` | impacto de R2, extracción de rasgos, β_HY, kI, VPIN, entrenamiento de T6 |
| `xover/analysis/` | `metrics` (PnL por tabla de comisión, markouts, IS), `ranking` (Spearman/Kendall/RBO, bootstrap por días, fiabilidad, H1–H4, D1–D3, Holm, Romano–Wolf, descomposición) |
| `xover/campaign/` | `study` (configuración y registro de entornos), `jobs` (trabajos por ventana: replay y R3 + sombra) |
| `xover/session/log.py` | registro de sesión, Playback, verificación de reproducción exacta |
| `xover/gym.py` | envoltorio estilo gym sobre cualquier entorno (hilo más colas; el mismo lock-step) |
| `rust/xover-bridge/` | crate nuevo: agente `XoverBridge`, protocolo, grabador de cinta, binario `xover-r3` |
| `rust/vendor/` | crates del tag v1.1 extraídos con `git archive` (solo lectura, hash en `rust/VENDOR.sha256`) |
| `tools/` | `cpu6.sh` (6 ranuras, una por núcleo, también contra el semáforo global), `regress_v10.sh`, constructores de cintas, calibración, `freeze.py` |
| `configs/` | `study.yaml` (comisiones, entornos, estrategias, parrillas, periodos), `windows.json` |

## 3. Flujos de datos

- **Cintas reales:**
  - Ruta: `tools/build_real_tape.py` → `cache/tapes/real/<token>.npz`, unos 34 MB por ventana de 6 h.
  - Contenido: diffs de nivel etiquetados por paso, validez, trades con sello en ms, prints perp y L1 derivado.
- **R3:**
  - `BridgeEnv` escribe la configuración v1.0 de la ventana más el grupo `xbridge`, con perfil de latencia constante
    de 2 ms (ADR-0009). Después lanza `xover-r3 sim run` a través de `cpu6.sh` y sirve el socket.
  - Al terminar lee `manifest.json` (log_hash, economic_hash) y `xover_bridge.json` (fills, contadores) y compacta
    el L1 grabado en `light.npz`.
- **Sombra:** el modo `observe` con `record: full` produce una cinta completa. `tape/sim.read_full` la convierte en un
  `MarketTape`, y los entornos de replay la recorren con las reglas de R1 o de R2.
- **Campaña:**
  - `campaign/jobs.py` genera un fichero JSONL por ventana y tipo de trabajo. Cada línea es un par (entorno, entrada)
    con sus métricas para todas las tablas de comisión. Los fills se guardan aparte en `.fills.json.gz`.
  - Es reanudable: si la salida ya existe, el trabajo se salta.
- **Calibración:** `tools/calib_window.py` (por ventana) → `tools/calib_fit.py` → `tools/grid_run.py` (parrillas en
  R2) → `tools/freeze.py` → `runs/calib/frozen.json` y `docs/prereg/FROZEN.md`.

## 4. Determinismo y reproducción

- El replay es determinista dada (cinta, reglas, semilla, especificación).
- R3 es determinista dada (configuración, semilla, binario), con hash de log por corrida.
- El RNG de cada estrategia sale de (semilla, hash de la especificación).
- El registro de sesión guarda el flujo de acciones con su sha256 (`session/log.py`).
- **Regresión v1.0:** `tools/regress_v10.sh` (26T00Z s101 10 min) → log_hash 083b9541…, economic d3204e8b…

## 5. Espacio para ML/RL

- Un único pipeline de rasgos (`FeaturePipeline`, `VECTOR`) se usa para estrategias, para el entrenamiento de T6 y
  para el gym.
- Los artefactos de modelo van fijados por sha256 en los parámetros de la estrategia (`strategies/ml.py`).
- `XoverGym`:
  - observación: rasgos más posición;
  - acción: {plano, largo, corto};
  - recompensa: ΔMtM en bp del clip.
- En este estudio no se entrena nada aparte de T6.

## 6. Coste medido (núcleo único, nice 19)

| Operación | Coste |
|---|---|
| R3, 10 min | ≈ 13 s (6 h ≈ 8 min) |
| R3 relay, 15 min | ≈ 22 s, unas 9 000 tramas, 0,5 s de Python |
| Replay de 1 estrategia, 6 h | ≈ 20 s (T6 ≈ 60 s con reloj de 1 s) |
| Cinta real | ≈ 25 s |

Las estimaciones de campaña están en el informe de la parada (STATE.md).

## 7. Reglas de operación

- **CPU:**
  - Todo el cómputo pasa por `tools/cpu6.sh`: 6 ranuras como máximo, nice 19 y el semáforo global.
  - Cada ranura usa **un** hilo (OMP, BLAS y CARGO_BUILD_JOBS a 1).
- **Datos:**
  - Solo lectura fuera de xover.
  - Sellado: BTC con fecha ≥ 2026-11-08 y todo ETH; `tape/real.py` falla si se intenta leer.
- **Disco:** /data y / por debajo del 80 %. Las cintas de sombra se borran tras el replay.
