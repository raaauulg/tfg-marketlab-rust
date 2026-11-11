# MarketLab 1.0 against 1.1

> **Status.** 1.0 (C99H1) is the **reference model**. 1.1 (candidate V2c) is **experimental and not validated**.
> Neither is called validated: the only test that can give that label is the sealed holdout of 8–30 November 2026,
> pre-registered and pending ([CRITERIA-REVIEW.md](CRITERIA-REVIEW.md), section 4).

1.1 is the 1.0 population plus 10 latency-arbitrage takers that read the perpetual with about 5 ms of latency
([MODEL-CARD-v1.1.md](MODEL-CARD-v1.1.md)). Every comparison below is **paired**: the two models run on the same windows
and seeds, and the difference is taken window by window (or block by block). Δ = 1.1 − 1.0. All numbers come from
recorded runs of the research repository; this repository holds the code and configurations, not the raw outputs.

## 1. In one table

| Evidence | Sample | 1.0 | 1.1 | Reading |
|---|---|---|---|---|
| D, distance to the real market (113 terms) | 42 one-hour calibration blocks × 3 seeds (in sample) | 1.468 | 1.193 | 1.1 closer: Δ −0.275 [−0.317, −0.224] |
| D, same | 37 one-hour blocks of 6–15 Oct × 2 seeds (single validation) | 1.494 | 1.219 | holds: Δ −0.275 [−0.325, −0.227] |
| J, objective of the formal calibration | calibration blocks | 934.2 (913.5 corrected) | 930.4 (906.6 corrected) | slightly lower; worst \|z\| change F0-2 +0.095 |
| J, same | 6–15 Oct | 954.4 | 946.1 | slightly lower; worst \|z\| change F0-2 +0.064 |
| High-frequency battery items within the real band | 6–15 Oct | 48/117 | 60/117 | 1.1 better |
| C2ST ladder `D` (full feature set, 60 s) | 37 calibration blocks × 3 seeds (in sample) | 0.0060 | 0.0055 | "1.1 less distinguishable", entirely through one feature (`ref_corr_1s`); same order as seed noise |
| C2ST multivariate AUC | same | 0.992 | 0.994 | saturated for both: not informative |
| Six-hour domain, pre-registered (A1 ∧ A2 ∧ A4 ∧ A8) | 83 OOS windows | not confirmed (A1, A4; A8 holds by one window, 79/83) | **not confirmed (A1, A8)** | 1.1 fails A8 through a genuine model error |
| Six-hour paired comparison, 9 main measures | 83 OOS windows | — | 2 better, 4 worse, 3 no difference | **mixed** |
| Criteria v2 (post hoc), market conditions | 83 OOS windows | would hold, at the edge (P 0.41) | do not hold (P 0.02) | not a validation |

## 2. One-hour distances: D and J

- **D** = mean of \|log(sim/real)\| over 109 items of the high-frequency battery that have a real reference and 4
  terms of the strategy control (the full version of the screening score of the 1.1 study). **J** = the objective of
  the formal calibration of 1.0 ([CALIBRATION.md](CALIBRATION.md)), over its moments; the acceptance of 1.1 also required
  that no mean \|z\| worsens by more than 0.5 sd.
- **Calibration confirmation** (42 blocks × 3 seeds, 882 runs): D 1.468 → 1.193, Δ −0.275 [−0.317, −0.224]; J 934.2 →
  930.4 (906.6 against 913.5 after the depth-measurement correction, which samples depth up to 9,500 ticks instead of
  500 and changes no hash).
- **Single validation, 6–15 October** (37 blocks, pre-registered as informative only: 1.1 was final whatever its
  result, so this test could not reject it): D 1.494 → 1.219, Δ −0.275 [−0.325, −0.227]; J 954.4 → 946.1; battery 48 → 60
  of 117 items within band; beta(1 s) 0.419 → 0.486 (real 0.644); lead-lag strategy sim/real 2.65 → 2.39 (still far above
  1); maker hit rate 0.276 → 0.271 (real 0.046: adverse selection still too low).
- **Caveats.**
  - 12 of the 113 terms sit at the floor \|log 0.01\| in some model; six nearly redundant items of the response to
    perpetual jumps contribute −0.15 of the −0.275. **Without the floored terms the improvement is −0.186 (calibration)
    and −0.178 (validation)**; that the improvement has the same size in calibration and validation is largely
    mechanical, not a proof of robustness.
  - **The acceptance of 1.1 depends on an amendment written after seeing its screening** (the sign of the intervention
    test was corrected after the screening value was known, before the confirmation results were read). Under the
    original criterion, V2c does not pass that test.
  - **1.1 would not pass the bar applied later to its rivals** (post-only proxy < 10 and a tracking limit); a rival
    with a better screening D was rejected under that bar and not re-tested.
  - Hard constraints in the 6–15 October validation: \|mid − V\| > 1.2 bp in 2 of 74 block-seed pairs for 1.1 (0 for
    1.0); mean tracking worse, +0.033 bp [+0.002, +0.067]; spread_1tick < 0.995 in 2/74 pairs (1.0: 1/74).

## 3. C2ST (classifier two-sample test, informative)

Pre-registered before any simulated value was computed; 37 one-hour calibration blocks, 3 seeds per block shared by
both models, the classifier and feature extractor of the research evaluation tool unchanged.

- **Main reading** (Δ of the ladder score `D`, full set, 60 s): 0.0060 → 0.0055, Δ −0.0005 [−0.0008, −0.0003]; lower in
  27 of 37 blocks. By the pre-registered rule, "1.1 less distinguishable".
- **The whole effect comes from one feature, `ref_corr_1s`** (the 1 s correlation of the spot mid with the perpetual).
  Without it, Δ = +0.00006 [−0.00009, +0.00021], no difference (post-hoc sensitivity). The `book`, `flow` and
  `relative activity` families do not move; the distance without floor and the count of indistinguishable features do
  not change.
- **Seed noise of the same order:** a placebo within 1.0 (one seed set against the other two) gives Δ −0.0003
  [−0.0007, +0.00004].
- **The multivariate C2ST is saturated** (pooled AUC 0.992 / 0.994, percentile 100 against a real-against-real floor of
  median 0.49), driven by the book family (`touch_q_change_rate` separates completely in about 90 % of runs). It does
  not rank models.
- **In sample:** 1.1 was selected on these same blocks with criteria that looked at the spot response to the
  perpetual, so the improvement in the reference family is partly the target of the selection.

## 4. Official six-hour windows (in sample)

The 6 official windows that can be evaluated (21 Sep 12Z, 23 Sep 18Z, 25 Sep 18Z, 26 Sep 00Z, 26 Sep 06Z, 28 Sep 00Z),
6 h, original seeds, the research analyser unchanged:

| | 1.0 | 1.1 |
|---|---|---|
| x_dev (≤ 2 criteria out) | 19/21 | 19/21 |
| failing criteria | F0-1, sign_acf_10_100 | F0-1, sign_acf_10_100 |
| validity | pass | pass |
| beta(1 s) (real 0.623) | 0.431 | 0.521 (outside the 1.0 equivalence tolerance [0.42, 0.48]) |
| IRF(60) | 0.999 [0.993, 1.005] | **1.023 [1.014, 1.033]**: a formal FAIL of the analyser |
| impact points within the 1.0 golden interval | 5/7 | 2/7 |
| per-window value violations | 1 of 120 | 3 of 120 |
| tracking-window violations | 1 of 12 | 4 of 12 |

Except IRF(60), these are equivalence tests against 1.0, not realism tests. The whole-window \|mid − V\| is worse for
1.1 (0.208 against 0.196 bp). This 19/21 count is over 6 windows with the research analyser; the 18/21 of the 1.0 card
is the prototype's count over the 8 windows.

## 5. Six-hour windows, 21 September – 7 November (paired, pre-registered)

Full detail in [VALIDATION-v1.0-6H.md](VALIDATION-v1.0-6H.md) and [VALIDATION-v1.1-6H.md](VALIDATION-v1.1-6H.md).
Judgements A1–A8 per segment (S = holds, N = does not; 1.0 → 1.1, bold where it changes):

| Segment | A1 | A2 | A4 | A5 | A6 | A7 | A8 | domain |
|---|---|---|---|---|---|---|---|---|
| design (30) | S → S | S → S | S → S | **S → N** | S → S | S → S | S → S | S → S |
| calibration (58) | S → S | S → S | S → S | **S → N** | S → S | S → S | **S → N** | **S → N** |
| validation used (39) | N → N | S → S | S → S | **S → N** | S → S | S → S | N → N | N → N |
| **OOS (83)** | N → N | S → S | **N → S** | **S → N** | S → S | S → S | **S → N** | N → N |
| 8 official windows, campaign seed | S → S | S → S | S → S | **S → N** | S → S | S → S | **N → S** | **N → S** |
| all (180) | N → N | S → S | S → S | **S → N** | S → S | S → S | **S → N** | N → N |

A4 is judged against the design segment of the same model. A5 "does not hold" for 1.1 means its pass-through is
**closer** to the real one (beta(1 s) 0.447 → 0.530, real 0.728), so the 1.0 claim no longer describes it.

OOS key numbers:

| Measure | 1.0 | 1.1 | Δ [95 % CI] |
|---|---|---|---|
| beta(1 s), real 0.728 | 0.447 | 0.530 | distance to real −0.082 [−0.094, −0.068] (better) |
| corr_r10 tracking | — | — | −0.0067 [−0.0084, −0.0049] (better) |
| IRF(60), real 0.979 | 1.002 | 1.021 | +0.019 [+0.016, +0.023] (worse) |
| windows with \|mid − V\| ≤ 1.2 bp | 79/83 | 78/83 | — |
| windows above 5 bp | 0 | 3 (max 16.24 bp) | — |
| mean \|z\| of 19 criteria | — | — | +0.014 [+0.004, +0.024] (worse) |
| market-maker post-only rejections | — | — | +3.8 % [3.5, 4.1] (worse) |
| x_dev per window | 15.72 | 15.61 | −0.11 [−0.30, +0.07] (no difference) |
| 100 ms spot/perpetual co-movement cc(0), real 0.637 | n/a | 0.114 | — |

## 6. Reading

- **What 1.1 improves:** the interaction with the perpetual on 1–60 s scales (beta at 1, 10 and 60 s, corr_r10,
  `acf1_r10s`, the response items of the battery, the C2ST reference family): beta and corr_r10 in every six-hour segment, the
  battery and the C2ST on one-hour blocks.
- **What it does not improve:** the book (depth beyond 1 bp still about 8× / 15× too thin at 5 / 10 bp, F0-1), the
  adverse selection of the maker, the same-100 ms co-movement (0.11 against 0.64; the simulated spot lags by 200 ms or
  more) and the multivariate distinguishability.
- **What it makes worse:** six-hour stability in active markets (slow decouplings of up to 16.2 bp, A8), IRF(60) above
  1, post-only rejections, and volume-related criteria.
- **Conclusion.** 1.1 is a documented trade-off, not a replacement: it gains pass-through at the cost of stability in
  active markets, its acceptance is conditional on a criterion written after seeing data, and it fails A8 out of
  sample. **1.0 remains the reference model.**
