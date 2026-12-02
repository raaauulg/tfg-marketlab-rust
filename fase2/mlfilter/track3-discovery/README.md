# track3-discovery: automatic discovery of interpretable signal filters

Track 3 of the ML signal-filtering study (`fase2/mlfilter`). It asks whether an **interpretable filter** (a Boolean
program over book and flow features, plus an execution action) can make the T3, T4 and T5 microstructure signals
profitable under VIP9 fees, and which microstructure mechanisms concentrate the conditional edge. The answer found in
the official evaluation is negative (see the results document linked below); the code here is the full discovery and
multiple-testing pipeline.

Design, preregistration and results are documented (in Spanish) in
[`docs/fase2/mlfilter/track3-discovery/`](../../../docs/fase2/mlfilter/track3-discovery): `DISENO.md` (design and
iteration log), `PREREG.md` (frozen preregistration), `RESULTS.md` (official evaluation), `LITERATURA.md`.

## The discovery problem

Signals T3 (level-1 order-flow imbalance, z > 4, H = 5 s), T4 (perp-to-spot lead, H = 1 s) and T5 (level-1 imbalance,
H = 1 s) have positive gross edge but lose to the 4.6 bp taker round trip because they trade too often. A filter is a
deterministic function `event features -> {abstain, trade with action}`. The search space is a typed grammar
(`t3d/rules.py`):

    Rule := atom(feature OP threshold) | AND(Rule, Rule) | OR(Rule, Rule) | NOT(atom)       OP in {<, >}

with at most 4 atoms and depth 3. Thresholds are taken from a per-feature, per-base grid of 11 quantiles
(0.05 ... 0.95) of the development distribution. A predicate on NaN is false. Complexity C = atoms + combinators. The
canonical form sorts the children of AND/OR, so commutatively equivalent rules are a single trial.

Features (`t3d/features.py`, column order `ALL`): the 31 harness features (`mlfcommon.events.FEATURES`, minus session
time), 21 derived regime features computed from 31 s of 100 ms context bars (realized volatility, volatility ratio,
range, trade counts, perp-spot basis, spread statistics, imbalance/OFI streaks, relative touch queues, time since the
last signal, ...), and direction-aligned versions `d_*` (= side x feature). The same `derived` function runs offline
(bars) and online (`SignalEvent.context`), so rule values are identical in development and in R1/R2/R3.

Execution actions (`t3d/actions_offline.py`, `MENU`): market entry/market exit (A0, the base action), passive entry at
the touch with TTL 1 s or 5 s (cancel or convert to market on expiry), time exit at 30 s, passive exit with TTL, and
combinations (A0-A7). Offline labels reproduce fills and gross PnL from the harness labels; fees are per leg by
maker/taker (VIP9 1.1/2.3 bp, lp_rebate -0.8/2.3, zero, retail).

## Search (`t3d/search.py`, `t3d/search_actions.py`)

For each base, one job per CV fold plus an "all" job (all 97 development windows, 21 Sep - 15 Oct 2026):

1. **Exhaustive 1-predicate enumeration**: every (feature, op, grid threshold) atom is evaluated.
2. **Typed genetic programming with a MAP-Elites archive**: archive cells are (accepted events per window bucket,
   complexity). Initial population of random rules, then batches of children produced by subtree crossover (30 %) and/or
   mutation (threshold step on the grid, direction flip, atom replacement, add/drop a condition); a child replaces the
   cell occupant if its fitness is higher; the search stops after a number of batches without insertions.
3. **Fitness** (training windows only): by default the shrunk mean net PnL per executed trade,
   `(sum PnL + k*mu0) / (n_trades + k) - 0.25*C` with k = 100 pseudo-trades and mu0 the base mean (so abstaining is not
   rewarded). The lower-bound alternative (`--fit lcb`: mean - 1 SE of per-window PnL - lambda*C) is kept for the early
   runs, which collapsed to the empty rule.
4. **Purged blocked CV** (`window_folds`): 5 folds of contiguous day blocks; training excludes the test block, 1 window
   before it (label overlap) and 1 day after it (embargo). Test PnL is recorded but never used for selection.
5. **Action search** (`search_actions.py`): for each action of the menu, the elite rules of the input run are scored
   with that action ("menu") and a new enumeration + MAP-Elites search is run on that action's labels. An accepted
   event whose passive entry is not filled occupies the base for the TTL with PnL 0 (occupancy is reproduced by the
   sequential evaluator `t3d/evaluate.py`).

## Trial registry and multiple-testing control

Every distinct rule evaluated in a job is logged (`TrialLog`) with its PnL per window and accepted events per window:
this is the trials x windows matrix required by CSCV (`runs/RUN/BASE/<job>/{pnl.npy,cnt.npy,meta.jsonl,job.json}`).
`t3d/stats.py` implements:

- **PBO** by combinatorially symmetric cross-validation (S = 16 contiguous window blocks, all S/2 in-sample subsets)
  with three in-sample criteria: mean, Sharpe, and "edge" (the shrunk per-trade statistic the search selects on).
- **Deflated Sharpe ratio** (Bailey and Lopez de Prado) with the variance of trial Sharpe ratios and three trial
  counts: all active trials, the participation ratio of the trial covariance eigenvalues, and the number of clusters
  (average-linkage clustering of trial correlations, cut at rho = 0.7); PSR corrects for skewness and kurtosis.
- **Day bootstrap** (resampling whole days) for confidence intervals of the per-window mean; and, in
  `t3d/hypotheses*.py`, **Romano-Wolf step-down** adjusted p-values over the hypothesis family.

`t3d/multiplicity_all.py` pools all logged trials of all runs, reduces them to distinct (canonical rule, action) pairs,
re-scores them with the corrected labels (`search.patch_labels`: unpriceable trades imputed with gross 0, after the
search had learned to exploit missing labels) and computes PBO and DSR of the selected program over the whole set.

## Mechanism hypotheses

`t3d/hypotheses.py` tests the preregistered mechanisms M1-M6 (thin touch queue, volatility bursts, cross-leg
confirmation, signal novelty, volume regime, ...) as explicit rules: conditional gross edge (5 s mid markout and
virtual-trade gross) of group G versus complement, studentized by day blocks, Romano-Wolf across the family.
`t3d/hypotheses_passive.py` tests the passive-execution hypotheses M7-M11 (own queue size, spread > 1, signal
freshness, volatility ratio, queue imbalance and recent flow): fill probability and passive-filled gross versus market
gross, with adverse selection reported via the gross of unfilled trades.

## Final selection and freezing

`t3d/select_final.py` re-ranks the elites of all "all" jobs with corrected labels and reports VIP9/zero/lp_rebate PnL
per window with day-bootstrap CIs. The three chosen programs are in `configs/FINAL.json` (one per base, rule +
action). `t3d/make_replay_config.py` and `t3d/replay_actions.py` confirm them by full replay (R2/R1) on the development
windows; `t3d/finalize.py` writes the artifacts, `official.json` and the multiplicity summary; `t3d/fill_prereg.py` fills
the numbers into the preregistration template.

| Entry | Base | Rule | Action |
|---|---|---|---|
| t3_T3 | T3 | `ret300 > 14.00711` AND `gap2 < -0.519453` | market entry, 30 s time exit at market |
| t3_T4 | T4 | `spread_frac1 < 0.993333` AND `vol_ratio > 1.20762` | passive entry at touch, TTL 5 s, cancel; 30 s time exit, passive TTL 5 s |
| t3_T5 | T5 | `basis_bp > -3.402671` | market entry, 30 s time exit at market |

## Layout

| Path | Role |
|---|---|
| `t3d/features.py` | feature definitions (`ALL`), derived regime features, session state |
| `t3d/rules.py` | typed grammar, canonical form, grid, mutation/crossover |
| `t3d/evaluate.py` | sequential policy evaluator (numba), fitness functions |
| `t3d/build_matrix.py` | builds the development feature cache from the harness event set |
| `t3d/search.py` | enumeration + MAP-Elites, purged CV folds, trial log |
| `t3d/actions_offline.py`, `t3d/search_actions.py` | offline action labels and (rule, action) search |
| `t3d/stats.py` | PBO (CSCV), deflated Sharpe, day bootstrap |
| `t3d/multiplicity_all.py`, `t3d/analysis_r2.py` | multiplicity of the whole search; horizon/PBO analysis |
| `t3d/hypotheses.py`, `t3d/hypotheses_passive.py` | mechanism hypotheses M1-M11 |
| `t3d/select_final.py`, `t3d/finalize.py`, `t3d/fill_prereg.py` | candidate ranking, freezing, prereg numbers |
| `t3d/make_replay_config.py`, `t3d/replay_actions.py`, `t3d/analysis_actions.py` | replay confirmation campaign and its analysis |
| `t3d/filter_rule.py` | online filter `RuleFilter` (see below) |
| `configs/` | `FINAL.json` (selected programs) and replay campaign configs (`confirm*.json`, `pilot_actions_T3T4.json`) |
| `artifacts/`, `official.json`, `FROZEN` | frozen records (see below) |
| `tests/` | grammar tests; online/offline feature-equivalence test |

## Frozen and hash-pinned files

Do not edit: `t3d/filter_rule.py` (the module that runs inside the official harness; its sha256 is pinned in
`official.json`), `artifacts/t3_T3.json`, `t3_T4.json`, `t3_T5.json` (rule artifacts, pinned by sha256), `official.json`
(the harness contract) and `FROZEN` (sha256 of the preregistration). `filter_rule.py` implements `RuleFilter`, the
`mlfcommon.filter.SignalFilter` that loads a rule artifact, computes the feature vector online with `features.derived`
and returns size 0 or the artifact's action as a `Decision`. `official.json` keeps the absolute paths of the research
machine as a historical record. Regenerating them with `finalize.py` would break the pinning.

## Plugging into the rest of the repository

Depends on `mlfcommon` (`fase2/mlfilter/common`: events, development data, wrapper, harness) and on the `xover` SDK
(`fase2/xover`: tapes, replay environments, strategy host). Put both on `PYTHONPATH`, plus this directory:

    export PYTHONPATH=fase2/xover:fase2/mlfilter/common:fase2/mlfilter/track3-discovery

## Data and environment

Market data (tapes, harness development event set, bars) is **not redistributed**. Needed: the harness development set
under `mlfcommon.data.DEV` (`events.parquet` or `parts/`, `bars/`) for the cache and offline labels, and the xover
tapes for replays. `MLFILTER_ROOT` (default `fase2/mlfilter`) selects the root whose `track3-discovery/cache/` holds the
feature cache; the cache is derived from market data and is git-ignored, as is `runs/`. Python dependencies: numpy,
scipy, numba, pyarrow, pandas (tests: pytest).

## Commands (run from `fase2/mlfilter/track3-discovery`)

    python -m t3d.build_matrix T3                      # also T4, T5: development feature cache
    python -m t3d.hypotheses                           # M1-M6
    python -m t3d.search T3 r3                         # enumeration + MAP-Elites, 5 folds + "all"
    python -m t3d.search_actions T3 ra1 --rules-from r3   # (rule, action) search over the action menu
    python -m t3d.search_actions T3 ra1 --validate runs/pilot_actions   # offline labels vs replay
    python -m t3d.hypotheses_passive                   # M7-M11
    python -m t3d.analysis_r2 r3                       # horizon profile, PBO and DSR of the best rule
    python -m t3d.select_final --runs ra1              # rank candidates
    python -m t3d.make_replay_config FINAL.json configs/confirm.json
    python -m t3d.replay_actions configs/confirm.json runs/confirm_R2 --windows all
    python -m t3d.analysis_actions runs/confirm_R2     # PnL, adverse selection, M7-M10 tables
    python -m t3d.multiplicity_all T3 T4 T5            # PBO/DSR over the whole search
    python -m pytest tests                              # online/offline test skips without market data

`finalize` and `fill_prereg` regenerate frozen records and are listed only for provenance.
