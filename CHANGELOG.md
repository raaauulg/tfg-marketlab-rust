# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `docs/fase2/`: documentation of the second part (in Spanish), with no code changes. Study 1, the pre-registered
  crossover of strategy rankings between R1, R2 and R3 (protocol, ADRs, pre-registration, results, 11 figures, tables
  and aggregated data); study 2, ML filtering of the microstructure signals (`docs/fase2/mlfilter/`: common harness,
  and for each of four approaches its literature, design, frozen pre-registration, results and official tables).
- README (English and Spanish): a section on the strategy studies.
- `docs/fase2/analisis-adicionales/` (in Spanish): three exploratory analyses run after the pre-registrations
  (split-half reliability of the study 1 rankings, response of the reference model to the size of an own order,
  trivial baselines for study 2), each with its frozen protocol, programs and result tables. No raw outputs.
- `fase2/`: source code of the two strategy studies, documented in English.
  - `fase2/xover/`: study 1 (strategy SDK, environments R1, R2, R3 and R3-shadow, strategies, campaign runner,
    ranking statistics, tests on synthetic tapes) and the frozen calibration it used.
  - `fase2/xover/bridge/`: the R3 bridge crate, now a workspace member. It builds `xover-r3` (the `marketlab-v11`
    command plus the `XoverBridge` agent) against the public API of the workspace crates. It reproduces the 1.0
    regression hashes and the relay and shadow outputs of the build used in the study.
  - `fase2/mlfilter/`: study 2 (filter harness and official evaluator, four approaches, frozen filters and
    artifacts, GPU job scripts).
  - Machine-specific paths are replaced by environment variables with repository-relative defaults; frozen records
    and hash-pinned files are byte-identical to the evaluated ones. No market data is included.
- CI: a Python job runs the tests of both studies that need no market data.

### Fixed
- Documentation errata, with no change to any result, verdict, pre-registration or released file of 1.0.0 / 1.0.1:
  passive fill rates per entry in the ML filtering summary; which incumbents lose under each fee table (T2 does not
  trade in R3; M1 in R1 and M3a in R3 are positive with LP rebate); the window basis of the R3-tiny example; T4 in the
  latency-grid reading; a note on the sign convention of prediction D2; the number of calibration parameters on a
  range boundary (5); the sign label of `base_ticks`; the model card section cited by `passthrough.csv` (3.4).

## [1.0.1] - 2026-11-11

Adds the **experimental** model 1.1 (candidate V2c) next to the reference model. **1.0 (C99H1) remains the reference
model and is unchanged**: every 1.0 crate is byte-identical to 1.0.0 and reproduces the 1.0 reference hashes. **1.1 is
not validated** and does not replace 1.0 ([docs/MODEL-CARD-v1.1.md](docs/MODEL-CARD-v1.1.md)).

The release number is that of the software, not of the model: 1.0.1 leaves the reference model 1.0 unchanged and adds
the experimental model 1.1 (crate `marketlab-v11`, version 1.1.0) and its documents.

### Added
- `crates/marketlab-v11` and the `marketlab-v11` binary (the `marketlab` command plus the 1.1 agent types, registered
  outside the core): `V11HftArb`, the latency-arbitrage takers of the 1.1 model; `V11Control` (three control
  strategies) and `V11Probe` (own-order probes), the measurement agents of its evaluation; `V11InfTaker` and `V11FarLp`,
  mechanisms of rejected candidates, kept for reproducibility. Without these types in a configuration the binary
  reproduces 1.0 bit for bit. Regression tests in `crates/marketlab-v11/tests/regression.rs`.
- `experimental/v11/`: the 1.1 configuration of the 8 reference windows (each = the 1.0 configuration of the window plus
  the V2c block, with this repository's input paths and the window's intensity file pinned by sha256) and on the
  bundled synthetic perpetual.
- `release/v1.1/`: the conversion script `apply_v2c.py` of the study, the sha256 of the frozen package and of its
  build, and the provenance and reproduction checks (`BUILD.txt`).
- `docs/MODEL-CARD-v1.1.md`: model card of 1.1, marked experimental.
- `docs/VALIDATION-v1.0-6H.md`: the pre-registered six-hour test of 1.0 on 180 windows of 21 September – 7 November
  2026. Its pre-registered domain of validity is **not confirmed** out of sample (claims A1 and A4 fail; A8 holds by
  one window).
- `docs/VALIDATION-v1.1-6H.md`: the same test of 1.1, paired with 1.0: better pass-through, but **A8 fails** (3 of 83
  out-of-sample windows above 5 bp, up to 16.2 bp); paired summary "mixed".
- `docs/COMPARISON-v1.0-v1.1.md`: D, J, C2ST, the official windows and the six-hour judgements side by side.
- `docs/CRITERIA-REVIEW.md`: audit of the validation criteria (defects of the criteria against genuine model
  errors), the criteria v2, a post-hoc re-reading (not a validation) and the pre-registered sealed holdout of 8–30
  November 2026 (frozen in commit `cdaf825`, sha256 `7cd54247…43c4bb`), whose result is pending.

### Changed
- README (English and Spanish): a status table of the two models; the reference model is described as documented,
  not as validated; roadmap updated.
- `docs/MODEL-CARD.md`: a pointer to the new evidence at the top; the card itself is unchanged.
- `CITATION.cff`: version 1.0.1.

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
