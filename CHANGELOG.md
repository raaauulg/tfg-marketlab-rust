# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-11-07

First stable release. The reference model C99H1 is frozen with every parameter unchanged
([docs/MODEL-CARD.md](docs/MODEL-CARD.md)).

### Added
- `docs/MODEL-CARD.md`: model card of the reference model (identity, reference hashes, domain of validity, what it
  can and cannot be used for).
- `docs/CALIBRATION.md`: the pre-registered formal calibration of the reference model, its results and references.
- `configs/c99h1/c99h1-20260921T12Z.yaml`: the reference model on its real reference window (21 September 2026, 12Z),
  with the perpetual file and the intensity file pinned by sha256; reproduces the published reference hashes.
- `scripts/make_intensity.py`: builds the intensity-coupling file of a replay window from aggTrades zips.
- `scripts/figures/`: scripts that generate the README figures and diagrams (`docs/assets/`).

### Changed
- Licence: the code is now under the PolyForm Noncommercial License 1.0.0 and the documentation and figures under
  CC BY-NC 4.0 (previously MIT OR Apache-2.0). Commercial licensing is available on request.
- README rewritten (English and Spanish); the performance comparison with the Python prototype now quotes the
  same-machine measurement (about 36x on the reference model) instead of a figure that mixed two set-ups.
- `marketlab sim run`: `--seed`, `--duration`, `--mode` and `--speed` are now optional and default to the `run`
  section of the YAML (they used to default to 42, 6h, fast and 1.0 and silently override it). Given options
  still override. The effective values are printed when the run starts. A run without these flags can therefore
  differ from one with the previous version.
- `marketlab-host` re-exports `RunMode` and `parse_duration_ns`.
- The missing replay-file error suggests `--replay-dir data/synthetic-perp`.
- Build-time `MARKETLAB_GIT_COMMIT`, `MARKETLAB_GIT_DIRTY` and `MARKETLAB_RUSTC_VERSION` are honoured.
- `sim dump-agents` ends quietly on a closed pipe.
- `marketlab_core::prof` and `marketlab_core::fxhash` are hidden from the documentation.
- Documentation: accurate description of the bundled model inputs, host/dashboard readiness, determinism scope
  (platform libm), output file names kept for format compatibility.

## [0.1.0] - 2026-11-05

First public release of the Rust workspace.

### Added
- `marketlab-core`: integer-tick price-time matching engine (limit, market, stop, stop-limit, IOC/FOK,
  post-only, self-trade prevention, amend), simulated exchange with accounts and maker/taker fees,
  deterministic discrete-event kernel with per-agent latency, L1/L2/trade subscriptions, event log with
  SHA-256 `log_hash`, per-entity RNG streams, slice-wise stepping (`Kernel::run`) and external order
  injection (`Kernel::schedule_external`).
- `marketlab-config`: strict YAML reader with exact decimal conversions and path-qualified errors.
- `marketlab-agents`, `marketlab-agents-mm`, `marketlab-agents-resting`: built-in agents
  (ZeroIntelligenceAgent, NoiseTrader, Fundamentalist, Chartist, MarketMaker, RestingPopulation,
  event_taker) and the fundamental-value processes (`ou`, `gbm_jumps`, `sv_jumps`, `replay`).
- `marketlab-host`: simulation host with `AgentBuilder` / `AgentRegistry` for custom agent types, the
  behaviour sidecar (`marketlab-behaviours/1`), the run loop and the run-directory writers (parquet event
  log, trades, market samples, balances, manifest with log and economic hashes).
- `marketlab-c99h1`: behaviours of the C99H1 reference model.
- `marketlab-cli`: the `marketlab` command (`sim run`, `sim dump-agents`).
- `examples/custom-agent`: tutorial crate that adds an agent type without touching the core.
- Configurations (`configs/sim`, `configs/c99h1`), a synthetic perpetual-futures data set, a download
  script for Binance public aggTrades, recorded traces and golden cases used by the tests.
- Documentation: README, architecture, extending, configuration, reference-model and performance guides.
