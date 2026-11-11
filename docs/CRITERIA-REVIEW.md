# Review of the validation criteria and the sealed holdout

> **The re-reading in section 3 is POST HOC**: the revised criteria (v2) were written after seeing the 1.0 results.
> **It is not a validation.** The only route to a "validated" label for either model is the single pre-registered
> test on the sealed holdout of 8–30 November 2026 (section 4), which is pending.

This is a summary of the audit of the criteria used to judge the six-hour validations
([VALIDATION-v1.0-6H.md](VALIDATION-v1.0-6H.md), [VALIDATION-v1.1-6H.md](VALIDATION-v1.1-6H.md)): the claims A1–A8,
the 21 banded criteria and the domain rule. It used only moments already computed by those validations (real side up
to 7 November); no market data was read, nothing from BTCUSDT on or after 8 November and no ETHUSDT.

## 1. Audit

Each of 30 elements was classified as (a) sound, (b) **defective by construction** (shown without any simulated
result: from the definition, tick and price arithmetic, the real side of the windows or a hypothetical model), or (c)
**sound and genuinely failed by the model**.

- (a) sound: 21. (b) defective by construction: 7 (A1, A4, the domain rule, `spread_median_bps`, `vol_60s_bps`,
  `trades_per_hour`, `sign_acf_10_100`; the last three marginally). (c) genuine model failures: 2 (`F0-1`,
  `acf1_r10s`). `sign_acf_10_100` and A4 are both (b) and (c), so four elements show a genuine model failure.
- **The common band rule is defective by construction**: a band is the [min, max] of 34 six-hour windows of 9 days in
  one price regime. Its edges have no margin (the real market falls outside 16 of 20 criteria in 1–2 windows of its own
  design period), the regime drifts (real side out of band on average 4 % in design, 15 % in the OOS) and the real
  market fails some criteria by the same rule as the simulation.
- **`spread_median_bps`**: the median spread is 1 tick in every window, real and simulated; a band in bp on a quantity
  that is always 1 tick is equivalent to "the price is between ≈ 83.0 and 86.6 k USDT". It is the only reason A1 fails
  for 1.0 (and for 1.1) in the OOS: simulation and real market agree in 83/83 windows.
- **A4** (tracking T ≤ 1.5 × design T) has three causes at once: a defect of the criterion (an anchor re-estimated in a
  regime the real market leaves; not monotonic: a constant model with 0.60 bp fails while a worse one with 0.70 bp
  passes), regime drift (the real \|mid − V\| improves from 0.526 to 0.473 bp) and **a genuine model error** (the
  simulation does not follow that improvement; above the real market in 79/83 windows). With anchors on the design or
  calibration segments, measured with the same estimator, A4 still fails (1.67× and 1.77×).
- **A8** (\|mid − V\| ≤ 1.2 bp in ≥ 95 % of windows and none above 5 bp) is **sound**: the real \|mid − V\| never exceeds
  1.2 bp (maximum 0.86 bp in 180 windows; the real side uses a different estimator from the simulated one, on the same
  scale: simulated 0.676 against 0.622 bp).
- **The domain rule** claims "comparing and ranking strategies" but measures no ranking.

## 2. Criteria v2

Each change is justified only by its defect; sound criteria are unchanged.

- **K1** spread in ticks, band [1, 1].
- **K2** bands = quantiles [2.5 %, 97.5 %] of the **real** market over all eligible six-hour windows strictly before
  the evaluated segment, with the same local estimator.
- **K3** a criterion passes if the simulation is out in ≤ 25 % of windows (unchanged); a missing criterion or a failed
  window counts as out.
- **K4** real baseline: a criterion the real market fails (> 25 % out) is non-informative, but still fails if the
  simulation is out more often than the real market by more than 0.125; with more than 2 non-informative criteria A1v2
  is inconclusive.
- **A4v2** T of the segment ≤ 1.5 × T of the **same model and estimator** over the K2 reference.
- **A2, A3, A5–A8 unchanged** (A8 is not relaxed).
- **Domain v2** = market conditions (A1v2 ∧ A2 ∧ A4v2 ∧ A8) ∧ **R**, the strategy ranking (maker, lead-lag, momentum:
  same aggregate order by net USDT as the real market and the same per-window order in ≥ 75 % of windows). Without R
  the best possible label is "market conditions validated; ranking not evaluated".

Some revisions make passing easier (K1; the expansive K2 reference; K4 within its margin; the longer A4 anchor for
1.0) and some harder (K2 quantiles where they are tighter than min–max, e.g. F0-2 420 → 381; K3; R being required).
Not changed, although changing them would favour 1.0: the list of allowed failures, the 25 % tolerance, A8, the 1.5
factor and the A2 limit.

## 3. Post-hoc re-reading (not a validation)

| OOS 16 Oct – 7 Nov | 1.0, criteria v1 | 1.0, criteria v2 | 1.1, criteria v1 | 1.1, criteria v2 |
|---|---|---|---|---|
| A1 | ✗ (spread_median_bps: criterion defect) | ✓ (F0-2 out in 22 %, at the edge) | ✗ (spread_median_bps: criterion defect) | **✗ (F0-2 out in 29 %, real 6 %: model)** |
| A2 | ✓ | ✓ | ✓ | ✓ |
| A4 | ✗ (1.67×; defect + model) | ✓ (1.39×) | ✓ (1.22×) | ✓ |
| A8 | ✓ (0.952) | ✓ (0.952) | **✗ (0.940; 3 windows > 5 bp)** | **✗ (unchanged)** |
| reading | domain not confirmed | market conditions **would hold, at the edge** (bootstrap P of the three together 0.41); ranking not evaluated | domain not confirmed | market conditions **do not hold** (P 0.02) |

- **1.0.** Under the original criteria the pre-registered domain is not confirmed out of sample. Under the corrected
  criteria the market conditions would hold, but on the edge: A4v2 1.39 against 1.5, F0-2 at 22 % against a 25 % limit,
  A8 by one window; the result changes with the quantile level and the reference (with [5, 95] % bands, or bands from
  the last 14 days only, A1v2 fails). On 6–15 October the market conditions do not hold under either set of criteria.
- **1.1.** Fails under both sets: A8 is a genuine model error (the decouplings are absent from the real market and
  from 1.0 on the same windows and seeds) and the v2 bands make its F0-2 excess visible.
- The criteria v2 and the holdout pre-registration were frozen **before** any 1.1 result was read.

### Limitations of this review

- The K2 reference for the OOS (all windows before 16 October) overlaps the development sample of 1.1 (data up to
  15 October).
- The local history of the criteria repository cannot rule out that the 95 % quantile level was explored before it
  was written down.
- One seed per window: A8, F0-2 and A4 are on the edge, and a different seed could move them.
- The 1.0 pass of A4v2 depends on the anchor: with the design or calibration anchors it fails.

## 4. Sealed holdout of 8–30 November 2026 (pre-registered, pending)

- **What.** The criteria v2, unchanged, applied **once** to **both models**, paired (same windows, seeds and real side),
  on BTCUSDT with event time in [2026-11-08T00:00Z, 2026-12-01T00:00Z). Neither model has seen data from that period.
  Each model receives its own label; no "best" model is chosen afterwards. The paired comparison is informative only.
- **Frozen** in commit `cdaf825` of the criteria repository (2026-11-09T23:20Z), before anyone read BTCUSDT data with
  event time on or after 2026-11-08T00:00Z. sha256 of the pre-registration file:
  `7cd5424796b1e89f6ccc73a5cc6f0af9accf72810d95875dbe8ab42aae43c4bb`. The code, tests, holdout bands and the 1.0 tracking
  anchor were frozen with it; the 1.1 tracking anchor was added afterwards as a mechanical annex (a computation the
  pre-registration prescribes, made before opening the holdout). The repository is local, so commit dates have no
  external timestamp.
- **Windows and seeds.** The 92 six-hour blocks from 8 Nov 00Z to 30 Nov 18Z, the same exclusion rules as the
  validations, seed 7700 + i (disjoint from the seeds used so far), at least 60 judged windows over 15 UTC days.
  Simulation or analysis failures count against the model.
- **Bands** = quantiles of the real market over the 180 windows of 21 Sep – 7 Nov, never recomputed with holdout data.
- **Labels** (per model): "domain validated" (A1v2 ∧ A2 ∧ A4v2 ∧ A8 ∧ R) · "market conditions validated; ranking does
  not hold" · "market conditions validated; ranking not evaluated" (not "domain validated") · "not validated" ·
  "inconclusive (= not validated)".
- **Execution** once, when the data of 30 November is complete, not before 2026-12-01T06:00Z; deadline 2026-12-20.
  Only operational amendments (paths, file names, procedural failures) are allowed, dated and before any result; any
  other change turns the result into "exploratory". No repetition with other seeds, no recomputed bands or anchors, no
  second chance on these data.
- **Until then, neither 1.0 nor 1.1 is called validated.**
