# xover architecture

A laboratory for comparing the rankings of high-frequency strategies across three environments: R1 (naive replay),
R2 (replay with modelled costs) and R3 (agent-based MarketLab simulation, plus its shadow run R3sh). The study design
is in `docs/fase2/PREREG.md`, the wire protocol in `docs/fase2/PROTOCOL.md`, and each design decision has an ADR in
`docs/fase2/adr/` (Spanish).

## 1. Principle: one strategy, any environment

```
             Strategy (SDK)                       <- xover.sdk: Obs -> [actions]; imports nothing from environments
                  |
             StrategyHost                         <- order tracker, FeaturePipeline, liquidation, session log,
                  |                                  shared perp venue emulator (PerpVenue), load/unload, injection
        obs dict  |  act dict  (protocol v1)
   +--------------+---------------+-------------------+
ReplayEnv(R1)  ReplayEnv(R2...)  BridgeEnv(R3)      ReplayEnv(R1/R2) over a shadow tape (R3sh1/R3sh2)
   |              |                 |  Unix socket, length-prefixed JSON frames
 MarketTape     MarketTape        xover-r3 (MarketLab v1.1 crates + the xover bridge crate)
 (real)         (real)             XoverBridge agent inside the simulation kernel
```

- **Lock-step:** the environment advances one interval (100 ms by default; 1, 10 or 50 ms only in R3) and delivers an
  observation; the strategy returns its actions. In R3 the simulation is paused inside the bridge agent's timer
  callback until the reply arrives (ADR-0001).
- **Isolation:** strategies import only `xover.sdk` and `xover.features`. What a strategy may know is in
  `SessionInfo` (seed, duration, step, start): never the date nor the environment.
- **Swappable parts:** `env/models.py` defines `Rules` (market-order model, passive-fill model, queue power, latency,
  depletion, impact) and `ImpactParams`. Environments are built by name from `configs/study.yaml`
  (`xover/campaign/study.py`). Fees are not part of an environment: they are accounting configuration
  (`analysis/metrics.py`, ADR-0003).

## 2. Packages

| Path | Contents |
|---|---|
| `xover/sdk/` | `types` (Obs, Book, actions, wire format), `strategy` (base class), `host` (StrategyHost, OrderTracker), `registry` |
| `xover/features/` | `FeaturePipeline`: 100 ms bar clock independent of the decision grid; `VECTOR` (16 features) for T6 and the gym |
| `xover/tape/` | `MarketTape` (npz), `book` (LevelBook), `real` (reconstruction from Binance data, with the sealing control), `sim` (reads the bridge's tape), `synth` (tests) |
| `xover/env/` | `base` (Environment, RunResult), `models` (Rules, impact, MarketStats), `replay` (R1/R2/R3sh), `bridge` (R3), `perp` (shared perp emulator) |
| `xover/strategies/` | M1-M5, M2fa, T1-T7, P0-P2, A0-A2, PING, E1-E5 |
| `xover/calib/` | R2 impact, feature extraction, HY beta, kI, VPIN, T6 training |
| `xover/analysis/` | `metrics` (PnL per fee schedule, markouts, implementation shortfall), `ranking` (Spearman/Kendall/RBO, day-block bootstrap, reliability, H1-H4, D1-D3, Holm, Romano-Wolf, decomposition), `finescale` (sub-100 ms statistics) |
| `xover/campaign/` | `study` (configuration, environment registry, locations), `jobs` (per-window jobs: replay, R3 + shadow), `run` (job list, scheduler, integrity checks) |
| `xover/session/log.py` | session log, Playback, exact-replay verification |
| `xover/gym.py` | gym-style wrapper over any environment (worker thread plus queues; same lock-step) |
| `bridge/` | Rust crate `xover-bridge` (member of the repository Cargo workspace): `XoverBridge` agent, protocol, tape recorder, binary `xover-r3` built at `<repo>/target/release/xover-r3` |
| `tools/` | `cpu_wrapper.sh` (optional CPU throttle), `regress_v10.sh` (hash regression), tape builders, calibration, `freeze.py`, analysis and figures |
| `configs/` | `study.yaml` (fees, environments, strategies, grids, periods), `windows.json` |
| `runs/calib/` | frozen calibration outputs used by the code (`cal.json`, `frozen.json`, `t6_gbdt_H10.pkl`) |

## 3. Data flows

- **Locations.** `XOVER_ROOT` (package root, default `fase2/xover`), `XOVER_DATA` (market data and caches, default
  `$XOVER_ROOT/cache`), `XOVER_R3_BIN` (bridge binary), `XOVER_CFG_DIR` / `XOVER_REPLAY_DIR` / `XOVER_SIM_CWD` (R3
  inputs), `XOVER_CPU_WRAPPER` (optional command prefix, e.g. `nice -n 19`). Market data is not redistributed.
- **Real tapes:**
  - Path: `tools/build_real_tape.py` -> `$XOVER_DATA/tapes/real/<token>.npz`, about 34 MB per 6 h window.
  - Contents: level diffs labelled by step, validity flags, trades stamped in ms, perp prints and derived L1.
  - Sealing control: `tape/real.py` refuses to open any data at or after 2026-11-08T00:00Z.
- **R3:**
  - `BridgeEnv` writes the window's v1.0 configuration plus the `xbridge` group, with a constant 2 ms latency profile
    (ADR-0009), then launches `xover-r3 sim run` (under `XOVER_CPU_WRAPPER` if set) and serves the socket.
  - When the run ends it reads `manifest.json` (log_hash, economic_hash) and `xover_bridge.json` (fills, counters)
    and compacts the recorded L1 into `light.npz`.
- **Shadow:** `observe` mode with `record: full` produces a complete tape. `tape/sim.read_full` turns it into a
  `MarketTape`, and the replay environments run over it with R1 or R2 rules.
- **Campaign:**
  - `campaign/jobs.py` writes one JSONL file per window and job kind. Each line is an (environment, entry) pair with
    its metrics for every fee schedule; fills are stored separately in `.fills.json.gz`.
  - It is resumable: a job whose output exists is skipped. `campaign/run.py` plans, launches and checks the jobs.
- **Calibration:** `tools/calib_window.py` (per window) -> `tools/calib_fit.py` -> `tools/grid_run.py` (grids in R2)
  -> `tools/freeze.py` -> `runs/calib/frozen.json`.
- **Analysis:** `tools/analyze.py` (confirmatory), `tools/analyze_extra.py` (descriptive/exploratory), `tools/figures.py`.

## 4. Determinism and reproduction

- Replay is deterministic given (tape, rules, seed, spec).
- R3 is deterministic given (configuration, seed, binary), with a log hash per run.
- Each strategy's RNG is derived from (session seed, spec hash).
- The session log stores the action stream with its sha256 (`session/log.py`).
- **v1.0 regression:** `tools/regress_v10.sh` (window 2026-09-26T00Z, seed 101, 10 min) must give
  log_hash 083b9541d0be8007... and economic_hash d3204e8b6f2f6dbb...

## 5. Room for ML/RL

- A single feature pipeline (`FeaturePipeline`, `VECTOR`) serves the strategies, the T6 training and the gym.
- Model artifacts are pinned by sha256 in the strategy parameters (`strategies/ml.py`).
- `XoverGym`: observation = features plus position; action = {flat, long, short}; reward = change in
  mark-to-market in bp of the clip.
- Nothing is trained in this study apart from T6.

## 6. Measured cost (single core, nice 19)

| Operation | Cost |
|---|---|
| R3, 10 min | about 13 s (6 h about 8 min) |
| R3 relay, 15 min | about 22 s, about 9,000 frames, 0.5 s of Python |
| Replay of one strategy, 6 h | about 20 s (T6 about 60 s with the 1 s clock) |
| Real tape | about 25 s |

## 7. Operating notes

- **CPU:** long jobs can be wrapped with `tools/cpu_wrapper.sh` (nice 19, one thread per BLAS/OpenMP/Rayon pool,
  optional concurrency cap `XOVER_SLOTS`) by exporting `XOVER_CPU_WRAPPER`.
- **Data:** read-only outside xover. Sealed: BTCUSDT from 2026-11-08 onwards and all ETHUSDT; `tape/real.py` fails if
  asked to read them.
- **Disk:** the campaign preflight refuses to start above 75 % disk usage. Shadow tapes are deleted after the replay.
