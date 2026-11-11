# Six-hour validation of MarketLab 1.1, paired with 1.0 (BTCUSDT, 21 September – 7 November 2026)

> **MarketLab 1.1 is EXPERIMENTAL and NOT VALIDATED.** The reference model remains 1.0
> ([MODEL-CARD.md](MODEL-CARD.md)). This test is one of the reasons: 1.1 fails the six-hour stability claim (A8) out
> of sample, through a genuine error of the model.

A single, pre-registered test of the frozen 1.1 model (candidate V2c: the 1.0 population plus 10 latency-arbitrage
takers, [MODEL-CARD-v1.1.md](MODEL-CARD-v1.1.md)) on the same 180 windows, seeds and real-side reference as the 1.0
test ([VALIDATION-v1.0-6H.md](VALIDATION-v1.0-6H.md)). Every window is compared with 1.0 on the same window and seed.
It was run in the research repository with the frozen 1.1 build (sha256 `7ff50fcf…0cc10`); raw outputs are not part of
this repository. **The model was not modified, and the results are reported as they came out.**

Notation: OOS = 16 October – 7 November (83 windows, 22 UTC days); Δ = 1.1 − 1.0 on the same window. 95 % intervals,
bootstrap over UTC days (2000 replicates, seed 20261107).

## 1. Design and fidelity

- Pre-registration committed on 2026-11-09 at 15:59 UTC, before any run, including the fidelity runs. One later
  amendment, made after seeing results and computational only (bootstrap replicate counts); no main decision changes.
- Windows, exclusions, seeds and the real side are exactly those of the 1.0 test: 180 windows run, 12 excluded by the
  same rules, no failure.
- Fidelity checks, all passed before the campaign:
  - `release/v1.1/apply_v2c.py` turns the 1.0 configurations into the frozen 1.1 ones byte for byte (16/16 files);
  - in all 180 windows the 1.1 configuration is the 1.0 one plus exactly the V2c block (an independent key-by-key
    check agrees);
  - the 1.1 binary reproduces the 1.0 regression (26 Sep 00Z, seed 101, 600 s: `log_hash` `083b9541…`,
    `economic_hash` `d3204e8b…`) and, with the 1.0 configuration of 7 Nov 12Z, the six-hour `log_hash` of the 1.0
    campaign (`92605d8c…`). Every paired difference therefore comes from the V2c block only.

## 2. Pre-registered claims in the OOS (same rules as 1.0)

| Claim | 1.0 | 1.1 | Reading |
|---|---|---|---|
| A1 criteria | no | **no** | Both fail only through `spread_median_bps` (the price-band artefact, identical in the real market). 1.1 has 18/21 and no longer fails `acf1_r10s`. |
| A2 validity | yes | yes | 1.1 fires `mid_v_20bp_60s` in 2/83 OOS windows (3/180 overall); 1.0 in none. Below the 12.5 % limit. |
| A3 post-only | not evaluable | not evaluable | Raw market-maker rejections +3.8 % per window [3.5, 4.1] %. Post-only proxy above 10 in 9/83 OOS windows, the same 9 as 1.0. |
| A4 tracking (against the model's own design segment) | **no** (1.67×) | yes (1.36 / 1.22 / 1.44) | 1.1's OOS T of \|mid − V\| is not worse than 1.0's (0.191 against 0.203; ΔT −0.012 [−0.035, +0.007]). Fragile in both (bootstrap P 0.19 and 0.52); against 1.0's design segment 1.1 would give 1.58×. |
| A5 pass-through (beta 1 s in [0.40, 0.50]) | yes | **no** (0.530) | An **improvement** towards the real 0.728: the 1.0 claim "the weakness is unchanged" no longer describes 1.1. |
| A6 depth | yes | yes | Unchanged: 7.6× / 15.0× too thin at 5 / 10 bp. |
| A7 F0-2 | yes | yes | 83/83 ≥ 100. |
| A8 six-hour stability | yes (79/83) | **no** | 78/83 = 0.940 ≤ 1.2 bp and **3 windows above 5 bp** (maximum **16.2 bp**). 1.0 never exceeded 1.63 bp in the OOS. |
| **Domain (A1 ∧ A2 ∧ A4 ∧ A8)** | no | **no** | 1.0 fails through A1 and A4; 1.1 through A1 and A8. |

**Paired comparison in the OOS** (9 main measures, pre-registered rule): **1.1 better** on 2 (corr_r10 tracking,
d −0.0067 [−0.0084, −0.0049]; distance of beta(1 s) to the real one, −0.082 [−0.094, −0.068]); **1.1 worse** on 4
(mean \|z\| of 19 criteria +0.014 [+0.004, +0.024]; whole-window d\|mid − V\| +0.34 [+0.003, +0.81]; simulated
\|mid − V\| +0.36 [+0.012, +0.83]; post-only rejections +3.8 %); no demonstrated difference on 3 (x_dev −0.11
[−0.30, +0.07]; d\|mid − V\| 600–1800 s; spread_1tick distance). **Pre-registered summary: mixed.**

## 3. The main result against 1.1: slow decouplings (A8)

| Segment | \|mid − V\| median / max, 1.0 | same, 1.1 | ≤ 1.2 bp 1.0 / 1.1 | > 5 bp 1.0 / 1.1 |
|---|---|---|---|---|
| design | 0.62 / 2.06 | 0.65 / 3.96 | 29/30 / 29/30 | 0 / 0 |
| validation used | 0.63 / 2.39 | 0.67 / 5.45 | 37/39 / 37/39 | 0 / 1 |
| **OOS** | 0.63 / 1.63 | 0.64 / **16.24** | **79/83 / 78/83** | **0 / 3** |
| all | 0.63 / 2.39 | 0.66 / 16.24 | 172/180 / 170/180 | 0 / 4 |

- **A8 fails for 1.1 in the OOS** for either of two reasons (0.940 < 0.95; 3 windows above 5 bp); bootstrap P 0.035
  (1.0: 0.61).
- The **frequency** of windows above 1.2 bp does not differ significantly (all windows: 7 worse, 5 better, 3 above in
  both; +0.012 [−0.060, +0.075]); the **size** does: the 1.0 crossings are mild (max 2.39 bp), 1.1 has 4 large
  decouplings.

| Window | Segment | Activity | \|mid − V\| 1.0 | \|mid − V\| 1.1 | Voting check | HFT volume share |
|---|---|---|---|---|---|---|
| 2026-11-05 18Z | OOS | active | 1.49 | **16.24** | mid_v_20bp_60s | 0.55 |
| 2026-10-30 12Z | OOS | active | 0.77 | **9.90** | mid_v_20bp_60s | 0.61 |
| 2026-11-04 00Z | OOS | active | 0.70 | **5.53** | – | 0.54 |
| 2026-10-07 12Z | validation used | active | 0.60 | **5.45** | mid_v_20bp_60s | 0.43 |
| 2026-09-24 18Z | design | medium | 0.74 | 3.96 | – | 0.29 |

The real \|mid − V\| of the three OOS windows above 5 bp is 0.53–0.66 bp, and never above 0.86 bp in the 180 windows:
these decouplings are an error of the model, not of the market or of the threshold. A post-hoc diagnostic of 5 Nov
18Z (not pre-registered; the re-run reproduced the campaign `log_hash`) shows a slow, monotonic drift of the spot
against the perpetual for about 2.5 hours, down to −35 bp, without a jump. The arbitrageurs reach their per-agent
inventory cap (3.949 of 3.95 BTC), as in almost every window; the correlation between the basis and their net group
inventory is −0.05. A hypothesis (the 60 s half-life basis of the arbitrageurs follows the drift instead of
anchoring the level) is untested and not supported by that correlation. One window, one seed.

Book: 13/180 windows have instants of spread above the 1.0 maximum (3,383 ticks), up to 70,681 ticks; an empty side
at most 0.2 % of the seconds of a window (1.0: 0.014 %). The p99 of the spread stays at 1 tick and
`spread_1tick_fraction` is unchanged. No crossing, no taker trade by the market makers.

## 4. Other measures

| Segment | beta 1 s 1.0 / 1.1 / real | beta 10 s | beta 60 s | IRF(60) 1.0 / 1.1 / real |
|---|---|---|---|---|
| design | 0.447 / 0.519 / 0.700 | 0.835 / 0.869 / 0.898 | 0.953 / 0.972 / 0.973 | 1.001 / 1.020 / 0.973 |
| **OOS** | 0.447 / **0.530** / 0.728 | 0.835 / 0.871 / 0.916 | 0.956 / 0.972 / 0.979 | 1.002 / **1.021** / 0.979 |

- beta(1 s) covers about 29 % of the gap with the real market; beta(10 s) and beta(60 s) also move closer.
- **IRF(60) is worse in every segment** (+0.019 [+0.016, +0.023] in the OOS): a 2 % over-reaction at 60 s, already
  declared when 1.1 was frozen, confirmed over 180 windows.
- **Fast lead-lag** (100 ms returns, OOS median by window; k < 0 = perpetual first):

  | | cc(−2) | cc(−1) | cc(0) | cc(+1) | cc(+2) |
  |---|---|---|---|---|---|
  | sim 1.1 | **0.220** | 0.123 | 0.114 | 0.020 | 0.013 |
  | real | 0.070 | 0.177 | **0.637** | 0.116 | 0.044 |

  The real market co-moves within the same 100 ms; the 1.1 spot follows the perpetual with a delay of 200 ms or more
  (cc(−2) > cc(0) in 96 % of windows); its peak is at or beyond the edge of the measured lags k = −2…2. Not available for 1.0 (its raw outputs were deleted).
- **Arbitrageur volume share**: mean 0.28 (within the mean ≤ 0.5 no-copy rule of the 1.1 design), but 10/180 windows
  above 0.60, all in the active tercile (OOS maximum 0.78). Their per-agent inventory cap is binding in 94 % of
  windows: the behaviour of 1.1 depends on that parameter.
- Criteria z-scores (OOS, 1.0 → 1.1): beta(1 s) −4.32 → −3.23, sign_acf_10_100 −3.63 → −3.40, acf1_r10s +0.96 → +0.77
  (better); notional_per_hour +0.80 → **+1.41**, volvol_spearman_1m +0.05 → +0.51, F0-2 +1.45 → +1.58 (worse, mostly the
  volume added by the arbitrageurs).
- x_dev per window is slightly lower for 1.1 over all 180 windows (−0.12 [−0.22, −0.01]), in design (−0.27
  [−0.50, −0.06], where `spread_1tick_fraction` also fails for 1.1) and in calibration (−0.19); in the OOS the
  difference is not significant. In calibration the whole-window T of \|mid − V\| is worse for 1.1 (+0.044
  [+0.004, +0.069]).
- By regime, the damage in x_dev and \|mid − V\| concentrates in the **active weekday regime**, where the
  arbitrageurs trade most (active tercile: Δx_dev −0.40 [−0.60, −0.21], Δ\|mid − V\| +0.48 [+0.04, +1.06]).
- In favour of 1.1, outside the OOS: on the 8 official windows with the campaign seed the domain goes from not
  holding (1.0, A8 7/8) to holding (1.1, 8/8 ≤ 1.2 bp). In the calibration segment the opposite happens: 1.1 stops
  holding through A8.

## 5. Conclusion

1. Read literally, **the pre-registered domain does not hold for 1.1 either**, for a different and more serious
   reason than for 1.0: A8 (real decouplings) instead of A4 (a fragile threshold).
2. The paired comparison is **mixed**: 2 main measures better (beta, corr_r10), 4 worse, 3 without difference. The
   beta and corr_r10 gains and the post-only loss are far from zero in every segment; the \|mid − V\| losses depend
   on a few windows.
3. **1.1 trades a too-slow pass-through for a risk of slow decoupling in active markets.** For ranking strategies on
   1–60 s horizons it is closer to the real market in beta, but the spot drifts several bp away from V for hours in
   about 2 % of the windows, which can reverse the result of basis-sensitive strategies. **Neither model passes the
   pre-registered domain.** 1.1 is experimental and does not replace 1.0.

## 6. Limitations

- One seed per window; the decouplings may depend on the seed (other seeds were not tried).
- Common seeds do not give common trajectories once agents are added: pairing removes the variability between
  windows and of the real side, not the simulation noise.
- The intervals of the \|mid − V\| means are driven by 3–4 windows; their lower bounds are close to 0.
- No correction for multiplicity (declared in the pre-registration); the mechanical list of worse measures runs over
  about 40 measures × 12 groups and contains expected false positives.
- The one-hour measures of the 1.1 study (D, J, the high-frequency battery, own-order probes, strategy control) are
  not recomputed here; see [COMPARISON-v1.0-v1.1.md](COMPARISON-v1.0-v1.1.md).
- An independent skeptical review (read-only) made 14 findings (an incomplete list of where 1.1 is worse, missing
  per-segment judgements, a wrong statement about the arbitrageurs' inventory, bootstrap replicate counts below the
  pre-registered ones, and smaller points); all were applied, and none changes the OOS judgements or the "mixed"
  summary.
