# MarketLab

**A deterministic market microstructure laboratory in Rust: a Binance-spot-like exchange populated by
heterogeneous agents that generate prices endogenously, with a plug-in interface for your own agents.**

[![CI](https://github.com/OWNER/marketlab/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/marketlab/actions/workflows/ci.yml)
[![License: MIT OR Apache-2.0](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](#license)
[![MSRV](https://img.shields.io/badge/rustc-1.88%2B-orange.svg)](Cargo.toml)

[Architecture](docs/ARCHITECTURE.md) | [Write an agent](docs/EXTENDING.md) | [Configuration](docs/CONFIGURATION.md) |
[Reference model](docs/MODEL-C99H1.md) | [Performance](docs/PERFORMANCE.md) | [Changelog](CHANGELOG.md) |
[Versión en español](README.es.md)

> [!WARNING]
> **Research software, version 0.1.0.** The Rust API and the configuration format may change before 1.0. The
> simulator is a laboratory, not a market predictor: its output is simulated, the calibrated reference model is a
> starting point for experiments, and nothing here is financial advice.

## What it is

MarketLab simulates one spot market. An integer-tick matching engine, accounts, fees and per-agent network latency
run inside a deterministic discrete-event kernel; a population of zero-intelligence traders, noise traders,
fundamentalists, chartists, market makers and more trades on it, and the price, spread, depth and volume emerge
from their interaction. It is the engine of the author's bachelor thesis (TFG, Universidad de León, Raúl Gómez Amat)
on market microstructure. A Python implementation was the research prototype (not part of this repository); this
workspace is the validated, much faster engine (roughly 85x faster on the reference model).

Key properties:

- **Integer everywhere.** Prices are integer ticks, quantities integer lots, time integer nanoseconds. No float is
  stored in the engine, exchange, kernel state, event log or accounts.
- **Deterministic.** The same configuration, seed and build give the same event-log hash, bit for bit. Every agent
  draws from its own `SHA-256`-derived random stream, so adding an agent never changes the others.
- **Binance-spot-like semantics.** Limit, market, stop and stop-limit orders, IOC/FOK, post-only, self-trade
  prevention modes, amend, maker/taker fees and the symbol filters of `exchangeInfo`.
- **Realistic frictions.** Per-agent inbound/outbound latency distributions, L1 conflation, L2 and trade
  subscriptions.
- **Extensible without touching the core.** New agent types are registered from your own crate; see
  [Write your own agent](#write-your-own-agent).
- **Observable.** Every run writes the full event log, the trade tape, one-second market samples, final balances and
  a manifest with the log and economic hashes.

**Use it** for microstructure research, studying how strategies behave in a market that reacts to them, and
teaching. **Do not use it** for live trading, for queue-exact replay of historical order books, or for anything that
needs real-money guarantees.

## Quickstart

You need a Rust toolchain (1.88 or newer, see [rustup.rs](https://rustup.rs)). Nothing else: the repository ships
its configurations and a synthetic data set.

```sh
git clone https://github.com/OWNER/marketlab && cd marketlab
cargo build --release
```

Run the default population (235 agents) for 30 simulated seconds:

```text
$ ./target/release/marketlab sim run --config configs/sim/default.yaml --duration 30s --seed 1 --out runs
effective options: seed 1 (--seed), duration 30000000000 ns (--duration), mode fast (run.mode of the YAML)
run directory: runs/20261106T003604044834-1-bbde6e37
speed factor: 180.0x (simulated time / wall time)
```

The run directory holds the results (the event log is split in files of 10,000 events, 23 here):

```text
$ ls -1 runs/*/
balance_violations.jsonl
events-00001.parquet
events-00002.parquet
...
events-00023.parquet
final_balances.parquet
manifest.json
market_samples.parquet
trades.parquet
$ grep -E '"(log_hash|economic_hash|event_count)"' runs/*/manifest.json
  "economic_hash": "0ca0919128bba83f23c7fb59d4dc8dd38875e894a35c48b614a2a368dc008881",
  "event_count": 229506,
  "log_hash": "13cca49950a22ce2c25843853aa2ff0f70fa0e55868cde23b1af799cc12da115",
```

`--seed`, `--duration` and `--mode` are optional: when omitted, `sim run` takes `run.seed`, `run.duration` and
`run.mode` of the YAML and prints the effective values first. The reference-model YAML has `duration: 6h`, but
the bundled synthetic perpetual covers only one hour of its window, so pass `--duration 1h` or less with it.

Run it again with the same seed and `log_hash` is identical; change `--seed` and it changes. (The hashes above were
produced on x86-64 Linux with this repository's `Cargo.lock`; see [Determinism](#determinism).)

Now the **C99H1 reference model** (365 agents, driven by a perpetual-futures feed), on the bundled synthetic
perpetual, for 10 simulated seconds:

```text
$ ./target/release/marketlab sim run --config configs/c99h1/c99h1.yaml \
      --replay-dir data/synthetic-perp --duration 10s --seed 1 --out runs
effective options: seed 1 (--seed), duration 10000000000 ns (--duration), mode fast (run.mode of the YAML)
run directory: runs/20261106T003604782399-1-99067bc3
speed factor: 11.3x (simulated time / wall time)
```

That run has 999,528 events (`log_hash` `c0247200...c9320e`). Add `--event-log hash-only` to keep the hash but skip
the event files, which is faster (see [Performance](#performance)). `marketlab sim run --help` lists all options;
the output files are described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#outputs). Parquet files open with
pandas, polars, DuckDB or any Arrow reader; prices are in ticks and quantities in lots (0.01 USDT and 0.00001 BTC
for the bundled BTCUSDT symbol file).

## Write your own agent

The point of the repository: write an agent in your own crate, register it, and run it inside the same market as
the reference population, without modifying any core crate. The complete, tested tutorial is
[`examples/custom-agent`](examples/custom-agent) (a background liquidity provider); the steps are in
[docs/EXTENDING.md](docs/EXTENDING.md). An agent implements `AgentLogic`; the kernel calls its callbacks
(`on_start`, `on_timer`, `on_l1`, `on_trade`, `on_execution_report`, ...) and the agent answers with actions
through `Ctx`:

```rust
impl marketlab_core::kernel::AgentLogic for BackgroundQuoter {
    fn on_start(&mut self, _t: i64, ctx: &mut Ctx) {
        let mut sub = Subscribe::new(ctx.symbol.clone(), MarketDataKind::L1, None).price_changes_only();
        if self.p.l1_min_interval_ms > 0 {
            sub = sub.with_min_interval_ms(self.p.l1_min_interval_ms);
        }
        ctx.subscribe(sub);
        let d = self.next_delay_ns();
        ctx.set_timer(self.timer.clone(), d);
        // ...
    }
```

A builder connects the type name used in the YAML to the agent, and one line registers it:

```rust
pub fn register(registry: &mut AgentRegistry) -> Result<()> {
    registry.register(TYPE_NAME, Box::new(BackgroundQuoterBuilder::default()))
}
```

```rust
fn main() -> anyhow::Result<()> {
    let mut registry = marketlab_host::AgentRegistry::new();
    marketlab_example_custom_agent::register(&mut registry)?;
    marketlab_host::cli::main_with(registry)
}
```

The YAML only needs a group with your type name and your `params`
([`configs/examples/custom-agent.yaml`](configs/examples/custom-agent.yaml) is the default population plus one such
group). Run it with the binary that registers the type and test it like any Rust crate:

```sh
cargo run --release -p marketlab-example-custom-agent -- \
    sim run --config configs/examples/custom-agent.yaml --duration 20s --seed 1 --out runs
cargo test -p marketlab-example-custom-agent     # includes pinned-hash regression tests
```

To change how the agents of an existing built-in group decide, without defining a new type, use a behaviour
sidecar (`<config>.ext.yaml`, schema `marketlab-behaviours/1`); the reference model does exactly that.

## Architecture in brief

```mermaid
flowchart BT
    core["marketlab-core<br/>engine, exchange, kernel"]
    config["marketlab-config<br/>YAML reader"]
    agents["marketlab-agents / -mm / -resting<br/>built-in agents"]
    host["marketlab-host<br/>registry, run loop, outputs"]
    c99["marketlab-c99h1<br/>reference-model behaviours"]
    cli["marketlab-cli<br/>marketlab binary"]
    ex["your crate<br/>custom agents"]
    agents --> core
    agents --> config
    host --> agents
    host --> core
    host --> config
    c99 --> host
    cli --> c99
    ex --> host
```

```mermaid
sequenceDiagram
    participant A as Agent
    participant Q as Event queue
    participant X as Exchange
    A->>Q: submit / cancel (actions)
    Q->>X: delivered after inbound latency
    X->>X: match, settle, charge fees
    X->>Q: reports and market data
    Q->>A: delivered after outbound latency
```

Agents never touch the exchange: every action is a message with a latency, and the whole run is a pure function of
the configuration and the seed. Details, crate responsibilities, the event log and the hashes are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## The reference model C99H1

C99H1 is a 365-agent population (zero-intelligence and noise traders, tape-following takers,
relocating market makers, fundamentalists, a reactive splitter and an event taker) calibrated in the research
prototype to reproduce the microstructure of a perpetual-driven BTCUSDT spot market. How the Rust engine compares
with the prototype ([details](docs/MODEL-C99H1.md)):

| Level | Result |
|---|---|
| Matching engine and exchange | 17,384 recorded exchange calls replayed: 0 discrepancies; 25/25 golden cases |
| Kernel | event-log hash identical to the prototype on recorded traces |
| Agents | callback-by-callback replay of scripted draws (over a million callbacks for the reference behaviours): identical |
| Configurations | all 400 prototype YAML files resolve to identical parameters |
| Full runs (statistical, 8 real 6 h windows x 3 seed sets) | price discovery beta(1 s) 0.443 [0.428, 0.455]; quoter gain 0.560 [0.540, 0.583]; impact curve 7/7; stylised facts 18/21 with the same failing set as the prototype; per-window checks 158/160 and 14/16 ("partial pass") |

Full runs are statistically, not bitwise, equivalent to the prototype (different random-number generator).
**The bundled perpetual and intensity files are synthetic**, so bundled runs illustrate the mechanics, not the
calibrated statistics; those need real perpetual data (next section).

## Data

`data/synthetic-perp/` is a **100 % synthetic** file with the shape of a Binance USD-M futures `aggTrades` daily
zip (no market data is included or redistributed). To drive the replay fundamental with real data you provide the
daily zips yourself:

- **Format.** `<SYMBOL>-aggTrades-YYYY-MM-DD.zip`, one CSV with the header
  `agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker`, as published in the
  Binance public data archive.
- **Where.** `data/replay/binance-um-aggtrades/` (git-ignored), or any directory given by `--replay-dir` or
  `MARKETLAB_REPLAY_DIR`.
- **Download.** [`scripts/download_aggtrades.sh`](scripts/download_aggtrades.sh) fetches days from the public
  archive and verifies the published checksum, then prints the `sha256` of each file:
  `scripts/download_aggtrades.sh -s BTCUSDT 2026-09-21`. It needs network access and is not run by the tests.
- **Configure.** In the `fundamental.replay` block set `window_start`, the file `name`s and their pinned `sha256`
  (a file whose digest differs is refused), and `base_ticks` (the offset of the perpetual relative to the spot
  start price). See [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

Binance data is subject to Binance's terms of use; check them before redistributing anything.

The model inputs under `configs/c99h1/inputs` and `configs/sim/inputs` are statistics derived from Binance spot
L2 captures of BTCUSDT (30 to 34 capture windows), not raw market data. They contain no prices and no timestamps:

- `aggressor_sizes*.json`, `fill_sizes_p60.json`, `large_event_sizes.json`, `offset_bps.json`: aggregate quantile
  grids (plus event counts per window) of order sizes and price offsets.
- `event_inputs.json.gz` and `resting_inputs.json.gz`: bucketed means, quantile grids and counts of queue changes
  at the best price, **and** per-event observations of resting-order size, duration and censoring flag (about
  250,000 triples), which are samples rather than aggregates. `resting_inputs.json.gz` also carries run
  metadata and diagnostics.
- `intensity.json`: synthetic, generated from the bundled synthetic file.

Redistribution of these derived inputs is subject to the repository owner's review of Binance's terms.

## Performance

Single core of an Intel Xeon Platinum 8581C @ 2.1 GHz on a shared, loaded host, seed 1, synthetic perpetual
(speed factor = simulated time / wall time; [method and caveats](docs/PERFORMANCE.md)):

| Configuration | Simulated | Event log | Events | Speed factor |
|---|---|---|---:|---|
| `default.yaml` (235 agents) | 2 min | parquet | 948,946 | about 177x |
| `heavy-synthetic.yaml` | 2 min | parquet | 4,082,391 | 28 to 30x |
| `c99h1.yaml` (365 agents) | 10 min | parquet | 57,293,809 | 12 to 15x |
| `c99h1.yaml` | 10 min | hash-only | 57,293,809 | about 17x |

On a quieter host the reference model ran at 34.9x real time over 8 six-hour windows (1.86 M events/s), against
about 0.41x for the Python prototype. The event log is the largest cost (about 47 %), hence `--event-log hash-only`.

## Determinism

Same configuration + seed + `Cargo.lock` + build gives the same `log_hash` and `economic_hash`, bit for bit,
checked by exact-hash regression tests. No wall clock is read inside a simulation and all randomness comes from
per-entity streams. The guarantee is stated for the same compiler, CPU architecture family and C library: floating-point
sampling and the market maker's quoting formulas call transcendental functions from the platform libm, so
bit-identity holds for the same platform and toolchain; cross-platform identity is not claimed. Both hashes are recorded in `manifest.json`.

## Project status and relation to the thesis

This is the engine of a bachelor thesis in progress; the Python research prototype it was validated against is
not part of this repository. Expect rough edges. What is solid: the engine, exchange and kernel (checked
exactly against recorded prototype traces), the configuration reader, and the reference model's statistics (see
above). What is not: APIs are unstable, only one symbol file (BTCUSDT) is bundled, and there is no published crate yet.

## Roadmap

Not implemented yet:

- **Live dashboard** with a continuous simulation and buttons to inject events (sweeps, giant orders). The
  building blocks exist: the engine is a library, `Kernel::run(until_ns)` steps the simulation and
  `Kernel::schedule_external` queues actions on behalf of a hosted agent (the injection itself is not logged). Still
  missing: a host-level stepping API (building a configured population is private to the runner today), and live
  outputs, since trades, samples, balances and the manifest are finalised at the end of the run and only completed
  event chunks are readable while it runs.
- Checkpoint / serialisation of simulation state, Python bindings, more reference models, criterion benchmarks.

## Contributing

Issues and pull requests are welcome; read [CONTRIBUTING.md](CONTRIBUTING.md) first (build, test, the determinism
rule, commit conventions). Before sending a change: `cargo fmt --all --check`, `cargo clippy --workspace
--all-targets -- -D warnings`, `cargo test --workspace`.

## Citation

If you use MarketLab in academic work, please cite it using [`CITATION.cff`](CITATION.cff) (GitHub shows a "Cite
this repository" button):

```bibtex
@software{gomezamat2026marketlab,
  author  = {G{\'o}mez Amat, Ra{\'u}l},
  title   = {{MarketLab}: a deterministic market microstructure simulator},
  year    = {2026},
  version = {0.1.0},
  url     = {https://github.com/OWNER/marketlab}
}
```

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in this project by
you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any additional terms or
conditions.
