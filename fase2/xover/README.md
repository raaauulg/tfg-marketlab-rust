# xover: ranking crossover study (study 1)

Do high-frequency strategies rank the same way in a naive backtest, in a backtest with modelled costs, and in an
agent-based market simulation with endogenous impact? `xover` is the code of that study: one strategy SDK, several
execution environments, a campaign runner and the ranking analysis.

## Environments

| Env | What it is |
|---|---|
| R1 | Replay of a real 6 h BTCUSDT tape; market orders fill at the visible touch, passive orders fill when a print touches the price; no latency, no impact |
| R2 | Replay with modelled costs: book walking, queue-position model for passive fills, fixed 2 ms latency, depletion of consumed levels and a calibrated transient square-root own-impact propagator (R2lo / R2hi: impact x0.7 / x1.3) |
| R3 | Agent-based simulation: the reference model v1.0 (C99H1), run by `xover-r3` (the `marketlab-v11` command plus the Rust `XoverBridge` agent of `bridge/`) and driven in lock-step; the strategy trades inside the simulated market, which reacts to it |
| R3-shadow (R3sh1 / R3sh2) | The same R3 run with the bridge observing only (no orders); its full tape is replayed with R1 / R2 rules. It separates market fidelity from the market's response to own orders |

All environments share the same SDK, observation/action protocol (`docs/fase2/PROTOCOL.md`), feature pipeline,
end-of-window liquidation and perp-leg emulator, so differences come only from the declared environment rules.
The decomposition R3 - R1 = (R2 - R1) + (R3sh2 - R2) + (R3 - R3sh2) is exact per strategy and window.

## Strategies (`xover/strategies/`)

- **M1-M5** market makers: touch quoting, GLFT inventory model, GLFT with L1 imbalance (M3a/M3b), with perp lead-lag
  (M4), ladder (M5); `M2fa` is a fee-aware exploratory variant.
- **T1-T7** takers: flow-less mean reversion (T1a/T1b), VPIN-filtered momentum (T2), order-flow imbalance (T3),
  perp-to-spot lead-lag (T4), L1 imbalance (T5), gradient-boosted trees (T6, frozen artifact), queue depletion
  negative control (T7).
- **P0-P2** spot/perp two-leg strategies: perp clock control (P0), hedged market makers (P1a/P1b), basis reversion (P2).
- **A0-A2** anchors: no trade, random taker, buy and hold. `PING` is a divergence probe; **E1-E5** are execution
  algorithms (TWAP, POV, Almgren-Chriss, imbalance-aware TWAP, all at once) ranked separately.

Fees are applied in accounting only (four schedules in `configs/study.yaml`); strategies are fee-blind.

## Analysis (`xover/analysis/`)

Ranking concordance between environments (Spearman, Kendall tau-b, RBO, inversions), day-block bootstrap,
split-half reliability and noise ceilings, and the confirmatory hypotheses with Holm control:

- H1: rho(R2, R3) > 0.5;
- H2: R2 is closer to R3 than R1 is, rho(R2, R3) - rho(R1, R3) > 0;
- H3: own impact reorders the ranking, rho(R3sh2, R3) < 0.9 with a relevant per-strategy effect;
- H4: the strategy picked by R1 performs poorly in R3.

Published outcome (83 evaluation windows, 17 headline strategies): H1 and H2 confirmed, H3 and H4 not confirmed. See
`docs/fase2/RESULTS.md`.

## Layout

| Path | Role |
|---|---|
| `xover/sdk/` | strategy SDK: types, base class, host, registry |
| `xover/features/` | shared feature pipeline (100 ms bar clock) |
| `xover/tape/` | `MarketTape`, real-data tape builder (sealing control), bridge tape reader, synthetic tapes |
| `xover/env/` | environments (`replay`, `bridge`), execution rules and impact models, perp emulator |
| `xover/strategies/` | M, T, P, A, E strategies |
| `xover/calib/` | R2 impact fit, feature extraction, T6 training |
| `xover/analysis/` | per-run metrics, ranking statistics, fine-scale statistics |
| `xover/campaign/` | study configuration, per-window jobs, campaign runner |
| `xover/session/`, `xover/gym.py` | exact-replay session log; gym wrapper |
| `bridge/` | Rust bridge crate (workspace member) producing `xover-r3` |
| `configs/` | `study.yaml` (study configuration), `windows.json` (calibration / pilot / evaluation windows) |
| `runs/calib/` | frozen calibration outputs (`cal.json`, `frozen.json`, `t6_gbdt_H10.pkl`); other `runs/*` are generated and git-ignored |
| `tools/` | calibration, pilot, dry run, analysis, figures, `regress_v10.sh`, `cpu_wrapper.sh` |
| `tests/` | unit and integration tests on synthetic tapes |
| `ARCHITECTURE.md` | architecture and data flows |

## Setup and running

Python >= 3.12 with `numpy pyarrow pyyaml scipy scikit-learn sortedcontainers` (plus `matplotlib` and `adjustText` for
figures). Run everything from this directory with `PYTHONPATH=.` (or `pip install -e .`).

```bash
PYTHONPATH=. python -m pytest -q                 # tests (synthetic tapes; no market data needed)
cargo build --release                            # from the repository root: builds <repo>/target/release/xover-r3
tools/regress_v10.sh                             # v1.0 hash regression of the bridge binary (needs the v1.0 configs)

python tools/build_real_tape.py cache/tapes/real 20261015T06Z      # real tapes (needs the capture)
python -m xover.campaign.run plan                # evaluation job list
python -m xover.campaign.run preflight           # frozen calibration, binary, tapes, disk
python -m xover.campaign.run launch --par 8      # resumable; outputs in runs/eval/
python tools/analyze.py                          # confirmatory analysis -> runs/eval/analysis.json
python tools/analyze_extra.py && python tools/figures.py
```

The calibration chain is `tools/calib_window.py` -> `tools/calib_fit.py` -> `tools/grid_run.py` -> `tools/freeze.py`.

Environment variables (all optional):

| Variable | Meaning (default) |
|---|---|
| `XOVER_ROOT` | package root with `configs/`, `runs/` (`fase2/xover`) |
| `XOVER_DATA` | market tapes and caches (`$XOVER_ROOT/cache`); real tapes in `$XOVER_DATA/tapes/real` |
| `XOVER_SPOT_VIEW`, `XOVER_PERP_DIRS` | spot capture directory and perp aggTrades directories (under `$XOVER_DATA`) |
| `XOVER_R3_BIN` | bridge binary (`<repo>/target/release/xover-r3`) |
| `XOVER_CFG_DIR` | per-window v1.0 configs `cfg_<window>.yaml` + `.ext.yaml` in the public format, `schema: marketlab-behaviours/1` (`$XOVER_DATA/configs`; format as in `configs/c99h1/`) |
| `XOVER_REPLAY_DIR` | reference perp feed for the simulator (`$XOVER_DATA/replay`) |
| `XOVER_SIM_CWD` | working directory of the simulator process (repository root) |
| `XOVER_CPU_WRAPPER` | command prefix to throttle jobs, e.g. `nice -n 19` or `tools/cpu_wrapper.sh` (none) |
| `XOVER_PYTHON`, `XOVER_FROZEN_MD` | interpreter for campaign jobs; file that must contain the sha256 of `frozen.json` |

## Data

Market data is not redistributed. The study used a Binance BTCUSDT spot capture (100 ms depth diffs, trades,
snapshots) and the public perpetual aggTrades archive for 16 Oct - 7 Nov 2026 (83 evaluation windows of 6 h) plus
calibration and pilot periods. `xover/tape/real.py` contains a **sealing control**: data dated 2026-11-08 or later is
held out and the reader raises if asked to open it. Without market data, the tests and the synthetic-tape tools run;
the aggregate results of the study are in `docs/fase2/datos/`.

## Frozen files

`runs/calib/cal.json`, `frozen.json` and `t6_gbdt_H10.pkl` are the frozen calibration outputs used by the code. The
sha256 of `frozen.json` is recorded in `docs/fase2/prereg/FROZEN.md`, and the T6 artifact is pinned by hash in the
T6 strategy parameters. Do not regenerate them.

## Documentation

Design, preregistration and results are in Spanish under `docs/fase2/`: `PREREG.md`, `PROTOCOL.md`,
`ARCHITECTURE.md`, `RESULTS.md`, `adr/` and `investigacion/`.
