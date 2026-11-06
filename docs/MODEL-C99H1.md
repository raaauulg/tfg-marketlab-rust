# The C99H1 reference model

C99H1 is the reference population shipped with MarketLab: 365 heterogeneous agents plus an initial book that
reproduce, statistically, the microstructure of a spot market (BTCUSDT) whose price discovery is driven by a
perpetual-futures feed. It was calibrated in the Python research prototype of the thesis and re-implemented in
this workspace; the Rust engine reproduces the prototype exactly at the level of the engine and of every agent
callback, and statistically at the level of full runs (see [Validation](#validation)).

Files: [`configs/c99h1/c99h1.yaml`](../configs/c99h1/c99h1.yaml) (population, latency, fundamental) and
[`configs/c99h1/c99h1.yaml.ext.yaml`](../configs/c99h1/c99h1.yaml.ext.yaml) (the behaviour sidecar, picked up
automatically because it sits next to the configuration).

```sh
cargo run --release -p marketlab-cli -- sim run \
    --config configs/c99h1/c99h1.yaml --replay-dir data/synthetic-perp --duration 1m --seed 1
```

## What the model is

- **The fundamental.** The price level is exogenous only through a *reference perpetual* feed: the `replay`
  process reads Binance USD-M futures `aggTrades` (here a synthetic file) and feeds its prints to the agents
  that react to the perpetual (`Fundamentalist`, `MarketMaker`, `event_taker`, `RestingPopulation`). The spot
  book, its spread, depth, volume and volatility are generated endogenously by the agents.
- **Spot book.** A Binance-spot-like exchange with 0.10 % maker/taker fees (market makers: 0 maker, 0.1 % taker),
  `EXPIRE_MAKER` self-trade prevention and the BTCUSDT filters of `configs/symbols/BTCUSDT.yaml`. Sixty levels
  per side are placed at t = 0 by a passive pseudo-agent.
- **Latency.** Per-group log-normal or uniform latency profiles (200 microseconds for market makers and fast
  takers, 2 ms for the default profile, 50 ms for slow noise traders, 150 ms perception delay for
  fundamentalists), drawn from per-agent streams.
- **Behaviours.** The four behaviours in `marketlab-c99h1` replace or wrap the strategy of a built-in group
  while keeping its hosting from the main configuration.

## Population

| Group | Type | Agents | Latency profile | Behaviour (sidecar) |
|---|---|---:|---|---|
| `zi` | `ZeroIntelligenceAgent` | 150 | `default` (2 ms) | `stale_cancel`: cancels or re-pegs orders that have become stale; empirical minimum-notional buffer |
| `qj` | `ZeroIntelligenceAgent` | 100 | `default` | `stale_cancel` with re-pegging and a message-rate limit |
| `noise` | `NoiseTrader` | 40 | `slow` (50 ms) | `set_params` (empirical minimum-notional buffer) |
| `mm` | `MarketMaker` | 15 | `fast` (200 us) | `relocating_mm`: one-tick-wide bid/ask pair relocated when the fair value moves far enough |
| `mmq` | `MarketMaker` | 9 | `fast`, ordered market data | `relocating_mm` (same parameters as `mm`) |
| `fund` | `Fundamentalist` | 10 | `perc` (150 ms inbound) | none (built-in) |
| `rs` | `Fundamentalist` | 10 | `perc_rs` | `reactive_splitter`: reacts to the reference feed and splits a parent order into children spaced by tape events |
| `tf` | `NoiseTrader` | 30 | `tf_lat` (100 us) | `tape_follower`: same-side market order after a public trade |
| `arb` | `event_taker` | 1 | `mm_lat` | none (built-in): IOC orders at the threatened touch after an isolated perpetual move, mode `block` |
| total | | **365** | | |

Agent ids are assigned in group order, then replica order. `marketlab sim dump-agents --config
configs/c99h1/c99h1.yaml` prints the resolved parameters of every agent without running anything. It does not apply the behaviour
sidecar, so for groups whose strategy the sidecar replaces or wraps it shows the built-in parameters, not the
reference-model ones.

Inputs measured from data (quantile grids of order offsets and sizes, an intensity coupling, event sizes) are
referenced by path and sha256 from the configuration and live in `configs/c99h1/inputs/` (and
`configs/sim/inputs/`). They are derived from Binance spot L2 captures of BTCUSDT and contain no prices and no
timestamps: most files are aggregate quantile grids (order sizes, price offsets), while `event_inputs.json.gz` and
`resting_inputs.json.gz` also hold bucketed means and counts of queue changes at the best price and about 250,000
per-event observations of resting-order size, duration and censoring flag. Redistribution of these derived inputs
is subject to the repository owner's review of Binance's terms; the README section "Data" lists the files.

The configuration has `run.duration: 6h` and `run.seed: 103`, used when the options are omitted. The bundled
synthetic perpetual covers 11:00 to 13:00 UTC of its label day and the window starts at 12:00, so with it
`--duration` must be 1h or less (a longer run stops with "gap of ... ms between the last kept instant and the
end"). Longer runs need real perpetual data.

## What it reproduces

The validation below looks at a set of stylised facts of the spot market, the price-impact curve of aggressive
orders, the speed at which the spot price follows the perpetual (price discovery) and the behaviour of the
market makers (quoting gain, no liquidity taking). The model is a *reference*, a starting point for experiments; it is not a
predictor of any real market and not trading advice.

## Validation

The Rust implementation was checked against the Python prototype at three levels. The numbers below are the
ones established for this repository.

**Engine and agents: exact.**

- The matching engine and exchange were fed the exchange calls recorded from prototype runs (5 traces, 17,384
  calls, including 3 randomised fuzz traces): 0 discrepancies in trades, execution reports and book states. The
  25 engine golden cases pass. Both are in the repository (`testdata/`).
- The kernel with scripted agents and latencies produces an event-log hash identical to the prototype on the
  recorded traces (default and conflation configurations; a heavy configuration and a 3-second run of the full
  reference model were checked too but are not shipped).
- Agents were replayed callback by callback with scripted random draws: the market maker (25 scenarios), the
  resting population and event taker (14), the basic agents (29), the relocating market maker (116,472
  callbacks), the stale-cancel / reactive-splitter / tape-follower behaviours (1,047,535 callbacks) and the
  fundamentalist/noise variants (35,167 callbacks): identical.
- All 400 YAML configurations of the prototype load and resolve to an identical parameter dump.

**Full runs: statistical, not bitwise.** The Rust engine draws from `Xoshiro256++` streams derived per entity
with SHA-256, not from numpy's `PCG64`, so a full run is not bit-identical to a prototype run. Same configuration
and seed is bit-identical across Rust runs.

- Pre-registered statistical checks on the synthetic perpetual: heavy configuration, 16 seeds x 2 min, 135/135
  metrics within tolerance; default configuration, 12 seeds x 5 min, 65/65.
- C99H1, pre-registered comparison over 8 six-hour BTCUSDT windows (September 2026) x 3 seed sets, using the
  prototype's own estimators:
  - stylised-fact deviation count 18/21, with exactly the same set of failing facts as the prototype (all 3 seed
    sets);
  - price discovery beta(1 s) 0.443 [0.428, 0.455] (target [0.42, 0.48]); impulse response at 60 s 0.999
    [0.994, 1.004];
  - quoter gain g(1 s) 0.560 [0.540, 0.583] (target 0.56 +- 0.04); price-impact curve: 7/7 points within the
    prototype's confidence interval;
  - cohesion and endogeneity checks pass (market makers never take liquidity; reference-price paths of at least
    100 ms);
  - per-window value checks 158/160 and per-window tracking checks 14/16, verdict "partial pass". The misses are
    smaller than the prototype's own seed-to-seed variation (for example the mid-versus-value tracking error in
    one window: 0.45 to 0.71 across 4 prototype seeds, Rust mean 0.69 with sd 0.12 over 23 seeds; the difference
    is not significant, Welch t about 1.4).

These full-run comparisons used real perpetual data windows, which are **not** redistributed here.

## Limitations

- **The bundled data are synthetic.** `data/synthetic-perp` is a generated random walk with the *shape* of a
  Binance `aggTrades` file, and `configs/c99h1/inputs/intensity.json` is derived from it. Runs with the bundled
  files exercise every mechanism of the model (feeds, behaviours, latency, fees) but do **not** reproduce the
  calibrated statistics above; those need real perpetual data (see the README, section "Data").
- The calibration targets one symbol (BTCUSDT) and one market regime; it has not been tested elsewhere.
- In the stylised-fact comparison the Rust engine fails exactly the same facts as the prototype; the per-window
  checks are a partial pass.
- The model is a single-venue, single-symbol, spot-only world: no fees tiers, no margin, no cross-venue
  arbitrage beyond the reference feed.
- Cross-platform bit-for-bit reproducibility is not claimed (see [ARCHITECTURE.md](ARCHITECTURE.md)).
