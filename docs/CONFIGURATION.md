# Configuration reference

A simulation is described by one YAML file (plus, optionally, a behaviour sidecar). The reader
(`marketlab-config`) is strict: unknown keys, retired keys and forbidden combinations are rejected at load time
with a message that names the path of the offending key. Numbers are read as exact decimals.

Annotated examples live in [`configs/`](../configs): `sim/default.yaml` (235 agents, the best file to start from),
`sim/heavy-synthetic.yaml`, `c99h1/c99h1.yaml` (the reference model), `examples/custom-agent.yaml` (a custom
type) and two `sim/experimental/` files for scaling experiments. To see exactly what a file resolves to without
running it:

```sh
marketlab sim dump-agents --config configs/sim/default.yaml   # JSON with every agent's resolved parameters
```

## Top-level structure

```yaml
run:               # symbol, start price, seed, duration, pacing
symbol_overrides:  # optional overrides of the symbol filters, e.g. {tick_size: 1.0}
fees:              # default maker/taker fees
exchange:          # self-trade prevention, L2 snapshot interval
latency:           # a default profile and named profiles
initial_liquidity: # the book seeded at t = 0
fundamental:       # the exogenous value process
population:        # the agent groups
health:            # required thresholds section, accepted for compatibility with the Python prototype (see below)
```

### `run`

| Key | Meaning |
|---|---|
| `symbol` | traded symbol, for example `BTCUSDT` |
| `symbol_config` | path of the symbol file with the exchange filters (tick size, lot step, minimum notional); relative to the working directory |
| `start_price` | start price in USDT: an integer or a **quoted** decimal (`"87395.27"`); an unquoted `87395.27` parses as a float and is rejected. `null` uses the fallback |
| `start_price_fallback` | price used when `start_price` is `null` (a run never queries the network) |
| `start_price_provenance` | optional `{source, symbol, window_start, command}` recorded in the manifest, never part of the hash |
| `seed` | global seed |
| `duration` | simulated duration, e.g. `90s`, `30m`, `6h` |
| `mode`, `speed` | `fast` or `realtime`, and the pacing factor of `realtime` |

`seed`, `duration`, `mode` and `speed` are required and validated. `marketlab sim run` uses these YAML values unless
the corresponding option (`--seed`, `--duration`, `--mode`, `--speed`) is given, in which case the option wins. The
effective seed, duration and mode are printed when the run starts, and the values actually used are the ones
recorded in the manifest.

### `health`

The `health` section (`two_sided_min_fraction`, `median_spread_bps_max`, `trades_per_minute_min`, `price_band`, ...)
holds the thresholds of a post-run health check of the Python research prototype. The section is required and
validated, and it is recorded in the manifest's configuration dump, but no health checker ships with this
release and `sim run` does not use it. It is kept so that configuration files stay interchangeable with the
prototype.

### `fees`, `exchange`

```yaml
fees:     {maker_bps: 10, taker_bps: 10}     # Binance regular tier: 0.10 %
exchange: {stp_default: EXPIRE_MAKER, l2_snapshot_interval_ms: 1000}
```

`stp_default` is one of `NONE`, `EXPIRE_TAKER`, `EXPIRE_MAKER`, `EXPIRE_BOTH`. A group can override fees with
`fees: {maker_rate_e8: 0, taker_rate_e8: 100000}` (rates in units of 1e-8; the reference model gives market
makers a 0 maker fee and 0.1 % taker fee).

### `latency`

Each agent group names a latency profile. A profile has an `inbound` distribution (agent to exchange) and an
`outbound` one (exchange to agent), drawn per message from the agent's own stream:

```yaml
latency:
  default:
    inbound:  {dist: lognormal, median: 2ms, sigma: 0.4}
    outbound: {dist: lognormal, median: 2ms, sigma: 0.4}
  profiles:
    fast: {inbound: {dist: lognormal, median: 200us, sigma: 0.3},
           outbound: {dist: uniform, low: 100ms, high: 200ms}}
```

Distributions: `constant` (`value`), `uniform` (`low`, `high`), `lognormal` (`median`, `sigma`). Durations accept
suffixes such as `us`, `ms`, `s`, `m` and `h` (for example `200us`, `2ms`, `1.5h`). `latency: default` in a group selects the `default` entry.

### `initial_liquidity`

`levels_per_side`, `level_spacing_bps` (distance between levels), `qty_per_level_notional` (a distribution in
USDT) and `owner` (the name of the passive pseudo-agent that owns these orders and never re-quotes).

### `fundamental`

The exogenous value process `V(t)` that fundamentalists and other reference-driven agents observe.

| `process` | Meaning | Keys |
|---|---|---|
| `ou` | Ornstein-Uhlenbeck mean reversion | `mean_reversion` (per simulated hour), `sigma_annual`, `drift_annual`, `jump_intensity_per_hour`, `jump_sigma` |
| `gbm_jumps` | geometric Brownian motion with jumps | same keys |
| `replay` | a recorded perpetual price series | `source`, `symbol`, `window_start`, `files[]`, `base_ticks`, `base_provenance` |
| `sv_jumps` | stochastic volatility with jumps (also a perpetual feed for `event_taker` groups) | `step_ms`, `kappa_per_s`, `mu_logvar`, `xi_per_sqrt_s`, `jump_rate_per_s`, `jump_up_prob`, `jump_up_mean_bps`, `jump_down_mean_bps`, optional `intraday_profile`, `slow_factor`, `return_ar1_phi`, `utc_origin_s_of_day`, `estimation_provenance` |

`ou`, `gbm_jumps` and `sv_jumps` are precomputed on a grid from the `fundamental` stream, so they are
deterministic and independent of the population. Groups that consume the perpetual's prints (`event_taker`, and
market makers or fundamentalists with a reference feed) require `replay` or `sv_jumps`. `sv_jumps` is documented
in the `marketlab-config` crate (`SvJumpsConfig`); no bundled configuration uses it.

`replay` example (from `configs/c99h1/c99h1.yaml`):

```yaml
fundamental:
  process: replay
  replay:
    source: binance_um_aggtrades
    symbol: BTCUSDT
    window_start: '2026-09-21T12:00:00Z'
    files:
      - name: BTCUSDT-aggTrades-2026-09-21.zip
        sha256: a2a2e976359af5314fe487718e895f7e2a8c792acdc2fc2da150b84e35b5e5be
    base_ticks: -4061      # offset of the perpetual relative to the spot start price, in ticks
```

The files are looked up in the **replay directory**: `--replay-dir`, else `$MARKETLAB_REPLAY_DIR`, else
`data/replay/binance-um-aggtrades`. Each file is verified against its `sha256` before it is read, and a mismatch
is an error. See the README, section "Data", for the file format and the download script.

### `population`

A list of groups. Every group has:

| Key | Meaning |
|---|---|
| `name` | mandatory, unique, `^[a-z0-9][a-z0-9_-]*$`. It keys the RNG streams: inserting, removing or reordering groups never changes another group's draws, but **renaming a group re-draws its agents** |
| `type` | a built-in type or a type registered by your binary |
| `count` | number of agents |
| `latency` | name of a latency profile |
| `initial_balance` | `{quote: <USDT>, base_notional: <USDT worth of base asset>}` |
| `params` | type-specific mapping (strictly validated) |
| `l1_min_interval_ms`, `l1_price_changes_only` | optional group-level L1 conflation |
| `ordered_market_data` | keep market data in FIFO order despite random latency (only for `RestingPopulation` and market makers with an enabled `quoting_layer`) |
| `fees` | optional fee override, see above |

Quantities are written in **USDT notionals** (`size_notional`, `inventory_limit_notional`,
`initial_balance.base_notional`, `quote_size_notional`) and prices offsets in **basis points**, and are converted
once, exactly, at population build time using the start price. The same numbers therefore mean the same at any
start price. Parameters expressed as distributions use `{dist: constant|uniform|lognormal, ...}` or, in agent
params, `{dist: empirical, path: ..., sha256: ...}` (a quantile grid in a JSON file, hash-checked).

Built-in types:

| `type` | Agent | Typical `params` keys |
|---|---|---|
| `ZeroIntelligenceAgent` | random side; cancels an own order, posts a limit around the own-side best, or sends a market order | `wakeup_rate_per_s`, `p_limit`, `p_market`, `p_cancel`, `price_offset_bps`, `size_notional`, `max_open_orders`, `inventory_limit_notional` |
| `NoiseTrader` | market orders of random side and size | `wakeup_rate_per_s`, `size_notional`, `inventory_limit_notional` |
| `Fundamentalist` | trades towards a privately perceived fundamental value | `wakeup_rate_per_s`, `perception_noise_bps`, `threshold_bps`, `aggressiveness`, `mispricing_scale_bps`, `size_notional`, `inventory_limit_notional` |
| `Chartist` | market orders in the direction of a fast-minus-slow EWMA of the mid | `wakeup_rate_per_s`, `fast_ema_s`, `slow_ema_s`, `signal_scale_bps`, `size_notional`, `inventory_limit_notional` |
| `MarketMaker` | Avellaneda-Stoikov quoting with optional flow fair value, quoting layer, reference tape | `gamma`, `kappa_per_bps`, `horizon_s`, `sigma_bps_per_sqrt_s`, `quote_size_notional`, `inventory_limit_notional`, `requote_interval_ms`, `maker_only`, `event_requote`, `flow_fair`, `reference_tape`, ... |
| `RestingPopulation` | resting depth following measured statistics | see the `marketlab-agents-resting` crate docs |
| `event_taker` | IOC orders at the threatened touch after an isolated perpetual move | `mode` (`children`, `block`, `conditional`), `inputs` |

The complete key list of each type, with defaults and ranges, is in the crate documentation
(`cargo doc --workspace --no-deps --open`) and in the annotated `configs/sim/default.yaml`.
Custom types take whatever `params` your `AgentBuilder` accepts; see [EXTENDING.md](EXTENDING.md).

## Behaviour sidecar

A file named `<config>.ext.yaml` next to the configuration (or the file named by `$MARKETLAB_EXT`, which wins) is
applied automatically. It overlays behaviours on **existing groups**:

```yaml
schema: marketlab-behaviours/1
groups:
  rs: {behaviour: reactive_splitter, theta_bps: 0.1, abort_bps: 0.5, child_spacing: events}
```

Each key under `groups` is a group of the main configuration; the group keeps its hosting (ids, latency, balances,
fees, reference feed). `set_params` is built in and rebuilds the built-in agent with extra parameters; the other
behaviours must be registered in the binary (`marketlab` registers the four of the reference model:
`relocating_mm`, `stale_cancel`, `reactive_splitter`, `tape_follower`). The sidecar and its sha256 are recorded in
`manifest.json` under `extensions`, with per-group counters under `extension_diagnostics`.

## Environment variables

| Variable | Effect |
|---|---|
| `MARKETLAB_REPLAY_DIR` | directory with the aggTrades zips (default `data/replay/binance-um-aggtrades`; `--replay-dir` wins) |
| `MARKETLAB_EXT` | path of the behaviour sidecar (wins over `<config>.ext.yaml`) |

Build-time variables `MARKETLAB_GIT_COMMIT`, `MARKETLAB_GIT_DIRTY` (`true` or `false`) and `MARKETLAB_RUSTC_VERSION`,
when set while building `marketlab-host`, override the provenance recorded in the manifest (useful for builds outside
a git checkout).

## Command line

```text
marketlab sim run --config <yaml> [options]
marketlab sim dump-agents --config <yaml> [--seed N]
```

| Option of `sim run` | Default | Meaning |
|---|---|---|
| `-c, --config <FILE>` | required | simulation YAML |
| `--duration <D>` | `run.duration` | simulated duration (`90s`, `30m`, `6h`) |
| `--seed <N>` | `run.seed` | global seed |
| `--out <DIR>` | `runs` | parent directory; each run creates a fresh subdirectory |
| `--mode <fast\|realtime>` | `run.mode` | `realtime` paces simulated time against the wall clock |
| `--speed <X>` | `run.speed` | pacing factor of `realtime` |
| `--replay-dir <DIR>` | see above | directory with the aggTrades zips |
| `--event-log <parquet\|hash-only\|none>` | `parquet` | what to keep of the event log |
| `--l1-change-log` | off | also write `l1_changes.parquet` |
| `--depth-samples` | off | also write `depth_samples.parquet` |
| `--depth-samples-max-ticks <N>` | `500` | depth cut of `--depth-samples` |

`marketlab sim run --help` prints the same options. `sim dump-agents` ignores the behaviour sidecar: it prints the
parameters of the built-in agent types, also for groups that the sidecar replaces or wraps.

## Outputs

See the "Outputs" table in [ARCHITECTURE.md](ARCHITECTURE.md).
