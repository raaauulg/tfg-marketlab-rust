# Strategy studies: source code

Source code of the two strategy studies built on top of MarketLab (the second part of the project). The design
documents, preregistrations and results are in Spanish under [`docs/fase2/`](../docs/fase2/README.md); this
directory holds the code that produced them.

| Directory | Study | Question |
|---|---|---|
| [`xover/`](xover/README.md) | 1. Ranking crossover R1 / R2 / R3 | Do a naive backtest (R1), a backtest with costs, queue and impact (R2) and an agent-based simulation with endogenous impact (R3) rank 17 high-frequency strategies the same way? |
| [`mlfilter/`](mlfilter/README.md) | 2. ML signal filtering | Can a learned filter turn the taker signals of study 1 profitable under realistic fees? Four approaches: meta-labelling, deep sequence models, contextual bandits, typed genetic programming |

Headline results (details in [`docs/fase2/RESULTS.md`](../docs/fase2/RESULTS.md) and
[`docs/fase2/mlfilter/README.md`](../docs/fase2/mlfilter/README.md)):

- Study 1: R2 and R3 rank strategies very similarly (rho = 0.941, H1 confirmed) and R2 is closer to R3 than R1 is
  (H2 confirmed). Own impact barely reorders the ranking (H3 not confirmed) and the strategy chosen in R1 does not
  perform badly in R3 (H4 not confirmed). With real fees no strategy is profitable in any environment.
- Study 2: with VIP9 taker fees no approach beats abstaining. The predictable gross edge is about 1 to 1.4 bp per
  trade against a round-trip cost of 4.6 bp.

## How the pieces fit

```
            strategies (xover SDK)              ML filters (mlfcommon, tracks 0-3)
                    |                                     |  wrap a frozen T3/T4/T5 taker
                    +------------------+------------------+  as the `MLF` strategy
                                       |
                     one observation/action protocol, 100 ms decision grid
                                       |
        +-------------------+----------+-------------+------------------------+
        |                   |                        |                        |
       R1                  R2                       R3                  R3-shadow
  replay, touch       replay, queue,       xover-r3: reference model    R1/R2 rules on the
  fills, no costs     latency, impact      v1.0 + XoverBridge agent,    tape of an R3 run
                                           lock-step over a socket      without own orders
```

- `xover` is a Python package: strategy SDK, feature pipeline, market tapes, the four environments, the campaign
  runner and the ranking statistics.
- `xover/bridge` is a Rust crate of this workspace. It registers one extra agent type, `XoverBridge`, from outside the
  model crates, and builds the `xover-r3` binary: the `marketlab-v11` command plus that agent. A configuration
  without an `XoverBridge` group runs exactly as with `marketlab`.
- `mlfilter` reuses the `xover` SDK and environments unchanged. Its harness (`mlfilter/common`) adds the filter
  interface, the development dataset and the official evaluator; each track adds one family of models.

## Building and testing

```bash
cargo build --release -p xover-bridge                    # -> target/release/xover-r3

cd fase2/xover
python -m venv .venv && .venv/bin/pip install -e . pytest
.venv/bin/python -m pytest -q                            # synthetic tapes only

cd ../mlfilter
.venv/bin/pip install pandas tabulate                    # reusing the xover venv, or see mlfilter/README.md
PYTHONPATH=common:../xover ../xover/.venv/bin/python -m pytest -q common/tests
```

The continuous integration runs the Rust checks on the whole workspace, including the bridge, and the Python tests
of `xover` and of the `mlfilter` harness that need no market data.

## Reproducibility

- **Market data is not redistributed.** The studies used a capture of Binance BTCUSDT spot (100 ms depth diffs,
  trades, snapshots) and the public perpetual aggTrades archive. Without it, the unit tests, the synthetic-tape
  tools and the hash checks run; the aggregate outputs of both studies are in `docs/fase2/datos/` and
  `docs/fase2/mlfilter/*/tablas/`.
- **Sealing.** `xover/tape/real.py` refuses data dated 2026-11-08 or later, kept as a held-out period.
- **Frozen inputs.** The calibration of study 1 (`xover/runs/calib/`) and the evaluated filters of study 2 (each
  track's `official.json`, `FROZEN` and `artifacts/`, and the filter modules they pin by sha256) are byte-identical to
  the ones used in the evaluation. The frozen records keep the absolute paths of the machine where they were
  produced; the loaders remap them to this repository (`XOVER_ROOT`, `MLFILTER_ROOT`) and still verify every hash.
- **Bridge equivalence.** The bridge was originally built against a vendored copy of the 1.1 crates. Here it is
  built against the crates of this workspace, using only their public API. The two builds were checked to agree:
  - the 1.0 regression (26 Sep 00Z, seed 101, 600 s) gives `log_hash 083b9541…` and `economic_hash d3204e8b…`;
  - relay runs of 30 min with a market maker (M1, own resting orders) and a taker (T4) give identical `log_hash`,
    `economic_hash` and fills;
  - the observe-mode (R3-shadow) tape is byte-identical.

  The per-window configurations must use the public behaviour-sidecar schema (`schema: marketlab-behaviours/1`, as
  in `configs/c99h1/`).

## Configuration

Both packages locate code, data and binaries through environment variables with repository-relative defaults.
The full tables are in [`xover/README.md`](xover/README.md#setup-and-running) and
[`mlfilter/README.md`](mlfilter/README.md#environment-variables). The most common ones:

| Variable | Default |
|---|---|
| `XOVER_DATA` | `fase2/xover/cache` (market tapes, per-window configs, replay feeds) |
| `XOVER_R3_BIN` | `target/release/xover-r3` |
| `XOVER_CPU_WRAPPER`, `MLF_CPU_WRAPPER` | none (for example `nice -n 19`) |
| `MLFILTER_ROOT`, `XOVER_ROOT` | `fase2/mlfilter`, `fase2/xover` |
