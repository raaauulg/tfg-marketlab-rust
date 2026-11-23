# Formal calibration of the reference model

This document describes the pre-registered calibration of the C99H1 reference model on the Rust engine, carried out
before the 1.0 release, and what it found. Its outcome is the reason why **MarketLab 1.0 ships C99H1 with every
parameter unchanged**: no candidate found by the calibration improved on it where it matters. The model itself is
described in [MODEL-C99H1.md](MODEL-C99H1.md) and its domain of validity in [MODEL-CARD.md](MODEL-CARD.md).

All numbers come from the calibration record of the project. The data used (Binance BTCUSDT spot order-book captures
and BTCUSDT perpetual `aggTrades`) are not redistributed, so the runs below cannot be repeated from this repository
alone; the method, the code paths and the engine are the ones in this repository.

## Summary

- **What was done.** A simulated-method-of-moments (SMM) calibration of C99H1, plus one optional deep-liquidity group
  (called E1 below), with the engine frozen: an inventory of 19 parameters, a Morris screening down to 10 free
  parameters, constrained Bayesian optimisation (49 candidates evaluated on 12 one-hour blocks with common random
  numbers), confirmation on 42 calibration blocks, an uncertainty study (20 seeds, sandwich covariance), a single
  evaluation on 37 later blocks (6 to 15 October 2026) and on 8 reference six-hour windows, and long runs of 1, 4 and
  14 simulated days.
- **Result.** No candidate satisfied all the hard constraints in the confirmation stage, and the best informative
  candidate, θ̂, is worse than C99H1 where it matters: 15 of 21 stylised-fact criteria within band against 18 of 21,
  and worse queue size at the best price (F0-1), sign persistence (sign_acf_10_100), mid-jump size (F0-2) and
  tracking of the reference value V. θ̂ does improve the SMM objective (J −36 % on calibration blocks, −35 % on
  validation blocks, almost entirely through depth within 1 bp), the post-only rejection risk (−31 %) and, slightly,
  the 1-second pass-through (beta 0.48 against 0.44; real 0.76). C99H1 therefore remains the reference model.
- **Findings about the model.** Book depth and book cohesion (F0-2) conflict when agents place orders relative to the
  best price; the regime-dependent error (sign_acf, F0-1) is already present in C99H1; and C99H1 also decouples from V
  for hours in multi-day runs (up to 95 bp mean in one six-hour weekend block), ending a 14-day run about 3 % below
  the perpetual without recovering. Six-hour windows do not show this.

## 1. The model

MarketLab simulates a Binance-like BTCUSDT spot market as a discrete-event system: price-time priority, 0.01 USDT
ticks, 1e-5 BTC lots, integer nanoseconds, deterministic given the configuration and the seed. The only exogenous
price information is the replay of real BTCUSDT perpetual trades (the process V). C99H1 is a population of 365
agents in 9 groups (`zi` 150, `noise` 40, `mm` 15, `fund` 10, `arb` 1, `mmq` 9, `qj` 100, `rs` 10, `tf` 30; see
[MODEL-C99H1.md](MODEL-C99H1.md)), designed by hand on 8 six-hour windows of September 2026. During the calibration
the engine was not modified: one binary was used throughout, and every candidate is only a configuration plus a
behaviour sidecar.

**Endogeneity rules** (hard constraints, not traded off in the objective): the quoting agents (`mm`, `mmq`) never read
the level of V (their anchor is a 300 s EMA of the public mid); they only see perpetual increments, with a partial
gain (< 1) and a delay of at least 100 ms; every path from V to an agent has at least 100 ms latency; only traders
(`fund`, `rs`, `arb`) may read V.

**Known weaknesses of C99H1 that motivated the calibration:** pass-through beta(1 s) of about 0.45 against 0.70 real
(mean over one-hour blocks, 21 September to 5 October; 0.761 pooled over the 4 days of the reference windows); an
empty book beyond about 1 bp (the placement offsets of `zi`/`qj` come from the real top-20 grid and end at 1.18 bp);
queue at the best price F0-1 of about 5.1 BTC against about 3 real; low sign_acf_10_100; and a post-only rejection
ratio of the market makers that grows with volatility (9.67 against a validity limit of 10 in the most active
reference window, 21 September 12Z).

## 2. Data and partition

- **Real spot**: Binance BTCUSDT depth diffs, snapshots and trades, 21 September to 15 October 2026. **Perpetual**:
  complete BTCUSDT `aggTrades` over the same period, verified against the published checksums. No other symbol and
  no other period was used.
- A few six-hour intervals were excluded from the calibration and validation blocks (two of the 8 reference windows
  read an excluded hour at start-up and enter only the descriptive comparison of section 8). A simulated block is excluded if the interval
  [start − 1 h, end) touches an excluded interval, because the perpetual loader reads the hour before the start.
  After an excluded interval with no later snapshot, the real book is rebuilt "cold" from diffs only; checked against
  the snapshot path on 22 blocks, every moment is identical except depth (maximum error 0.27 % at 5 bp).
- **Partition** (fixed in the pre-registration):
  - *Calibration*: the 42 constructible six-hour blocks (00/06/12/18Z) from 21 September to 5 October; each block is
    simulated for 1 h from its start and compared with the matching real hour. The weighting matrix uses the 299 real
    one-hour blocks of the same period.
  - *Validation*: the 37 constructible blocks from 6 to 15 October. Their real moments were computed once and only
    read in the validation stage.
  - *Comparison with C99H1*: the 8 reference six-hour windows with the original seeds.
  - *Regime*: each block is classified by λ = perpetual `aggTrades` per second; the cut points are the terciles of the
    calibration blocks (7.93 and 12.60 per second): quiet / medium / active (14/14/14 in calibration; 12/11/14 in
    validation).

## 3. Per-block configuration and perpetual quality checks

The block configuration builder reproduces the procedure used for the reference windows, and was checked by
rebuilding two of them exactly (21 September 12Z and 26 September 00Z: start price, `base_ticks` −4061/−4290, λ,
`qj` wake median, `arb` balance and the intensity multipliers identical):

- start price = mid of the real book rebuilt at the block start (snapshot plus diffs);
- `base_ticks` (offset of the perpetual relative to the spot, in ticks, used by `fund`) measured over the block;
- intensity-coupling file (β 0.449, cap 2.53, 60 s window) built from the perpetual of the block and normalised to
  mean 1 over the block (a declared convention: it uses the future of the block);
- `qj` wake median = 0.3 · (λ / 12.7)^0.449, `arb` balance = 5000 × start price;
- a block is not constructible if [start − 1 h, end) touches an excluded interval, if it precedes the start of the
  capture, or if the strict loader finds an unrecorded break in the spot data (6 cases).

Per-block perpetual checks: number of `aggTrades`, largest gap between trades, fraction of seconds without a trade;
flags `low_activity` (λ < 0.5 × median: 26 September 00/06Z, 3–4 October, 10–11 October) and `gap` (> 30 s: none).

## 4. Moments, transformations and weighting

K = 17 moments, computed with the **same functions** on real and simulated data over [start + 600 s, end):
beta_1s and beta_10s (perpetual-to-spot pass-through, 10-minute sub-blocks), F0-1 (queue at the best price, BTC,
median; log), depth within 1/5/10 bp (log10 USDT), sign_acf_10_100, sign_acf_1, acf1_r10s, acf_abs_r10s_1_30, vol_60s
(log), spread_1tick (log(1 − f)), mid_static_1s, F0-2 (median mid jump, ticks; log), trades per hour (log), fills per
event and the coefficient of variation of durations.

**SMM objective** (McFadden 1989; Duffie and Singleton 1993; for agent-based models: Fabretti 2013, Grazzini and
Richiardi 2015, Platt 2020). For each block b, d_b(θ) = T(m_sim(θ, b, s_b)) − T(m_real(b)) and
J(θ) = (1/B) Σ_b d_b' Σ⁻¹ d_b, with Σ = D_B^{1/2} R_B D_B^{1/2} + Σ_S: D_B are the real between-block variances
(winsorised at 1/99 %), R_B the Ledoit and Wolf (2004) shrunk correlation of the complete blocks, and Σ_S the
between-seed covariance of C99H1 (pilot: 5 windows × 4 seeds, 19 valid runs). Resulting scales (sd_B): beta_1s 0.086;
F0-1 0.25 (log); depths 0.076 / 0.056 / 0.055 (log10); sign_acf_10_100 0.087; vol_60s 0.60 (log). Real depth varies
little between blocks (±13 %) while the C99H1 book is an order of magnitude thinner, so **J is dominated by depth**
(z ≈ −15 to −21). With a perfect match E[J] would be of the order of K = 17, but not exactly: Σ_B is the unconditional
between-block variance, not the covariance of d_b, so J is not χ²-distributed (nor would Hansen's 1982 J-test
statistic be).

**Hard constraints** (outside J; a candidate is infeasible if it fails on any block): zero taker volume of `mm`/`mmq`;
predicted post-only ratio ≤ 8 (ratio_b(θ) = R_b(C99H1) · rejections_mm(θ, b) / rejections_mm(C99H1, b) with the same
seed, where R_b comes, outside the reference windows, from the fit log R = −2.332 + 2.217 log vol_60s of the real
six-hour block); spread_1tick ≥ 0.995; F0-2 ≥ 100 ticks (real: p1 = 122, p50 = 266); mean |mid − V| ≤ 1.2 bp; a valid
run. C99H1 itself is deliberately infeasible (9.67 on 21 September 12Z): a 20 % margin below the validity limit of 10
was part of the goal.

**Common random numbers**: every candidate uses the same seed on each block (7000 + block index), so differences
between candidates do not carry the seed noise of the block.

## 5. Search techniques

1. **Inventory**: 19 parameters with range and scale fixed before any run: 16 of C99H1 (quoters, `zi`, `qj`, `rs`,
   `tf`, `fund`) and 3 of the E1 extension (a deep group of 40 passive limit-order agents, appended at the end of the
   population so that the random streams of the existing agents do not change). Everything fixed by the endogeneity
   rules is outside the space (midema anchor without the level of V, gain_long2 = 0.97, delays ≥ 100 ms, only
   `fund`/`rs`/`arb` read V), and gain_fast ≤ 0.95.
2. **Global sensitivity screening, Morris elementary effects** (Morris 1991; Campolongo et al. 2007; Saltelli et al.
   2008): p = 4 levels, Δ = 2/3, r = 4 trajectories (80 points × 2 blocks, one active and one quiet, 1 h, common random
   numbers). Measures: μ* of J and μ* of each moment in sd_B units; noise floor of each moment estimated from Σ_S.
   Selection rule: the top 6 by μ*_J, then those flagged by the known weaknesses, up to 10. Morris was preferred to
   Sobol indices for budget reasons: with 19 parameters, Saltelli's estimator needs N(k + 2) ≈ 2,000 runs for stable
   indices; Morris gives an approximate ranking with 160.
3. **Global search, constrained Bayesian optimisation** (Jones et al. 1998; Snoek et al. 2012) in the unit cube of the
   10 selected parameters: an initial randomised Sobol design of 16 points plus the C99H1 point (E1 at the centre); a
   Gaussian process with a Matérn ν = 2.5 ARD kernel plus white noise on log J; one Gaussian process per constraint
   margin (worst block) and P(feasible) = Π Φ(−μ_k/σ_k) (Gardner et al. 2014; Gelbart et al. 2014); acquisition
   expected improvement × P(feasible), or P(feasible) alone while no feasible point exists; batches of 8 by "kriging
   believer" (Ginsbourger et al. 2010) over 8,192 Sobol candidates plus local perturbations of the 5 best. Up to 4
   rounds, with early stopping after 2 rounds improving the best feasible J by less than 1 %. CMA-ES (Hansen 2016)
   was ruled out: at 12 runs of about 4 minutes per evaluation, its minimum population (about 10 for d = 10) leaves
   very few generations in the budget, while a surrogate uses each evaluation better (Lamperti et al. 2018 also use
   learned surrogates, though XGBoost classifiers with active sampling rather than a Gaussian process).
4. **Low fidelity to explore, high fidelity to confirm**: the search uses 12 blocks (4 per λ tercile) × 1 h × 1 seed;
   the confirmation re-runs the 3 best candidates and C99H1 on the 42 calibration blocks × 1 h with new seeds.
5. **Uncertainty and identifiability** at θ̂: 20 seeds × 5 windows (noise of J and of the moments); Jacobian G of the
   mean deviation with respect to the parameters (forward differences of 0.05 in unit-cube units, common random
   numbers); SMM sandwich covariance V = (G'WG)⁻¹ G'W Ω W G (G'WG)⁻¹ / B; 95 % intervals, correlations and singular
   values of W^{1/2} G.
6. **Validation**, done once: θ̂ and C99H1 on the 37 validation blocks, the paired per-block difference of J with an
   i.i.d. bootstrap over blocks (Efron and Tibshirani 1993; the lag-1 autocorrelation of the differences is −0.12, so
   the moving-block bootstrap of Künsch 1989 was not needed); and the 8 reference six-hour windows with the same
   stylised-fact bands as the original model.

## 6. Search history

1. **Pilots**: plumbing checks, a test of E1 (log-normal offsets broke F0-2, so uniform offsets with a 0.6 bp floor
   were adopted before the screening) and the seed noise of C99H1 (5 windows × 4 seeds, 19 valid runs, which gives
   Σ_S).
2. **Morris screening** (160 one-hour runs): ordered by μ*_J, deep_size (770) ≫ quote_notional (139) > deep_lo_bps
   (101) > deep_width_bps (46) > zi_wake (38) > snap_ticks (35) ≈ rs_p_start (35) > gain_fast (31) > qj_wake_scale
   (29) > D_ticks (28) > … > tf_m_scale (10). Depth dominates J, so the E1 parameters and the quote size lead the
   list. Selected: deep_size, quote_notional, deep_lo_bps, deep_width_bps, zi_wake, snap_ticks, rs_p_start, gain_fast,
   qj_wake_scale and D_ticks. Fixed at their C99H1 values: gain_hl_ms, perp_delay_hi_ms, herd_phi, block_p,
   zi_left_behind, zi_p_cancel, zi_meta_alpha, tf_m_scale and fund_thr_scale. Robustness: the pre-registered
   threshold of 0.5 sd_B for flagging lies below the noise floors (beta_1s 0.70, sign_acf_10_100 0.64, spread_1tick
   0.92, F0-2 0.52 sd_B), so 17 of 19 parameters were flagged and the selection is in practice the top 10 by μ*_J with
   only 4 elementary effects per parameter. The first 4 are clearly separated; places 5 to 12 (μ*_J 38 to 25) are not
   distinguishable, so the boundary between free and fixed parameters is arbitrary in that region.
3. **Initial design** (17 points × 12 blocks): no feasible point. Points with a large E1 lower J to 201 (C99H1: 913)
   but break cohesion: F0-2 falls to 40–60 ticks (real p50 266), sometimes with |mid − V| > 1.2 bp. C99H1 only
   violates post-only (9.67). The optimiser could not handle a design without feasible points, and was corrected
   before round 1 (a declared amendment).
4. **Bayesian rounds 1 to 4** (32 candidates): round 1 looks for feasibility and finds 4 feasible points (best J
   760.6); round 2 improves to 612.4; round 3 explores the F0-2 boundary without new feasible points; round 4 gives the
   best, J = 548.5, and two other feasible points close to it (560.2 and 579.0). The pre-registered budget of 4 rounds
   was used up; early stopping did not trigger. The infeasible frontier is at J ≈ 500: **the F0-2 ≥ 100 constraint is
   the binding one**.
5. **Range boundaries**: the best points have quote_notional = 30,000 (maximum), snap_ticks ≈ 120 (minimum),
   rs_p_start ≈ 0.1 (maximum), deep_lo_bps ≈ 0.6 (minimum) and gain_fast between 0.88 and 0.95 (maximum, set by the
   endogeneity rules). The constrained optimum lies on the boundary of the pre-registered space in 5 dimensions (the
   four range limits above and the endogeneity cap of gain_fast); the ranges were not widened (that would change the
   pre-registration after seeing the data).

## 7. Results with uncertainty

**Parameters of θ̂** (informative candidate, not released) against C99H1, with 95 % intervals from the SMM sandwich
covariance. Intervals are clipped to the pre-registered range; † marks a point estimate on a range boundary, whose
true interval is not bounded on that side.

| Parameter | C99H1 | θ̂ | 95 % interval |
|---|---|---|---|
| deep_size (USDT, E1) | — | 1,302 | [752, 2,255] |
| quote_notional (USDT) | 20,000 | 30,000 † | [27,450, 30,000] |
| deep_lo_bps (E1) | — | 0.62 † | [0.60, 1.05] |
| deep_width_bps (E1) | — | 17.1 | [5.1, 20.0] |
| zi_wake (1/s) | 0.20 | 0.153 | [0.112, 0.209] |
| snap_ticks | 300 | 126 † | [120, 175] |
| rs_p_start | 0.04 | 0.10 † | [0.050, 0.100] |
| gain_fast | 0.77 | 0.948 † (cap 0.95) | [0.83, 0.95] |
| qj_wake_scale | 1 | 0.636 | [0.50, 0.85] |
| D_ticks | 300 | 402 | [184, 600] |

- **Seed noise**: J on the 5 reference windows with 20 seeds: 585.8 ± 6.6 (sd). The differences between the three
  best search candidates (548–579) are 1.8 to 4.6 times that sd, and the confirmation with new seeds reproduced their
  order (565.2 < 581.8 < 600.2). Against C99H1 (913) the difference is unambiguous. Seed noise per moment (sd_B):
  beta_1s 0.43, spread_1tick 0.57, F0-2 0.26, sign_acf_10_100 0.24, depth_5bp 0.10.
- **Identifiability (indicative)**: relative singular values of W^{1/2}G = 1, 0.72, 0.36, 0.29, 0.17, 0.16, 0.12, 0.11,
  0.085, **0.030**. The smallest (below the pre-registered 0.05) corresponds to the direction deep_width_bps (+0.63),
  D_ticks (−0.45), gain_fast (+0.34), rs_p_start (−0.31), which is weakly identified by these moments. Strong
  correlations: deep_width–D_ticks −0.95, rs_p_start–D_ticks +0.89, deep_width–rs_p_start −0.89,
  deep_width–gain_fast +0.86, deep_lo–gain_fast −0.82, deep_size–gain_fast +0.82.
- **Caveat.** G was estimated with forward differences and one common-random-number seed per block; with the measured
  seed noise, the noise of G is comparable to |G| in the rows of beta_1s, sign_acf and F0-2. The sandwich formula also
  assumes an interior optimum and a correctly specified model, while here J ≈ 580 against ≈ 17, θ̂ is not the
  minimiser, and 5 parameters sit on or next to a boundary, marked † in the table (the misspecification terms of Hall
  and Inoue 2003 are not added).
  The intervals, correlations and the 0.030 singular value are therefore an indicative local curvature, not reliable
  inference.
- **Moments** (confirmation, 42 blocks, z̄ = mean error in sd_B), C99H1 → θ̂: beta_1s −2.41 → −2.14; F0-1 +2.07 →
  +2.79; depth_1bp −1.72 → +0.63; depth_5bp −15.2 → −11.1; depth_10bp −21.2 → −15.5; sign_acf_10_100 −2.74 → −3.48;
  F0-2 +1.04 → −1.12; vol_60s −0.04 → −0.01; spread_1tick +0.90 → +0.92. J: 915.9 → 581.8.

## 8. Validation

The confirmation stage (42 calibration blocks, new seeds) left no feasible candidate, so by the pre-registered rule
no calibrated candidate could be adopted. The validation was run anyway with θ̂ (fixed before the validation data were read: the
candidate with the lowest confirmation J whose only violation is the post-only margin), as an informative analysis.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/calibration-validation-z-dark.svg">
    <img src="assets/calibration-validation-z-light.svg" alt="Mean standardised error per moment on the 37 validation blocks, C99H1 and the candidate θ̂" width="820">
  </picture>
</p>

**Validation blocks** (6 to 15 October; 37 blocks × 1 h, seed 7300 + i, θ̂ and C99H1 with the same seed):

- Validation J: θ̂ 618.0 against C99H1 949.0; mean paired difference −331 (95 % i.i.d. bootstrap interval over
  blocks [−357, −302]). The improvement is almost all depth: z̄ of depth_1bp +0.23 against −2.11, of depth_5bp −11.8
  against −15.9, of depth_10bp −16.2 against −21.8.
- Worse out of sample with θ̂: F0-1 (z̄ +1.99 against +1.31), sign_acf_10_100 (−3.41 against −2.74), sign_acf_1
  (−1.32 against −0.47), F0-2 (−1.34 against +0.90) and trades per hour (−0.51 against +0.11). beta_1s is unchanged
  (−2.44 for both).
- Constraints: θ̂ violates F0-2 < 100 in 5 blocks of the 10–11 October weekend (minimum 50.5), predicted post-only
  8.2–9.9 in 4 active blocks, |mid − V| 1.65 bp in one block and spread_1tick 0.994 in one block. C99H1, with the same
  seeds, violates post-only in 4 blocks with predicted values 12.2–13.7 (extrapolated beyond the volatility range of
  the fit) and F0-2 in one block (88.5).
- By tercile (J of θ̂ / C99H1): quiet 513 / 894, medium 631 / 992, active 698 / 963.

**Eight reference six-hour windows** with the original seeds, same local analysis and bands:

| Measure | Real / band | C99H1 | θ̂ |
|---|---|---|---|
| Stylised-fact criteria within band (of 21) | — | **18** | **15** (new failures: F0-2 5/8, fills_per_event 8/8, notional_median 8/8) |
| Validity (a check firing in ≥ 2 windows) | — | none | none (one firing of mid_v_20bp_60s) |
| Post-only ratio over 6 h, maximum (limit 10) | — | 9.31 | 6.46 |
| beta(1 s) pooled (95 % CI) | 0.761 | 0.443 [0.428, 0.455] | 0.480 [0.464, 0.494] |
| beta(10 s) / beta(60 s) | — | 0.842 / 0.952 | 0.862 / 0.962 |
| Impulse response at 60 s | ≤ 1 | 0.999 | 0.996 |
| Quoter gain at 1 s (upper CI < 0.95) / 60 s (≤ 0.99) | — | 0.560 (0.583) / 0.965 | 0.667 (0.693) / 0.982 |
| Impact battery, points within the real band (of 7) | — | 3/7 | 3/7 |
| Cohesion out of band: spread_1tick / F0-2 / mid_static | — | 3 / 1 / 0 | 3 / 5 / 2 |
| Market-maker taker volume | 0 | 0 | 0 |
| Tracking: median \|sim − real\| of \|mid − V\| over 600–1800 s | prototype 0.19 | 0.165 | 0.367 |

θ̂ would not have been released even if the normal path had reached this stage (15 < 17 criteria within band, and
mid_static out of band in 2 windows). One lesson of method: `notional_median_usdt` and `fills_per_event_mean` go out
of band in all 8 windows with θ̂. The first had been left out of J on the argument that the input size grids fix it;
that argument fails once the rates of `rs`/`zi`/`qj` change and E1 is added. **Every validation criterion should be
in J or in the constraints**, even when the parameter space seems not to affect it.

## 9. Regime-conditional calibration

Terciles by perpetual λ (cut points 7.93 and 12.60 `aggTrades`/s, fixed on the calibration blocks before the
search).

- **Single-parameter-set test** in the confirmation: it fails for θ̂ (sign_acf_10_100: z̄_active − z̄_quiet = −1.55,
  t = −4.5; F0-1: +1.16, t = 3.5) and for the other two candidates, **and also for C99H1** (sign_acf_10_100: −2.03,
  t = −5.7). The regime error is therefore already in C99H1 and is not created by the calibration: on active days the
  real sign persistence is higher than the model's, and the model's excess queue at the best price grows with
  activity (z̄ of F0-1 for C99H1: +1.55 quiet → +2.40 active). The predicted post-only ratio in the active tercile
  exceeds the 8 margin on one block (10.6 θ̂; 14.9 C99H1).
- **Regime-dependent parameters** would need 1–3 parameters with a log-linear form in an observable activity variable
  (the perpetual trade rate over a past window, with at least 100 ms delay). The C99H1 agents have no such input and
  the calibration was not allowed to change the engine, so they are **not implemented**; natural candidates are the
  `qj` rate (sign persistence) and the size of E1 (F0-1 and F0-2).
- **Regime presets**: the best candidates per tercile differ by less than the noise, and no preset is feasible on all
  the blocks of its tercile. Manual scenarios (injected events, hand-changed parameters) are stress analysis, not
  validated realism.

## 10. Long runs

Continuous runs with a single configuration (start price, `base_ticks` and intensity over the whole duration),
analysed by six-hour blocks against the real blocks. Since no calibrated candidate was adopted, the calibrated side uses θ̂.

| Run | Period | Seeds | Six-hour blocks with mean \|mid − V\| > 1.2 bp | Max mean \|mid − V\| (bp) |
|---|---|---|---|---|
| L1 C99H1 | 14 Oct 00Z, 24 h | 3 | 0/12 | 0.7 |
| L1 θ̂ | same | 3 | 6/12 | 12.3 |
| L2 C99H1 | 10 Oct 00Z, 96 h (includes the 10–11 Oct weekend) | 2 | 10/32 | 70.5 |
| L2 θ̂ | same | 2 | 11/32 | 27.2 |
| L3 C99H1 | 2 Oct 00Z, 336 h | 1 | 25/56 | 294.2 |

- No run leaves one side of the book empty (fraction of seconds with an empty side ≈ 0) and there are no numerical
  blow-ups. The net inventory of the market makers stays bounded (maximum |net| at the end of a block 8–46 BTC for
  C99H1, 17–34 BTC for θ̂).
- **Decoupling of the spot from V.** C99H1 is stable in L1 (|mid − V| ≤ 0.7 bp in all 12 blocks), but in L2 it has
  episodes with mean |mid − V| > 1.2 bp in 4 and 6 of 16 blocks; with the second seed it reaches 70 bp mean on a quiet
  weekend block (λ ≈ 3/s) and recovers only when activity returns. The measured basis (mid − perpetual) follows the
  decoupling: the spot stops following the perpetual's moves for hours; the perpetual level does not change. **This
  is the main finding of the long runs**: the stability seen in six-hour windows does not hold over days, for either
  model. Cause not isolated.
- **L3 (14 days, 56 blocks)**: a short episode on 5 October (16–17 bp), a long one from 9 October 12Z to 12 October 06Z
  (up to 95 bp block mean, sustained over the weekend) and, at the end, a drift that does not recover: 85, 188 and 294
  bp in the last blocks (about 3 % of the price; the measured basis goes from +4.7 to −289 bp, so the spot lags the
  perpetual). Hypothesis, not verified: the quoters follow the perpetual only with partial gain and without the level
  of V, so each move leaves an error (1 − gain) that only the traders who read V (`fund`, `arb`) correct; when the
  perpetual trends for long, that force is not enough. The other L3 blocks behave like L1/L2 (F0-2 ≥ 250, z_rms
  6.2–8.4, net market-maker inventory ≤ 37 BTC).
- **Moments per block**: the per-block root-mean-square error over the 17 moments (z_rms) is stable in time, 6.6–6.9
  for C99H1 and 4.4–5.5 for θ̂ (because of depth), with no trend in duration; z̄ of beta_1s −2.4 to −3.0 for both.
- **Long-horizon stylised facts** (Cont 2001): the hourly and daily volatility of the simulated spot matches the
  perpetual's (1 h: 29–33 bp against 29–31 bp; daily in L2: 201–209 against 209 bp), and intraday volatility
  seasonality follows the perpetual (correlation by UTC hour 0.94–0.999; number of trades 0.95–0.96). This is largely
  inherited, since V replays the real perpetual. The ACF of |r 1 min| decays slowly (L2 C99H1: 0.37 at 1 min, 0.22 at
  60 min, 0.10 at 6 h, 0.05 at 1 day).
- **Cost**: 24 simulated hours took 0.6–0.9 h of wall time and 96 h took 1.4–3.0 h on a shared host; simulator memory
  grows linearly with duration (about 16–25 MB per simulated hour; L3 peaked at 7.6 GB).
- **Limitations**: one configuration per run (constant `base_ticks`, while over 14 days the real basis moves between
  −3,841 and −4,370 ticks from day to day); permanent impact is not validated (the spot re-levels to V + basis by
  construction).

## 11. Comparison with C99H1

| Aspect | C99H1 | θ̂ (not released) | Reading |
|---|---|---|---|
| J, calibration (42 blocks) | 915.9 | 581.8 | better, almost all through depth |
| J, validation (37 blocks) | 949.0 | 618.0 (Δ −331 [−357, −302]) | the improvement holds out of sample |
| beta(1 s) pooled, six-hour windows | 0.443 [0.428, 0.455] | 0.480 [0.464, 0.494] | slightly better; far from the real 0.761 |
| beta_1s per block (validation z̄) | −2.44 | −2.44 | unchanged |
| Depth 1/5/10 bp (validation z̄) | −2.1 / −15.9 / −21.8 | +0.2 / −11.8 / −16.2 | 1 bp solved; 5–10 bp still about 10× too thin |
| F0-1 (validation z̄) | +1.31 | +1.99 | worse |
| sign_acf_10_100 (validation z̄) | −2.74 | −3.41 | worse |
| F0-2 (validation z̄; constraint ≥ 100) | +0.90 | −1.34; < 100 in 5 blocks | worse; fails on the weekend |
| Stylised-fact criteria within band, 8 windows | 18/21 | 15/21 | worse |
| Post-only ratio, max over 6 h (limit 10) | 9.31 | 6.46 | better (−31 %) |
| Impact points within band (of 7) | 3/7 | 3/7 | same |
| Quoter gain 1 s / 60 s; market-maker taker volume | 0.56 / 0.965; 0 | 0.667 / 0.982; 0 | both comply |
| Tracking T(\|mid − V\| 600–1800 s) | 0.165 | 0.367 | worse |
| Long runs: six-hour blocks with \|mid − V\| > 1.2 bp | L1 0/12, L2 10/32, L3 25/56 | L1 6/12, L2 11/32 | both decouple over days |

With the engine frozen and the pre-registered parameter space, the formal calibration **does not produce a model that
improves on C99H1 where it matters**. It improves the SMM objective and the post-only risk a lot, but it does so by
adding depth (E1) at the expense of book cohesion (F0-2), the queue at the best price (F0-1), sign persistence and two
criteria that were not in J. Hence version 1.0 is C99H1 unchanged.

## 12. Limitations and open paths

- **Probable limits of the model**, at the evaluated points and under the constraints: (i) pass-through: during the
  search the mean one-hour beta reached 0.52 and 0.49 on two candidates, both infeasible by post-only (8.98 and 9.75),
  and some screening runs reached 0.65 on the active block; the data show a trade-off between pass-through and
  post-only risk, not a proven impossibility. The quoters' gain is capped by the endogeneity rules (gain_fast ≤ 0.95,
  where θ̂ already is), so the missing pass-through plausibly has to come from the traders (`rs`, `fund`, `arb`),
  which requires changing agents. (ii) Depth against cohesion: with zero-intelligence agents placing orders relative
  to the best price, a deep book and large mid jumps (real F0-2 ≈ 266 ticks) do not come together. (iii) Permanent
  impact is not validated.
- **The optimum is on the boundary** of the pre-registered space in 5 dimensions (four range limits and the gain_fast
  cap); the ranges were not widened.
- **Budget**: 49 candidates, 1 seed × 12 blocks × 1 h in the search; confirmation and validation with 1 seed per block.
- **Implementation errors found and declared** during the work: a validator rule (gain_fast ≤ gain_long), the
  optimiser's handling of designs without feasible points, and the key of the real six-hour block in the post-only
  reference; each was corrected through a recorded amendment before the affected stage.
- **What a better model would need** (with declared engine changes): an agent or rule that adds fast pass-through
  without reading the level of V; placement of the deep liquidity relative to the reference mid with a distance floor,
  so as not to compress F0-2; notional_median and fills_per_event inside J; regime parameters with an observable input.
  These are the subject of the [roadmap](../README.md#roadmap).

## 13. Reproducibility

The engine is deterministic: a run is regenerated bit for bit (same `log_hash`) from its configuration, its seed and
the binary, so each calibration run kept only its manifest (configuration, seed, binary hash, `log_hash`,
`event_count`) and its moments. The released model and its reference hashes are listed in
[MODEL-CARD.md](MODEL-CARD.md#2-reproduction).

## References

- Campolongo, F., Cariboni, J. and Saltelli, A. (2007). An effective screening design for sensitivity analysis of
  large models. *Environmental Modelling & Software*, 22(10), 1509–1518.
- Cont, R. (2001). Empirical properties of asset returns: stylized facts and statistical issues. *Quantitative
  Finance*, 1(2), 223–236.
- Duffie, D. and Singleton, K. J. (1993). Simulated moments estimation of Markov models of asset prices.
  *Econometrica*, 61(4), 929–952.
- Efron, B. and Tibshirani, R. J. (1993). *An Introduction to the Bootstrap*. Chapman & Hall.
- Fabretti, A. (2013). On the problem of calibrating an agent based model for financial markets. *Journal of Economic
  Interaction and Coordination*, 8(2), 277–293.
- Gardner, J. R., Kusner, M. J., Xu, Z., Weinberger, K. Q. and Cunningham, J. P. (2014). Bayesian optimization with
  inequality constraints. *Proceedings of the 31st International Conference on Machine Learning (ICML)*, PMLR 32,
  937–945.
- Gelbart, M. A., Snoek, J. and Adams, R. P. (2014). Bayesian optimization with unknown constraints. *Proceedings of
  the 30th Conference on Uncertainty in Artificial Intelligence (UAI)*, 250–259.
- Ginsbourger, D., Le Riche, R. and Carraro, L. (2010). Kriging is well-suited to parallelize optimization. In
  *Computational Intelligence in Expensive Optimization Problems*, Springer, 131–162.
- Grazzini, J. and Richiardi, M. (2015). Estimation of ergodic agent-based models by simulated minimum distance.
  *Journal of Economic Dynamics and Control*, 51, 148–165.
- Hall, A. R. and Inoue, A. (2003). The large sample behaviour of the generalized method of moments estimator in
  misspecified models. *Journal of Econometrics*, 114(2), 361–394.
- Hansen, L. P. (1982). Large sample properties of generalized method of moments estimators. *Econometrica*, 50(4),
  1029–1054.
- Hansen, N. (2016). The CMA evolution strategy: a tutorial. arXiv:1604.00772.
- Jones, D. R., Schonlau, M. and Welch, W. J. (1998). Efficient global optimization of expensive black-box functions.
  *Journal of Global Optimization*, 13(4), 455–492.
- Künsch, H. R. (1989). The jackknife and the bootstrap for general stationary observations. *The Annals of
  Statistics*, 17(3), 1217–1241.
- Lamperti, F., Roventini, A. and Sani, A. (2018). Agent-based model calibration using machine learning surrogates.
  *Journal of Economic Dynamics and Control*, 90, 366–389.
- Ledoit, O. and Wolf, M. (2004). A well-conditioned estimator for large-dimensional covariance matrices. *Journal of
  Multivariate Analysis*, 88(2), 365–411.
- McFadden, D. (1989). A method of simulated moments for estimation of discrete response models without numerical
  integration. *Econometrica*, 57(5), 995–1026.
- Morris, M. D. (1991). Factorial sampling plans for preliminary computational experiments. *Technometrics*, 33(2),
  161–174.
- Platt, D. (2020). A comparison of economic agent-based model calibration methods. *Journal of Economic Dynamics and
  Control*, 113, 103859.
- Saltelli, A., Ratto, M., Andres, T., Campolongo, F., Cariboni, J., Gatelli, D., Saisana, M. and Tarantola, S.
  (2008). *Global Sensitivity Analysis: The Primer*. Wiley.
- Snoek, J., Larochelle, H. and Adams, R. P. (2012). Practical Bayesian optimization of machine learning algorithms.
  *Advances in Neural Information Processing Systems 25 (NIPS 2012)*, 2951–2959.
