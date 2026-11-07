# Performance

MarketLab is single-threaded per simulation: one run uses one core, and independent runs (seeds, configurations)
parallelise trivially across processes. Speed is reported as a *speed factor*: simulated time divided by wall
time, printed at the end of `marketlab sim run` and stored in `manifest.json` (`speed_factor`).

## Measurements

Binary built with `cargo build --release` (`opt-level = 3`, thin LTO), seed 1. Machine: Intel Xeon Platinum 8581C
@ 2.10 GHz, one core per run, `nice 19`. Two series were measured: on 7 November 2026 on a lightly loaded host, and
earlier on the same kind of host while it was loaded (load average about 8 on 12 vCPU; each configuration twice).

| Configuration | Simulated time | Event log | Events | Lightly loaded | Loaded host (run 1 / run 2) |
|---|---|---|---:|---:|---|
| `configs/sim/default.yaml` (235 agents) | 2 min | parquet | 948,946 | 214.5x / 225.8x | 177.2x / 177.6x |
| `configs/sim/heavy-synthetic.yaml` | 2 min | parquet | 4,082,391 | 40.5x | 28.4x / 30.1x |
| `configs/c99h1/c99h1.yaml` (365 agents, synthetic perpetual) | 10 min | parquet | 57,293,809 | 17.3x | 14.5x / 11.7x (348 MB of event parquet) |
| `configs/c99h1/c99h1.yaml` (same) | 10 min | hash-only | 57,293,809 | 27.4x | 17.4x / 17.2x |
| `configs/c99h1/c99h1-20260921T12Z.yaml` (real perpetual) | 10 min | hash-only | 60,447,785 | 25.1x / 25.5x | — |
| same | 1 h | hash-only | 302,621,958 | 30.1x | — |

Over the 8 real six-hour windows (hash-only, with extra observation outputs, loaded host) an earlier measurement
gave 34.9x real time on average and 1.86 million events per second; the windows differ a lot in activity (22.6x on
the most active one, 21 September 12Z, up to 55.2x).

**Comparison with the Python research prototype** (not part of this repository). Measured on the same machine, on
the same reference window (21 September 12Z, 10 simulated minutes) and with the full event log on both sides (Rust
also wrote one extra observation file), the reference model ran at 14.3 to 15.1x real time in Rust and 0.41x in
Python: **about 36 times faster**. On the synthetic benchmark configurations of the development repository the
ratio was 14 to 24 (default configuration about 17x and heavy configuration about 14x, both before later
optimisations; a high-activity stress configuration about 24x, after them). An earlier version of this page quoted
an 85-fold difference; that figure divided the hash-only Rust average over all eight windows, most of them quieter
than 21 September 12Z, by the full-log Python run on the most active window, and is withdrawn.

Notes for reading these figures:

- The reference model is much heavier than the default population: 57 million events in 10 simulated minutes
  (about 95,000 events per simulated second) against about 8,000 for the default configuration.
- Absolute numbers depend on the CPU, on host load and on the event-log mode. Treat them as orders of magnitude,
  not as a benchmark suite. A criterion-based benchmark set is on the roadmap.

## Reproducing the numbers

```sh
cargo build --release
./target/release/marketlab sim run --config configs/sim/default.yaml --duration 2m --seed 1 --out runs
./target/release/marketlab sim run --config configs/c99h1/c99h1.yaml --replay-dir data/synthetic-perp \
    --duration 10m --seed 1 --out runs --event-log hash-only
```

Run on an otherwise idle machine and repeat a few times; the speed factor line is the last line of output.

## Where the time goes

Profiling with the full event log (on a high-activity stress configuration of the development repository, before
the optimisations of November 2026) showed:

| Share | Component |
|---:|---|
| about 47 % | event log: parquet encoding 21 %, serialisation to canonical JSON 10 %, SHA-256 8 % |
| about 19 % | market-data fan-out to subscribers |
| rest | matching, accounts, agent logic, latency sampling |

The event log is therefore the single largest cost, which is why it can be reduced.

## Event-log modes

`--event-log` selects what is kept of the log:

| Mode | Writes `events-*.parquet` | Computes `log_hash` | Typical use |
|---|---|---|---|
| `parquet` (default) | yes | yes | analysis of individual events, full audit |
| `hash-only` | no | yes | long runs and sweeps where you only need `trades.parquet`, samples and the determinism check |
| `none` | no | no (counts events only) | maximum speed |

With `hash-only` the hash is identical to the one of a `parquet` run of the same configuration and seed (checked
on a 10 s reference-model run), and the manifest records `"event_log": "hash-only"`. With `hash-only` the reference model on the synthetic
perpetual ran at 17x against 12 to 15x with the full log on the loaded host, and at 27x against 17x on the lightly
loaded one (table above).

Other options that cost time and disk: `--l1-change-log` and `--depth-samples` add observation files;
`--mode realtime` paces the one-second sampling loop against the wall clock (`--speed` is the pacing factor) and
is for interactive use, not for speed.

## Tips

- Use `cargo build --release`; debug builds are much slower.
- Prefer `--event-log hash-only` for parameter sweeps; keep the default when you need `events-*.parquet`.
- Run several seeds as separate processes.
- Shorter `--duration` for experiments: without `--duration` the run lasts `run.duration` of the YAML (`6h` in the bundled configurations).
