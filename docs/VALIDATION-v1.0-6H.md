# Six-hour validation of MarketLab 1.0 (BTCUSDT, 21 September – 7 November 2026)

A single, pre-registered test of the frozen 1.0 model (C99H1 with every parameter unchanged, the model of
[MODEL-CARD.md](MODEL-CARD.md)) on every eligible six-hour BTCUSDT window from 21 September to 7 November 2026. **The
model was not modified, and the results are reported as they came out.** The test was run in the research
repository of the project, with the frozen 1.0 build (sha256 `0eb4022f…4c622`); its raw outputs are not part of
this repository. This document summarises it; it does not change the 1.0 model card.

**Bottom line.** Read literally, the **domain of validity pre-registered for 1.0 is not confirmed out of sample**:
two of the four claims that define it (A1 and A4) fail on the new period of 16 October – 7 November. The model does
not break down (no validity check fires, no large decoupling, and the x_dev gap to the real market of the same window does not
grow, 1.57 → 1.18, although the simulation does not follow the better tracking of the real market: part of the A4
failure is a genuine model error), but "valid in the official evaluation" (18 of 21 criteria on the 8 design windows) does not carry over
unchanged to new data. A later review of the criteria ([CRITERIA-REVIEW.md](CRITERIA-REVIEW.md)) shows that part of
the failure comes from defects of the criteria; that reading is post hoc and is not a validation. The definitive
verdict is the sealed holdout of 8–30 November 2026, which is pending.

Notation: "OOS" = the new out-of-sample period, 16 October – 7 November (83 windows, 22 UTC days). x_dev = number of
stylised-fact criteria within band. Confidence intervals are 95 %, bootstrap over UTC days.

## 1. Design

- **Pre-registration.** Rules, bands, seeds, exclusions and judgement rules were committed before any run
  (7 November 2026, 10:06 UTC). Three amendments, none changing a rule, band or seed; the third was recorded with the
  campaign already running (it documents a file renaming made before any run). Commit times are set by the author
  (local repository, no external timestamp).
- **Windows.** The 192 six-hour blocks starting at 00/06/12/18 UTC; 12 excluded by mechanical rules (no spot data in
  the previous hour 2, missing perpetual day 5, spot breaks > 300 s 4, perpetual gap > 30 s 1). **180 windows run, with
  no simulation or analysis failure.** The 8 official configurations are rebuilt byte for byte by the window builder.
- **Segments.** Design (21–28 Sep, 30 windows), calibration (21 Sep – 5 Oct, 58), validation already used
  (6–15 Oct, 39), **OOS (16 Oct – 7 Nov, 83)**, released September reserve blocks (8).
- **Start of each window.** Exactly the 1.0 procedure: only the window fields change (start price = reconstructed
  book mid, perpetual basis from the previous hour, intensity coupling, the `qj` activity median and the `arb`
  balance). One seed per window (7500 + i).
- **Metrics.** The author's estimators of the research prototype, unmodified, on the simulated and on the real side,
  and the official bands of the 1.0 evaluation. Per window, x_dev counts criteria within band out of 20 measurable
  ones (`notional_w1_log10` cannot be measured locally); a segment criterion fails if more than 25 % of its windows
  are out of band (the "at most 2 of 8" rule, scaled). The real market of the same window is evaluated with the same
  code as a baseline.
- **No data from BTCUSDT on or after 2026-11-08 and no ETHUSDT were read.**

## 2. Pre-registered claims (OOS)

| Claim of the 1.0 card | Judgement | Margin |
|---|---|---|
| A1 official criteria (18/21, failures within the declared set) | **not confirmed** | The only new failure is `spread_median_bps`, a band artefact: the band is equivalent to "1 tick at a price of ≈ 83.0–86.6 k USDT", and in the OOS the price was 75.7–84.7 k. The real market fails it too (80 of 83 windows, sim and real identical). Counting it within band would give 18/21 with allowed failures only, at the limit (`acf1_r10s` out in 22/83 = 26.5 %). |
| A2 validity | confirmed **for the voting checks that can be evaluated** | No voting check fires in any of the 180 windows. The post-only ratio cannot be measured; the card's own prediction exceeds 10 in 11 % of OOS windows. |
| A3 post-only | not evaluable | Raw post-only rejections grow with volatility (log-log slope 1.69). |
| A4 tracking | **not confirmed** (marginal) | T of the whole-window \|mid − V\| is 1.67× the design value (limit 1.5). The OOS T (0.203) is close to the official one (0.193); the other two T pass. |
| A5 pass-through | confirmed | beta(1 s) = 0.447 against 0.728 real: the declared weakness is unchanged. |
| A6 depth | confirmed | 7.7× too thin at 5 bp and 15.1× at 10 bp, as declared. |
| A7 cohesion F0-2 | confirmed | 83/83 windows ≥ 100 ticks (minimum 222). |
| A8 six-hour stability | **confirmed, exactly at the threshold** | 79/83 = 0.952 ≥ 0.95 with \|mid − V\| ≤ 1.2 bp; none above 5 bp (maximum 1.63 bp). Without the 4 windows of 7 November (a quiet Saturday) it was 75/79 = 0.949 and would not have held. |
| **Domain (A1 ∧ A2 ∧ A4 ∧ A8)** | **not confirmed** | fails through A1 and A4 |

Bootstrap probabilities (information only, the judgements are point fractions): A4 0.19, A8 0.61; A1 0 with the
literal rule, 0.87 counting `spread_median_bps` within band (not pre-registered).

## 3. Results by segment

| Segment | windows (days) | x_dev sim / real | real − sim | segment x_dev (of 20) | failing criteria (> 25 %) |
|---|---|---|---|---|---|
| design 21–28 Sep | 30 (8) | 17.57 / 19.13 | 1.57 | 18 | F0-1, sign_acf_10_100 |
| calibration 21 Sep – 5 Oct | 58 (15) | 17.26 / 18.59 | 1.33 | 18 | F0-1, sign_acf_10_100 |
| validation used 6–15 Oct | 39 (10) | 16.28 / 17.26 | 0.97 | 16 | F0-1, sign_acf_10_100, spread_median_bps, vol_60s_bps |
| **OOS 16 Oct – 7 Nov** | **83 (22)** | **15.72 / 16.90** | **1.18** | **16** | F0-1, acf1_r10s, sign_acf_10_100, spread_median_bps |
| all | 180 (47) | 16.34 / 17.52 | 1.18 | 17 | F0-1, sign_acf_10_100, spread_median_bps |

- The two structural failures of the card persist everywhere: **F0-1** (queue at the best price too heavy, 5.4 BTC
  against 3.1 real, out in 100 % of OOS windows) and **sign_acf_10_100** (memory of trade signs too short, out in
  98 %).
- `spread_1tick_fraction` (4/8 out in the card) passes in every segment; its failure in the card depended on the seed.
- Most of the drop in x_dev from design to OOS (−1.85 per window) is shared by the real market (−2.23): drift of the
  regime and of bands fixed on 8 September windows, not a degradation of the model.

| Segment | beta 1 s sim / real | beta 10 s sim / real | beta 60 s sim / real | depth real/sim at 1 / 5 / 10 bp | \|mid − V\| sim: median / max (bp) | ≤ 1.2 bp |
|---|---|---|---|---|---|---|
| design | 0.447 / 0.700 | 0.835 / 0.898 | 0.953 / 0.973 | 1.19 / 6.5 / 13.5 | 0.62 / 2.06 | 29/30 |
| validation used | 0.434 / 0.687 | 0.836 / 0.895 | 0.950 / 0.970 | 1.45 / 7.8 / 16.3 | 0.63 / 2.39 | 37/39 |
| **OOS** | **0.447 / 0.728** | 0.835 / 0.916 | 0.956 / 0.979 | 1.52 / 7.7 / 15.1 | 0.63 / 1.63 | **79/83** |

Tracking (T = median over windows of \|sim − real\|): corr_r10 0.031 → 0.037, whole-window \|mid − V\| 0.121 →
**0.203**, 600–1800 s 0.154 → 0.167 (design → OOS). The simulated \|mid − V\| stays at 0.66–0.68 bp while the real one
improved (0.53 → 0.47 bp): in 79 of 83 OOS windows the simulation is above the real market, a fixed bias consistent
with the slow pass-through.

Stability: no window above 2.39 bp in all 180, no book side empty more than 0.014 % of the time, no crossed second,
no taker trade by the market makers. The four OOS windows above 1.2 bp are all active weekdays (29 Oct 12Z 1.39,
2 Nov 00Z 1.2016, 2 Nov 12Z 1.63, 5 Nov 18Z 1.49 bp); all 28 OOS weekend windows are ≤ 1.2 bp. **Not declared in the
card:** "no decoupling within 6 h" depends on the seed even in sample (official window 21 Sep 12Z: 2.06 bp with the
campaign seed, 0.77 bp with the original seed).

## 4. What changes with respect to the 1.0 card

- `acf1_r10s` goes from "at the limit" to slightly out (one window above 25 %).
- `spread_1tick_fraction` no longer fails.
- Six-hour stability is less solid than the 24-hour stability run suggested (about 5 % of active weekday windows
  with \|mid − V\| of 1.2–2.4 bp, also in sample with another seed).
- By the card's own prediction, the post-only risk is about twice the declared one (P(at least 2 of 8 random OOS
  windows above 10) ≈ 0.17 against ≈ 0.09).
- The strategy ranking was **not** evaluated in this campaign, so the use the card recommends ("ranking simple
  strategies on 1–60 s horizons in six-hour windows") is not tested here; the market conditions pre-registered as
  necessary for it are not all met to the letter.

## 5. Limitations

- One seed per window: seed error mixes with the variability between windows, and threshold judgements (A4, A8) are
  sensitive to it.
- Windows of the same day are dependent; intervals use a bootstrap over days, but the judgements are point fractions.
- The official bands were fixed on 8 September windows; regime drift also moves the real market out of them.
- `notional_w1_log10` and the post-only ratio cannot be measured locally.
- Missing data: 28 October has no published perpetual file (5 windows lost), plus 4 windows with spot breaks and 1
  with a perpetual gap.
- An independent skeptical review (read-only, on code, pre-registration and provisional results) found one code bug
  (a voting check compared with the wrong label, so it could never fire); it was fixed and re-run, and every voting
  check is clear in every window, so the result did not change. Its other findings were applied as clarifications.

## 6. Where this fits

- [CRITERIA-REVIEW.md](CRITERIA-REVIEW.md): which of these failures are defects of the criteria and which are genuine
  model errors, the revised criteria v2 and the pre-registered sealed holdout.
- [VALIDATION-v1.1-6H.md](VALIDATION-v1.1-6H.md) and [COMPARISON-v1.0-v1.1.md](COMPARISON-v1.0-v1.1.md): the same
  test of the experimental 1.1 model, paired with this one.
