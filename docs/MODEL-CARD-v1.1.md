# Model card: MarketLab 1.1 (candidate V2c) — EXPERIMENTAL, NOT VALIDATED

> **Status: experimental.** MarketLab 1.1 is **not validated** and **does not replace** the reference model, which
> remains **1.0 (C99H1)**, described in [MODEL-CARD.md](MODEL-CARD.md). 1.1 improves the interaction of the spot with
> the perpetual on 1–60 s scales, but it fails the six-hour stability claim (A8) out of sample through a genuine
> error of the model, its acceptance depended on a criterion written after seeing data, and its single validation
> could not reject it. It is shipped so that the work can be reproduced and built on, not as a better model.
> The definitive test of both models is the pre-registered sealed holdout of 8–30 November 2026, still pending
> ([CRITERIA-REVIEW.md](CRITERIA-REVIEW.md), section 4).

## In one sentence

The 1.0 market plus ten fast latency-arbitrage takers that read the perpetual: the spot follows perpetual moves
more closely (beta(1 s) 0.53 against 0.45 for 1.0, real 0.73), at the cost of **slow decouplings of up to 16 bp over
hours in active markets**, a 2 % over-reaction at 60 s and slightly more post-only rejections.

## 1. What it is

- **Population.** The 365 agents of 1.0, every parameter unchanged, plus **10 `V11HftArb` agents** (group `hft`):
  - each reads the perpetual prints and its own L1 view of the spot with the latency profile `hft` (inbound lognormal
    median 1 ms, sigma 0.4; outbound lognormal median 5 ms, sigma 0.5);
  - it estimates a slow basis b = EMA(log mid − log perpetual), half-life 60 s, and a fair spot f = log perpetual + b;
  - after a 60 s warm-up and at most once every 50 ms, it sends an IOC buy (sell) of 100k USDT when the ask (bid)
    is more than theta = 2.5 bp below (above) f, net of an inventory skew (1.25 bp at full inventory), with its limit 0.25 bp short of f;
    inventory is capped at ±300k USDT per agent.
- **What does not change.** The quoters keep their ≥ 100 ms perception of the perpetual and do not read its level;
  nothing in the engine, the exchange or the 1.0 agents changes. Without the `hft` group the `marketlab-v11` binary
  reproduces 1.0 bit for bit.
- **Code.** [`crates/marketlab-v11`](../crates/marketlab-v11): `V11HftArb` (the model) plus the measurement agents used
  to evaluate it (`V11Control`, the three control strategies; `V11Probe`, own-order probes) and two mechanisms of
  rejected candidates kept for reproducibility (`V11InfTaker`, `V11FarLp`; unused by the 1.1 configurations). It is
  registered outside the core through `AgentRegistry`, like [`examples/custom-agent`](../examples/custom-agent).
- **How it was chosen.** A pre-registered search with a screening on 12 one-hour calibration blocks and a paired
  confirmation on 42 blocks × 3 seeds (21 Sep – 5 Oct): 40 variants screened in 10 lines (V1–V10), 8 more
  pre-registered and not run after their premises were refuted by calibration. V2c was the only variant accepted.

## 2. Reproduction

```sh
cargo build --release -p marketlab-v11
# synthetic perpetual (bundled):
./target/release/marketlab-v11 sim run --config experimental/v11/v11.yaml --replay-dir data/synthetic-perp \
    --duration 10m --seed 1 --event-log hash-only
# a real reference window (perpetual not redistributed; commands in the header of each configuration):
scripts/download_aggtrades.sh 2026-09-21
python3 scripts/make_intensity.py \
    --zip data/replay/binance-um-aggtrades/BTCUSDT-aggTrades-2026-09-21.zip \
    --window-start 2026-09-21T12:00:00Z --hours 6 --out data/replay/intensity/BTCUSDT-20260921T12Z.json
./target/release/marketlab-v11 sim run --config experimental/v11/v11-20260921T12Z.yaml --duration 10m --event-log hash-only
```

[`experimental/v11/`](../experimental/v11) holds the 1.1 configuration of each of the 8 reference windows of 1.0 and the
synthetic example. They live outside `configs/` on purpose: the 1.0 test suite loads every configuration under
`configs/` without the 1.1 agent types, and it stays unchanged. Each is the corresponding 1.0 configuration plus the V2c block
([`release/v1.1/apply_v2c.py`](../release/v1.1/apply_v2c.py) is the conversion used in the study); the window files
are equivalent, value for value, to the frozen package of the study (`release/v1.1/SHA256SUMS`) with this
repository's input paths. Provenance of the frozen build: [`release/v1.1/BUILD.txt`](../release/v1.1/BUILD.txt).

Hashes with this repository's release build. Ten minutes, configuration seed; each row also matches the frozen
configuration of the study run with the same binary:

| Window | Seed | Events | `log_hash` | `economic_hash` (prefix) |
|---|---|---:|---|---|
| 2026-09-21 12Z | 103 | 61,996,049 | `01f010b62f8dda5aad7fa006950b67fb7122cdf66576f8b6234703ca443b2518` | `970ce3f12f31abaa` |
| 2026-09-23 06Z | 102 | 31,463,198 | `70a5be23492284605e7e55f6a3c7f97719137bda9face31d7637e2ca464855f4` | `47944f4023770191` |
| 2026-09-23 18Z | 108 | 43,901,645 | `48a3a27589fa7f1e71a3c886541fe4978b08a1e02071d51e154b50370bd08f22` | `6fff0c9cc48c97ad` |
| 2026-09-25 12Z | 107 | 29,460,452 | `f8742da9ab5062fae01f4b9af7ada8c50d525a289e88b13f54a465f8bc55ec1a` | `fecd3b0f9ca8aed0` |
| 2026-09-25 18Z | 104 | 30,920,227 | `c7ab648df80ebbf49c9930f74ec21aa723b2894caec8caa0814ffc6e4ea74564` | `dcd8a2e0b0494703` |
| 2026-09-26 00Z | 101 | 24,657,579 | `5a2090e5e8c91632ddde8919e939508bcb88aa5e4b935dc5511869b9b2905ff8` | `2c898c08349493fd` |
| 2026-09-26 06Z | 106 | 17,694,307 | `5e91284203e155b572b30775b0c2032784a55f884068366ae473d40f96125121` | `8cf0ddd32791c280` |
| 2026-09-28 00Z | 105 | 31,342,971 | `9ea5bdb7d115b1d2a5f991e018ca47be0c027a1e42c43e46fef7f036c14257a5` | `65aa09054b2209a0` |

Six-hour runs of the official windows recorded with the frozen build (original seeds); the two marked ✓ were
reproduced bit for bit with this repository's build:

| Window | Seed | 6 h events | `log_hash` (prefix) | `economic_hash` (prefix) |
|---|---|---:|---|---|
| 2026-09-21 12Z | 103 | 1,903,550,312 | `6c6730946a4217ae` | `7b3a45c0d86416b9` |
| 2026-09-23 18Z | 108 | 1,028,328,612 | `079e51648f607980` | `2f46e0828d086ae8` |
| 2026-09-25 18Z | 104 | 812,406,859 | `227f1e2b446ed903` | `8bc4a09a773bfdaf` |
| 2026-09-26 00Z ✓ | 101 | 703,522,070 | `d1398f6749e2f044` | `19eab790027aa481` |
| 2026-09-26 06Z ✓ | 106 | 659,560,464 | `070032bc70893bd6` | `96ad3ce5fadc702d` |
| 2026-09-28 00Z | 105 | 1,493,113,559 | `9154e7ce34aa4dd3` | `0935e8da3d0ef8a4` |

The synthetic configuration has pinned hashes in `crates/marketlab-v11/tests/regression.rs`. Platform and
determinism caveats are those of the 1.0 card.

## 3. Evidence

Full detail: [COMPARISON-v1.0-v1.1.md](COMPARISON-v1.0-v1.1.md), [VALIDATION-v1.1-6H.md](VALIDATION-v1.1-6H.md).

| Evidence | Result | Caveat |
|---|---|---|
| D, distance to the real market over 113 one-hour terms, calibration blocks | 1.193 against 1.468 for 1.0 (Δ −0.275 [−0.317, −0.224]) | in sample; −0.186 without the 12 floored terms |
| D, single validation 6–15 Oct | 1.219 against 1.494 (Δ −0.275 [−0.325, −0.227]) | pre-registered as informative: it could not reject 1.1 |
| J, objective of the 1.0 calibration | 930.4 against 934.2 (calibration), 946.1 against 954.4 (6–15 Oct) | small change |
| Acceptance | conditional | depends on an amendment (sign of the intervention test) written after seeing the screening of V2c; 1.1 would not pass the bar applied later to its rivals |
| Hard constraints, 6–15 Oct (74 one-hour pairs) | \|mid − V\| > 1.2 bp in 2/74 (1.0: 0); tracking +0.033 bp [+0.002, +0.067] worse | not met in every pair |
| Official windows, 6 h | x_dev 19/21 (same as 1.0 with the same analyser); validity pass; **IRF(60) 1.023 [1.014, 1.033], a formal FAIL** | in sample |
| Six-hour validation, 180 windows, OOS 16 Oct – 7 Nov | domain **not confirmed**: A1 (price-band artefact, as 1.0) and **A8: 78/83 ≤ 1.2 bp, 3 windows above 5 bp, maximum 16.2 bp** (1.0: 79/83, max 1.63) | the decouplings are absent from the real market and from 1.0 on the same seeds |
| Six-hour paired comparison, OOS | mixed: better beta(1 s) and corr_r10; worse mean \|z\|, \|mid − V\|, post-only (+3.8 %) | 9 measures, no multiplicity correction |
| C2ST, calibration blocks | ladder `D` 0.0055 against 0.0060, entirely through `ref_corr_1s`; multivariate AUC saturated for both | in sample; effect of the order of seed noise |
| Criteria v2, post hoc | market conditions do not hold (A8, and F0-2 out in 29 %) | not a validation |

## 4. Use and do not use

**Use it** to study how a fast arbitrage layer changes the spot's response to the perpetual (pass-through, lead-lag
strategies, the effect of the arbitrageurs' inventory cap), always **next to 1.0** and with paired seeds, and as a
starting point for further model work. Even there, the lead-lag strategy still earns about 2.4× what it earns in the
real market, and the market maker's adverse selection is still too low.

**Do not use it**:

- as the reference model, or to claim results more realistic than those of 1.0;
- for anything that 1.0 cannot do either (section 4 of [MODEL-CARD.md](MODEL-CARD.md): absolute P&L, large orders,
  permanent impact, depth- or queue-sensitive results, stress, multi-day horizons, other assets);
- for **basis-sensitive strategies in active markets**: the spot can drift several bp from V for hours (about 2 % of
  six-hour windows, all active weekdays);
- for **lead-lag below about 400 ms** (as for 1.0): the real spot co-moves with the perpetual within the same 100 ms
  (cc(0) 0.64); the 1.1 spot lags by 200 ms or more (cc(0) 0.11), and the peak of its cross-correlation could not be
  located (it is at or beyond the edge of the measured lags);
- for horizons around 60 s where the over-reaction matters (IRF(60) 1.02 against 0.98 real).

## 5. Known defects

- Slow decouplings in active markets (A8), cause not diagnosed; the hypothesis that the arbitrageurs' slow basis
  follows the drift is untested.
- IRF(60) above 1 in every segment.
- Post-only rejections of the market makers +3.8 %; the post-only proxy reaches 15.4–15.7 in the most active
  calibration block (1.0: 14.9; validity limit 10).
- Arbitrageur volume share above 0.60 in 10 of 180 six-hour windows (mean 0.28); their per-agent inventory cap binds
  in 94 % of windows, so the model depends on that parameter.
- Book beyond 1 bp still almost empty; same-100 ms co-movement still far from the real one; maker adverse selection
  still too low (hit rate 0.27 against 0.05 real).
- Seeds: one seed per window in the six-hour validation; whether the decouplings depend on the seed is unknown.
