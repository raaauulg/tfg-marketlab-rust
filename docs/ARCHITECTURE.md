# Architecture

MarketLab is a Cargo workspace of small crates. The simulated market is a pure function of a configuration
and a seed: a deterministic matching engine and exchange, a discrete-event kernel that moves messages between
the exchange and the agents with simulated network latency, and a host that builds the population from a YAML
file, runs the kernel and writes the results.

## Crates and dependency direction

```mermaid
flowchart BT
    core["marketlab-core<br/>engine, exchange, kernel, rng"]
    config["marketlab-config<br/>YAML reader, exact decimals"]
    agents["marketlab-agents<br/>ZI, noise, fundamentalist, chartist,<br/>fundamental processes"]
    mm["marketlab-agents-mm<br/>market maker"]
    resting["marketlab-agents-resting<br/>resting population, event taker"]
    host["marketlab-host<br/>registry, sidecar, run loop, outputs"]
    c99["marketlab-c99h1<br/>reference-model behaviours"]
    cli["marketlab-cli<br/>the marketlab binary"]
    v11["marketlab-v11<br/>experimental model 1.1"]
    ex["examples/custom-agent<br/>your agent type"]

    agents --> core
    agents --> config
    mm --> agents
    resting --> agents
    host --> core
    host --> config
    host --> agents
    host --> mm
    host --> resting
    c99 --> host
    c99 --> mm
    cli --> host
    cli --> c99
    v11 --> host
    v11 --> c99
    v11 --> core
    ex --> host
    ex --> core
```

An arrow means "depends on". `marketlab-core` and `marketlab-config` depend on no other workspace crate.

| Crate | Role |
|---|---|
| `marketlab-core` | Price-time matching engine, simulated exchange (accounts, locks, fees, validation), discrete-event kernel, event log, per-entity RNG streams. No agents, no configuration, no I/O of results. |
| `marketlab-config` | Typed, strict reader of the simulation YAML. Rejects unknown keys with path-qualified messages, reads numbers as exact decimals and converts notionals, basis points and durations exactly to lots, ticks and nanoseconds. |
| `marketlab-agents` | Built-in `ZeroIntelligenceAgent`, `NoiseTrader`, `Fundamentalist`, `Chartist`, and the fundamental-value processes (`ou`, `gbm_jumps`, `sv_jumps`, `replay`). Helpers for custom agents live in `marketlab_agents::common`. |
| `marketlab-agents-mm` | `MarketMaker`: Avellaneda-Stoikov quoting with optional flow-based fair value, quoting layer and reference-feed pass-through. |
| `marketlab-agents-resting` | `RestingPopulation` (book depth that follows measured statistics) and `event_taker`. |
| `marketlab-host` | The crate an agent author depends on: `AgentBuilder` / `AgentRegistry` for new types, the behaviour sidecar (`ExtBehaviour` / `ExtRegistry`), `run_simulation`, the run-directory writers and `cli::main_with`. |
| `marketlab-c99h1` | The four behaviours of the C99H1 reference model, plugged into the sidecar. |
| `marketlab-cli` | The `marketlab` binary: the host's command line with the C99H1 behaviours registered. |
| `marketlab-v11` | **Experimental, not validated** model 1.1: the `V11HftArb` latency-arbitrage takers and the measurement agents of its evaluation, registered outside the core, and the `marketlab-v11` binary (the `marketlab` command plus these types). See [MODEL-CARD-v1.1.md](MODEL-CARD-v1.1.md). |

Each crate has a `//!` introduction; run `cargo doc --workspace --no-deps --open` for the API reference.

## Layers of `marketlab-core`

The layers depend only on the ones before them:

1. `types`: orders, trades, execution reports, L1/L2 values.
2. `engine`: order book and matching engine (limit, market, stop and stop-limit orders, IOC/FOK, post-only,
   self-trade prevention, amend, stop cascades).
3. `exchange`: one engine plus per-agent accounts and locks, maker/taker fees and order validation.
4. `kernel`: the event queue, per-agent latency, subscriptions, fan-out and the event log.
5. `rng`: independent random streams per entity.

The exchange mirrors Binance spot semantics (filters from `configs/symbols`, fees charged in the received
asset, self-trade-prevention modes, order types and time in force).

## Event flow

Agents never call the exchange directly. Everything is a message in one queue ordered by `(time_ns, seq)`:

```mermaid
sequenceDiagram
    participant Q as Event queue
    participant A as Agent (AgentLogic)
    participant X as Exchange
    participant S as Subscribers

    Q->>A: on_timer / on_start (at t)
    A->>Q: actions: submit, cancel, amend, subscribe, set_timer
    Note over Q: each order is scheduled at t + inbound latency
    Q->>X: exchange serves the message at that instant
    X->>X: match, update accounts, charge fees
    X->>Q: execution reports and market data
    Note over Q: scheduled at + outbound latency of each recipient
    Q->>A: on_execution_report (owner)
    Q->>S: on_l1 / on_trade / on_l2 (subscribers, after conflation filters)
    S->>Q: more actions...
```

Because latencies are drawn from per-agent streams and ties are broken by the sequence number, the entire run is
reproducible. Market-data subscriptions support L1 conflation (a minimum interval between quotes, optionally only
on price changes), L2 windows and trade streams; agents choose their own filters per subscription.

The kernel can be driven in slices: `Kernel::run(until_ns)` dispatches every message strictly before the bound
and can be called again with a later one, and `Kernel::schedule_external(t, agent_id, actions)` injects actions on
behalf of a hosted agent. The `marketlab_core::kernel` module documentation has a complete runnable example. The
host's `run_simulation` runs a whole simulation in one call; a host-level stepping API is not exposed yet (see
the roadmap in the [README](../README.md)). An injected message is not written to the event log, and its target
must be an existing (hosted) agent id.

## Units: no floats in the state

- Prices are **integer ticks**, quantities **integer lots**, time **integer nanoseconds**. The tick and lot sizes
  come from the symbol file (`configs/symbols/BTCUSDT.yaml`).
- Balances are integers in the smallest unit of each asset.
- No floating-point value is stored in the engine, the exchange, the kernel state, the event log or the accounts.
  Transient floats appear only where a random sample is quantised to an integer in the same expression
  (for example an exponential wake-up delay), in the quoting formulas of the market maker, and in the wall-clock
  pacer of `--mode realtime`.
- Decimals exist only at the edges: configuration, output conversion and user interfaces. The configuration
  reader converts them exactly, once, at population build time (population groups are written in USDT notionals
  and basis points, so the same numbers mean the same at any start price).

## Determinism

The same configuration, seed, `Cargo.lock` and build give the same event-log hash, bit for bit.

- **Streams.** Every entity (group name, replica index, stream name such as `"strategy"` or `"latency"`) gets its
  own `Xoshiro256++` generator seeded with `SHA-256(domain, seed, group, replica, stream)`. The derivation is a
  pure function, so adding an agent or a group never changes the draws of the others. (The generator is not
  numpy's `PCG64`: results are statistically, not bitwise, equivalent to the Python research prototype.)
- **No wall clock** and no unseeded randomness inside a simulation; iteration orders are fixed.
- **Scope of the guarantee.** Bit-for-bit identity is guaranteed for the same source, `Cargo.lock`, compiler, CPU
  architecture family and C library. Floating-point formulas (market maker quoting, lognormal sampling) use
  transcendental functions (`ln`, `exp`, `powf`, ...) that come from the platform's `libm` (glibc on Linux), whose
  last bit could differ on another platform, C library version or compiler; the manifest records the platform and
  `libc`. The repository does not claim cross-platform identity.
- **Regression tests.** `crates/marketlab-cli/tests/regression.rs` pins `log_hash`, `economic_hash` and event
  counts of short runs; other tests pin traces recorded from the research prototype (see the validation summary
  in [MODEL-C99H1.md](MODEL-C99H1.md)).

## Event log and hashes

Every message the kernel dispatches is an event: agent start, timer, execution report, trade/L1/L2 delivery,
exchange submit/cancel/amend, L1 flush, reference-feed tick, undeliverable message. The log serialises each event
as canonical JSON (sorted keys, compact separators) and feeds it to an incremental SHA-256: that digest is
`log_hash`. The same events are written, 10 000 per file, as ZSTD parquet chunks `events-NNNNN.parquet`
(columns `time_ns`, `seq`, `kind`, `sender_id`, `recipient_id`, `payload_json`).

Two hashes identify a run:

- `log_hash`: the full event log. Sensitive to every message and its timing.
- `economic_hash`: SHA-256 over a fixed-width encoding of `trades.parquet` and `final_balances.parquet`, i.e. who
  traded what at which price and the final balances. It can be recomputed from any run directory
  (`marketlab_host::economic_hash::compute_economic_hash`).

`--event-log hash-only` keeps `log_hash` but writes no chunks; `--event-log none` only counts events.

## Outputs

`marketlab sim run` creates a fresh run directory `<out>/<UTC timestamp>-<seed>-<id>/`:

| File | Content |
|---|---|
| `manifest.json` | written last: `log_hash`, `economic_hash`, `event_count`, seed, duration, speed factor, the resolved configuration, fees by group, start-price provenance, git revision of the build, platform. Behaviour sidecars appear as `extensions` |
| `events-NNNNN.parquet` | the event log (unless reduced with `--event-log`) |
| `trades.parquet` | the public trade tape with maker/taker agent ids and fees (`trade_id`, `time_ns`, `price_ticks`, `qty_lots`, `buyer_is_maker`, ...) |
| `market_samples.parquet` | one row per simulated second: best bid/ask, mid, spread in bps, trade count, last price |
| `final_balances.parquet` | `agent_id`, `asset`, `free`, `locked` |
| `balance_violations.jsonl` | accounting violations found during the run (empty in a healthy run) |
| `l1_changes.parquet`, `depth_samples.parquet` | optional, with `--l1-change-log` / `--depth-samples` |
| other | any file an agent type adds, for example `background_quoter.json` or, with the reference model, the files listed below |

With the reference model the resting-order population and the event taker add the following files. Their names
(and the manifest key `i5_inputs`) are kept for format compatibility with the analysis tools of the Python
research prototype:

| File | Content |
|---|---|
| `m5_agents.json` | agent diagnostics: counters and series per agent group (resting population, event taker, quoting layer, metaorders, position targets), compact JSON with sorted keys |
| `i5_touch_cancels.parquet` | cancellations and reductions of the resting population's own orders at the best price (`ts_ns`, `side`, `price_ticks`, `lots`) |
| `i5_p1.parquet`, `i5_events.parquet` | with `event_response` on: sampled reference price with its public and receive times, and one row per candidate reference-price move with what the agent did |
| `event_taker_events.parquet` | one row per decision of the event taker |
| manifest key `i5_inputs` | `{path, sha256}` of the measured-inputs file the resting population loaded |

The timer ids `i5_step`, `m3_flow` and the keys `i5_lots_at_best_*` of the event log and withdrawal record are
stable identifiers that enter the hashes; they keep their historical names.

Prices in the parquet files are integer ticks and quantities integer lots; convert with the tick and lot sizes
recorded in the manifest (`symbol_config`).
