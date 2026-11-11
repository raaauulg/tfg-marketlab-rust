# Model card: MarketLab 1.0 reference model (C99H1)

> **Update (release 1.0.1).** This card is unchanged since 1.0.0. Later evidence on new data is reported separately:
> the pre-registered six-hour validation of 21 September – 7 November 2026 did **not** confirm the domain of validity
> of section 3 out of sample under its original criteria ([VALIDATION-v1.0-6H.md](VALIDATION-v1.0-6H.md)); a post-hoc
> re-reading with corrected criteria would pass the market conditions on the edge, which is not a validation
> ([CRITERIA-REVIEW.md](CRITERIA-REVIEW.md)); the definitive verdict is the sealed holdout of 8–30 November 2026,
> pending. Where this card says "validated", read "within band in the official evaluation of the design windows"; it
> is not an out-of-sample validation (out of sample, A8 held by one window, 79/83). 1.0 remains the reference model; the experimental 1.1 is described in [MODEL-CARD-v1.1.md](MODEL-CARD-v1.1.md)
> and compared in [COMPARISON-v1.0-v1.1.md](COMPARISON-v1.0-v1.1.md).

Version 1.0 of MarketLab ships one reference model (designed by hand and validated against real data; the formal calibration in docs/CALIBRATION.md found no better candidate), **C99H1, with every parameter unchanged**, running on
the validated Rust engine. This card says what it is, how to reproduce it, what it has been checked against and,
above all, what it can and cannot be used for. Every number comes from a recorded run or measurement of the project;
"(derived)" marks arithmetic on copied numbers. The population and its behaviours are described in
[MODEL-C99H1.md](MODEL-C99H1.md); the calibration study that led to releasing C99H1 unchanged is in
[CALIBRATION.md](CALIBRATION.md).

## In one sentence

A simulated BTCUSDT spot market that is suitable for **comparing and ranking simple strategies on 1–60 s horizons**
(checked on four 6-hour windows with the Python prototype and one seed; up to 1 day supported only by a 24-hour
stability run), and **not suitable** for absolute P&L, the cost of
large orders, lead-lag below about 400 ms, stress scenarios or multi-day horizons.

## 1. What it is

- **Engine**: a discrete-event simulator of a Binance-like spot exchange (price-time priority, 0.01 USDT tick, 1e-5 BTC
  lot, integer nanoseconds, deterministic given configuration and seed). It is the Rust implementation of the Python
  research prototype, checked **exactly per component** against recordings of the prototype with scripted random
  draws (relocating market maker 116,472 callbacks; stale-cancel, reactive-splitter and tape-follower behaviours
  1,047,535; fundamentalist and noise variants 35,167; a kernel trace of the full model with identical `log_hash`) and
  **statistically equivalent** over 6-hour runs (section 4.1). A few active branches are covered only by synthetic
  scenario tests, not by recordings (some cap and skip counters of `rs` and `tf`, and market-maker cancels).
- **Population**: 365 agents in 9 groups (`zi` 150, `noise` 40, `mm` 15, `fund` 10, `arb` 1, `mmq` 9, `qj` 100, `rs` 10,
  `tf` 30), designed by hand on 8 six-hour BTCUSDT windows of 21–28 September 2026.
- **Only exogenous price input**: a replay of real Binance BTCUSDT perpetual trades (the process V). Endogeneity by
  design: the quoting agents (`mm`, `mmq`) do not read the level of V (their anchor is a 300 s EMA of the public mid),
  only perpetual increments with a gain below 1 and a delay drawn uniformly in [100, 200] ms; only `fund`, `rs` and `arb`
  read V. The endogeneity check (market makers never take liquidity; every path from V has at least 100 ms latency)
  is a check of configuration and code, not an audit of outputs.
- **Why C99H1 unchanged**: the pre-registered formal calibration did not find a better candidate; the best informative
  candidate is worse on the essentials (15/21 stylised-fact criteria within band against 18/21; see
  [CALIBRATION.md](CALIBRATION.md)).

## 2. Reproduction

Everything needed to reproduce the reference window **21 September 2026, 12:00 UTC** is in this repository except the
Binance perpetual file, which is public market data and is not redistributed:

```sh
cargo build --release
scripts/download_aggtrades.sh 2026-09-21                     # Binance USD-M BTCUSDT aggTrades, verified checksum
python3 scripts/make_intensity.py \
    --zip data/replay/binance-um-aggtrades/BTCUSDT-aggTrades-2026-09-21.zip \
    --window-start 2026-09-21T12:00:00Z --hours 6 \
    --out data/replay/intensity/BTCUSDT-20260921T12Z.json   # sha256 ddcd8013...fe9d9f
./target/release/marketlab sim run --config configs/c99h1/c99h1-20260921T12Z.yaml \
    --duration 10m --event-log hash-only
grep -E '"(log_hash|economic_hash|event_count)"' runs/*/manifest.json
```

[`configs/c99h1/c99h1-20260921T12Z.yaml`](../configs/c99h1/c99h1-20260921T12Z.yaml) is the bundled reference
configuration with the two window inputs pinned: the perpetual zip of 21 September (sha256
`fe90d5800956592d22dc61aa3ceccc3adf7ad4047f3d563967240a3a085b1aa6`) and the intensity file built from it. The seed is
the configuration's own (`run.seed: 103`). A reproduction succeeds when `log_hash`, `economic_hash` and `event_count`
match the table below. The `log_hash` records the order of events and executions but not every order price and
quantity, which is why `economic_hash` is compared too.

| Window | Seed | Duration | Events | `log_hash` | `economic_hash` (prefix) |
|---|---|---|---:|---|---|
| 2026-09-21 12Z | 103 | 10 min | 60,447,785 | `b16cd9a78e58056f25937883d164363e946c15ab769f0a43b4a973c7f6aa0bb3` | `2c95ee2f837048d5` |
| 2026-09-21 12Z | 103 | 1 h | 302,621,958 | `431fabad6b0fa39edae1998a8e518dc5a87ed4eab658e626f345b9866521638c` | `40274599ea708529` |

Both rows were produced twice when version 1.0 was frozen (with two builds of the release binary, identical bytes),
and both were reproduced again with the code of this repository and the commands above (`--duration 1h` for the
second row). Runs with the
bundled synthetic data have their own pinned hashes in the regression tests
(`crates/marketlab-cli/tests/regression.rs`).

For all eight reference windows there are two earlier 6-hour runs, made with two different builds, with identical
`log_hash` and `event_count` (no output hashes were kept for them). Five of the other seven windows also have
10-minute reference runs (all except 23 September 06Z and 25 September 12Z), and 26 September 00Z a 1-hour one.
Their per-window inputs are not shipped in this repository:

| Window | Seed | 6 h events | 6 h `log_hash` (prefix) |
|---|---|---:|---|
| 2026-09-21 12Z | 103 | 1,868,559,360 | `ef207cd3535546c4` |
| 2026-09-23 06Z | 102 | 1,110,829,595 | `aa511eef4bf3a64a` |
| 2026-09-23 18Z | 108 | 1,011,193,873 | `fea89870bac0bdbd` |
| 2026-09-25 12Z | 107 | 1,613,850,727 | `0e0455e685d24f6c` |
| 2026-09-25 18Z | 104 | 806,942,758 | `72a19c59ba57f768` |
| 2026-09-26 00Z | 101 | 681,345,403 | `0f7e0ea0ff349bbf` |
| 2026-09-26 06Z | 106 | 647,055,946 | `dac175ade93e8daa` |
| 2026-09-28 00Z | 105 | 1,475,188,404 | `75e1375a6bcc8ea3` |

**Platform.** Hashes were produced on x86-64 Linux (release build, rustc 1.99.1) with the lock file of the development
repository; this repository's build reproduces the two rows above.
A build from a different path gives different binary bytes but the same simulation results on the run checked
(one 10-minute window). Cross-platform bit-identity is not claimed (see [ARCHITECTURE.md](ARCHITECTURE.md)).

## 3. Domain of validity

**Which period each piece of evidence covers.** The stylised-fact criteria, the validity checks, the strategy control,
the high-frequency battery (simulated side), the stress tests and the trading costs were all measured on **the 8
six-hour windows of 21–28 September 2026**, which were also used to design the model (in sample). For 6–15 October
2026 there are only the one-hour calibration moments and the long runs L1–L3 (section 3.3); in that period C99H1
breaks the F0-2 cohesion constraint once (88.5 < 100 ticks). Nothing was measured on ETHUSDT or on other dates.

### 3.1 Stylised facts (six-hour windows)

- **18 of 21 criteria** within band (a criterion fails if more than 2 of the 8 windows are out of band). Failing:
  **F0-1** (queue at the best price: 7/8 windows out, 5.15–5.25 BTC against a ceiling of 5.146; real 2.5–3.6 BTC),
  **sign_acf_10_100** (8/8 out, 0.306–0.513 against [0.521, 0.743]) and **spread_1tick_fraction** (4/8).
  **acf1_r10s is at the limit**: 2/8 out, exactly the allowance; one more window would give 17/21.
- This is **in-sample**: the same 8 windows were used to choose between design variants (about 10 to 16 depending on
  what is counted), and there is no confidence interval for the count.
- **Equivalence of the Rust engine** (pre-registered): with 3 seed sets × 8 windows × 6 h, 18/21 with **the same set of
  failing criteria** in all three; beta(1 s), impulse response at 60 s, quoter gain, price impact (7/7 points within
  the prototype's confidence interval), cohesion and endogeneity pass. Pre-registered verdict **partial pass**: 2 of 160
  per-window values (spread_1tick) and 2 of 16 tracking checks (|mid − V| over 600–1800 s) fail, with tolerances
  narrower than the prototype's own seed-to-seed variation. On the Rust side one criterion (`notional_w1_log10`) is
  not measurable locally, so the raw local count is 17/21 and the 18th is taken from the prototype's validation.

### 3.2 Validity checks

- **Valid in all 8 windows** in the prototype's validation. Coverage is partial: 11 checks do not apply to this
  population, and several others are not informative; the checks evaluated with a value are crossed book, two-sided
  book, mid within 20 bp of V over 60 s, post-only ratio and three book-consistency checks. On the Rust engine no
  voting check fires in any window (3 seed sets).
- **Main risk: the post-only ratio** of the market makers (post-only rejections against a reference count; validity
  limit 10). Window 21 September 12Z: **9.67** on the prototype, all others ≤ 7.19; **9.31** on the Rust engine for the
  same window (computed with the prototype's reference count; the post-only check itself cannot be evaluated on the
  Rust side). On new days the reference count is unknown, so the ratio cannot be measured directly.
- The ratio grows with volatility: log ratio = −2.332 + 2.217 · log(real vol_60s, bp), R² 0.980, n = 8 windows with
  one seed, residual sd 0.191. Applied to 98 real six-hour blocks: **P(ratio > 10) ≈ 0.065 per block** (5–95 %:
  0.034–0.097), **≈ 0.22 for 12Z blocks** (0.11–0.33), 0.039 for 00Z, about 0 for 06Z/18Z; about 73 % of the expected
  value comes from extrapolating beyond the largest fitted volatility. Applied to the 37 blocks of 6–15 October, 4
  exceed 10 (12.2–13.7, extrapolated). This is the same fit applied to other days, not an independent measurement.
- Under independence (which does not hold within a day), with 8 new windows P(at least one window with ratio > 10)
  ≈ 1 − (1 − 0.065)⁸ ≈ 0.42 and P(at least two) ≈ 0.09 (derived).

### 3.3 Time horizon

- **No decoupling within a day.** L1 (14 October 00Z, a weekday, 24 continuous hours, 3 seeds): **mean |mid − V| ≤ 0.7
  bp in 12 of 12** six-hour blocks; neither side of the book ever empty; market-maker inventory bounded. It is a single
  start day, and L1 measures only stability (|mid − V|, book, inventory), **not the stylised facts, validity or strategy
  ranking**. What is validated for strategies is six-hour windows; "up to 1 day" is an extension supported by this
  stability only.
- **Not valid over several days.** L2 (10 October 00Z, 96 h, 2 seeds): **10 of 32 blocks** with mean |mid − V| > 1.2 bp,
  up to 70.5 bp in one block (a quiet weekend block, λ ≈ 3 trades/s), recovering when activity returns. L3 (2 October
  00Z, 336 h, 1 seed): **25 of 56 blocks** decoupled, one episode of up to 95 bp sustained over a weekend, and a **final
  drift without recovery of 85, 188 and 294 bp** (about 3 % of the price; the spot lags the perpetual). Cause not
  isolated (hypothesis: the partial gain of the quoters leaves an error that only `fund` and `arb` correct). The L2
  episodes coincide with a quiet weekend, so the evidence does not separate the effect of duration from that of a
  low-activity regime.
- Long runs use one configuration per run (constant basis, while the real one moves between −3,841 and −4,370 ticks
  from day to day over 14 days).

### 3.4 Frequencies, costs and impact

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/passthrough-dark.png">
    <img src="assets/passthrough-light.png" alt="Pass-through beta of perpetual moves into the spot at 1, 10 and 60 seconds: model 0.44, 0.84, 0.95; real 0.76, 0.92, 0.98" width="560">
  </picture>
</p>

| Measure | C99H1 | Real |
|---|---|---|
| Pass-through beta(1 s), perpetual to spot | **≈ 0.45** (prototype 0.447 [0.433, 0.459]; Rust 0.443 [0.428, 0.455]) | **0.73–0.81** (0.761 pooled over the window days) |
| beta(10 s) / beta(60 s) | 0.840 / 0.947 (Rust 0.842 / 0.952) | 0.918 / 0.976 |
| Time for the mid to cover 50 % / 77 % of a perpetual jump | **≈ 390 ms** / 740 ms | **< 100 ms** / ≈ 150 ms |
| Transient impact battery (7 items) | **3/7** within the real band (prototype and Rust) | — |
| Cost of a market order, $500–$100k (median) | 0.011–0.029 bp | 0.123–0.207 bp: **about 6–11× higher** (derived from the medians) |
| Book beyond the best price | **empty beyond about 0.5–1 bp**: an IOC sweep of $1M/$5M fills about $0.46–0.47M | $0.53M within 1 bp, $3.4M within 5 bp, $22M within 100 bp |
| Depth within 5 / 10 bp | **≈ 8× / ≈ 16× too thin** (derived from the out-of-sample z-scores) | — |
| High-frequency battery (passive fills, best-price lifetime, adverse selection; 21 quantities) | **15/21** within the daily p10–p90 bands | 20 real days |
| Adverse selection after a passive fill (4 horizons) | **4/4** within band (back of queue +1/+5/+10 s: 0.699 / 0.983 / 1.110 bp; front +5 s 0.036) | 0.756 / 1.059 / 1.226; 0.091 |

Notes. The cost ratios per bucket are 11× ($500–3k), 7.6× ($3–10k), 5.9× ($10–30k) and 7.4× ($30–100k); an earlier
summary quoted "4–10×", which the medians do not support. The high-frequency bands are wide (daily); against real
hours of comparable activity the model's back-of-queue fills are lower at every horizon, and the misses are
back-of-queue fills at 30/60 s (0.220/0.256 against 0.459/0.487), front-of-queue fills at 1 s (0.818 against 0.645)
and the drift after taker trades (24 % of the real one at 1 s).

### 3.5 Strategy control (3 simple strategies, 4 windows)

A naive market maker, a perpetual-to-spot lead-lag strategy and a 10-second momentum strategy were run inside the
simulator and compared with the same backtest on the real tape:

- **Ranking identical to the real one in 4 of 4 windows** and in aggregate (momentum > lead-lag > maker by net USDT;
  lead-lag > momentum > maker by gross bp).
- **The ranking does not discriminate between models**: an earlier, worse model (16/21 criteria) also gets the ranking
  right in 8 of 8 windows. It is a necessary condition, not strong evidence of realism.
- **Absolute P&L is biased**: lead-lag ≈ **2.7×** the real one (0.833 against 0.308 bp; hit rate 0.82 against 0.61),
  which is the pass-through gap; momentum ≈ **2.3×** (0.137 against 0.060 bp, derived); the maker loses less than in
  reality (−1.284 against −1.410 bp) with a hit rate of 0.27 against 0.03 (too little adverse selection).
- One seed and one run per strategy and window, no confidence interval; the longest horizon tested is 10-second
  momentum (minute-scale strategies were not tested).

### 3.6 What was measured on which implementation

Measured on the Rust engine: stylised-fact criteria, validity (except the post-only ratio on new days), pass-through
and impulse response, quoter gain, price impact, long runs L1–L3 and depth. Two readings of the impact battery must
not be confused: **7/7 within the prototype's confidence interval** (equivalence of the engine) and **3/7 within the
real band** (realism). Measured on the Python prototype of C99H1 and **not repeated on the Rust engine**: the strategy
control (3.5), the high-frequency battery and adverse selection, the stress battery and book sweep, the 390 ms
event study and the taker costs. They carry over to version 1.0 because the engine is exact per component and
statistically equivalent over 6 hours, not because they were measured again.

## 4. Use it for / do not use it for

**Use it for** (with the caveats of section 3):

- **relative** comparison and **ranking** of simple strategies on **1–60 s** horizons in six-hour windows (checked:
  same ranking as reality in 4 of 4 windows, prototype, one seed), and with more caution up to **1 day**; minute-scale
  strategies are an untested extension;
- the **mechanics** of one-tick market making (queue priority, post-only, inventory skew) and strategies whose orders
  must feed back into the book, but not their quantitative results;
- microstructure studies of BTCUSDT spot in the regime of 21–28 September 2026, knowing the failures of section 3.1.

**Do not use it for**:

- **absolute P&L** (lead-lag ≈ 2.7×, momentum ≈ 2.3×; the maker is too optimistic);
- **the cost of large orders** (taker costs up to $100k about 6–11× too low) and **single orders above about $0.5M**
  (the book is empty beyond about 0.5–1 bp; no simulated event reaches $1M);
- **lead-lag below about 400 ms** (the mid takes about 390 ms to cover half a perpetual jump; real < 100 ms);
- **stress**: crashes, liquidity withdrawal or market makers failing (depth does not react to volatility);
- **permanent impact** (V is an exogenous replay: the spot re-levels to V + basis by construction);
- quantitative results of strategies sensitive to **queue position or depth** (best price too heavy, almost nothing
  behind it; front-of-queue fills too frequent) and signals based on taker flow;
- **multi-day horizons** (spot decoupling of up to 294 bp, section 3.3);
- **ETHUSDT** or other assets, and untested periods of BTCUSDT.

## 5. Structural limitations

- No permanent impact; the perpetual is exogenous (nothing simulated moves it).
- Same-second co-movement cannot be reproduced with V paths of at least 100 ms: 73 % / 93 % of the real
  perpetual-linked response of $20–100k / $100–500k orders happens within the same second.
- A three-way tension between pass-through speed, book cohesion and level fidelity under the endogeneity rules; the
  calibration confirms it: more depth breaks F0-2 ([CALIBRATION.md](CALIBRATION.md), section 12).
- Declared non-causal elements: the intensity is normalised with the perpetual rate of the whole window; one
  activity-scaling constant (12.7) and part of a size grid were fitted on runs or days of the reference windows
  (effect on the grid mean −0.26 %).
- The Rust engine uses a different random-number generator (Xoshiro256++) from the prototype (numpy PCG64), so
  six-hour trajectories match the prototype statistically, not bit for bit.

## 6. Corrections recorded while writing this card

1. Taker costs: the "4–10×" of an earlier summary does not match its own medians (6–11×, derived).
2. Adverse selection "4/4" includes three back-of-queue horizons **and** one front-of-queue horizon (+5 s).
3. Post-only ratio on 21 September 12Z: 9.67 on the prototype, 9.31 on the Rust engine. Both below 10.
4. Real beta(1 s): "0.73–0.81" is the range quoted for the window days; the calibration measures 0.761 pooled over the
   4 window days and 0.70 as the mean over one-hour blocks from 21 September to 5 October, slightly below the range.
5. Depth: the "about 10×" of [CALIBRATION.md](CALIBRATION.md), section 11, refers to the calibration candidate; for
   C99H1 it is ≈ 8× at 5 bp and ≈ 16× at 10 bp.
6. An earlier draft presented the predicted post-only ratio on 6–15 October as Rust evidence and as a probability of
   an invalid run per block; corrected (section 3.2).
