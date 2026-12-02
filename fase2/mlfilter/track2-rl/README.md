# track2-rl: contextual-bandit signal filter with full-information counterfactuals

Study 2 (ML signal filtering), track 2. For every signal event of a base strategy (T3, T4, T5 of study 1) a policy
chooses among *arms* (abstain, or execute with a given entry type, exit type and holding horizon) using the event
features. Because the real tape does not react to our orders, the net reward of every arm can be computed
counterfactually from the tape in the replay environments R1/R2, so learning is a full-information problem there (only
R3, the agent-based simulation, hides counterfactuals and adds own-order impact). The track is a registered, frozen
experiment; design, preregistration and results are in Spanish under `docs/fase2/mlfilter/track2-rl/`
(`DISENO.md`, `PREREG.md`, `RESULTS.md`, `tablas/`).

Headline outcome (see `RESULTS.md`): the gross edge of the base signals saturates at about 0.5 to 1.4 bp per trade,
below the cheapest round-trip fee, so the learned policy abstains almost always; the track's value lies in the
passive-execution probe and in the cross-environment transfer experiment (a policy learned under R2's queue model
posts passive orders that rarely fill there and over-trades where fills are optimistic).

## Learning problem

* **Event:** base B in {T3, T4, T5} is flat, out of lockout and its entry rule fires (event definition of the common
  harness, `mlfcommon.events`; `src/extract_events.py` re-derives the same events in free-run mode).
* **Arms:** v1 = base rule with market entry and market exit after H in {1, 2, 5, 10, 30, 60, 120, 300, 600} s, with or
  without the base reversal exit (18 arms). v2 = full action space of the harness interface
  (`mlfcommon.actions.Decision`): entry in {market (M), post-only at the touch with TTL 1, 5 or 10 s (P1/P5/P10), expiry =
  cancel, keep partial fill} x exit in {market at H, passive at the opposite touch with TTL 5 s then market, base reversal
  (market)} x H (from the entry, or from the first fill for passive entries): 45 arms in the datasets, of which only the
  *deployable* ones (H <= 60 s, i.e. in `mlfcommon.actions.HOLD_SET`; 30 for T4/T5, 28 for T3) are used by the frozen
  policy. Arm names are `<entry>-<exit><H>` e.g. `M-M5`, `M-Mrev1`, `P5-P30` (`filter.arm_decision`).
* **Reward:** net PnL of the round trip in bp of the reference notional (clip x mid at 600 s; clip = 0.1 BTC) under the
  fee schedule in `common.FEES` (VIP9: taker 2.3 bp, maker 1.1 bp per side, plus zero, lp_rebate and retail). Fee of a
  v2 arm = `maker_bp * u_mk + taker_bp * u_tk` with u_mk/u_tk the maker/taker traded notional over the reference.
* **Headline metric:** mean net PnL per 6 h window, day-block bootstrap 95 % CI, versus "never trade" (0) and the
  unfiltered base.

## Labels (counterfactual rewards)

* **Market legs** (`src/labels.py`, `src/labels_v2.py`): priced analytically by walking the visible book at the decision
  step (the R2 market-order model; R2's 2 ms latency keeps the same 100 ms book; the propagator term is negligible at
  0.1 BTC). Exits are capped before the end-of-window liquidation (last 5 s); events too close to the end get no reward
  and count as skip.
* **Passive legs** (`src/probe_passive.py`): a probe strategy replays each development window in the xover replay
  environment with R2 rules (queue position from displayed size, cancellation allocation k = 2, 2 ms latency; R1 =
  touch fills) and posts, per harness event, one post-only order at the touch on the signal side with TTL 10 s (shorter
  TTLs are derived from the same order) and passive exit probes (TTL 5 s) at H in {1, 5, 30, 60} s from the first fill
  and {1, 5, 30} s from the event for the market-entry branch. The probe never sends market orders, so probes do not
  interact. Its first-fill agreement with the harness's own passive simulator is 99.6 %.
* **Sequential emulation** (`bandit.emulate`): one position at a time per base; an abstention blocks the base for the 1 s
  lockout, a trade until its exit step plus lockout, exactly as the online wrapper.

## Datasets

| dataset | built by | content |
|---|---|---|
| v1: `runs/dataset/dev_events.npz` | `extract_events.py` -> `dataset.py` | ~1.02 M events, 22 features (16 shared features oriented by signal side, signed and absolute signal strength, session clock, base indicator), gross and fee units for the 18 v1 arms, exit steps |
| v2: `runs/dataset/dev_v2.npz` | `probe_passive.py` -> `labels_v2.py` -> `dataset_v2.py` | same events joined with the 31 harness `FEATURES` (directional ones multiplied by the side) plus own/opposite queue and depth, |sig| and base indicator (37 features); for 45 arms: gross, maker/taker notional, free-again step, filled fraction |

Only development windows (21 Sep - 15 Oct 2026, 97 windows: 58 calibration + 39 pilot) can be loaded:
`common.check_dev` raises on any other window. Evaluation windows (16 Oct onwards) and sealed data are never read here.

## Learners (`src/bandit.py`)

All learners map an event to an arm index or -1 (skip) and are evaluated with the sequential emulation under every fee.

* `never`, `base` (unfiltered), `fixed --arm NAME`, `thr` (|signal strength| quantile threshold on the base arm, chosen
  on the training days).
* `ridge` (the deployed method): direct method, one ridge regression (lambda = 10, standardised features, missing
  features imputed with the training mean) per arm and base on the NET reward at the training fee; the policy picks
  `argmax_a pred_a` and executes it if it exceeds a margin m (bp), otherwise abstains. Optional pessimism `--pess` shrinks
  each prediction by a lower-confidence-bound term.
* `gbdt` (HistGradientBoosting per arm): kept as a documented negative result (winner's curse over many noisy arms).
* Sequential RL (IQL/CQL, decision transformers) and model-based exits were deliberately not run: when every arm has
  negative expectation the optimal policy of the per-event MDP is to abstain (see `DISENO.md` section 5).

### Training and validation protocol

* **Purged day-block CV** (`bandit.day_folds`): 5 folds over the development days, 1-day embargo on each side of the test
  block; learners are fitted per base on training days only.
* **Margin rule (preregistered):** per base, the m in {0.25, 0.5, 1, 2} bp with the highest lower bound of the day-block
  bootstrap CI of the VIP9 net in the purged CV (result: m = 2 for all three bases).
* **Bootstrap:** resampling of days (B = 4000 in CV, seed 20261115).
* **Cross-evaluation** (`--path`, `--eval-path`): train on R2 labels, evaluate with R1 (touch) fills, as a cheap
  robustness test of the fill model before spending R3 sessions.
* **Development checks with the real executors:** `mlfcommon.devreplay` (R1/R2, pilot windows) and R3 sessions through
  the official wrapper (`src/r3_mlf.py`, `src/r3_run.py`), summarised by `src/summarize_dev_checks.py`.

## Frozen policy and how the pinned filter loads it

`filter.py` (`RLFilter`, hash-pinned, do not edit) implements the harness `SignalFilter` interface. It loads one npz
artifact (`artifacts/policy_R2.npz` or `policy_R1.npz`, sha256 pinned in the spec) holding the arm list, per base `B`
the ridge weights `W_B` (arms x (d+1), with intercept), feature mean/sd `mu_B`, `sd_B` and the availability mask `ok_B`,
plus `margin`, optional per-arm `shrink` and `mode` (`policy` | `never` | `fixed:<arm>`). Per event it builds the 37
features (`_features`, identical to `dataset_v2.features`), imputes missing values with the training mean, computes the
prediction vector, masks unavailable arms and returns `arm_decision(best_arm)` if the best prediction exceeds the margin,
else 0. It is deterministic (`rng` unused) and costs one small matrix-vector product per event (about 40 microseconds).
`src/export_policy.py` fits the artifact on all development windows; `src/make_official.py` writes `official.json`
(module and artifact sha256) and the development entries file; `src/freeze.sh` verifies the pins before writing `FROZEN`.

Frozen entries (`official.json`): `t2_T3`, `t2_T4`, `t2_T5` (R2-trained, m = 2), `t2_T5_x` (R2-trained, m = 0: transfer
probe) and `t2_T5_r1` (R1-trained, m = 0: reverse transfer probe).

## Layout

| path | role |
|---|---|
| `filter.py` | pinned harness filter (`RLFilter`, `arm_decision`) |
| `src/common.py` | paths, fee tables, development-window guard |
| `src/extract_events.py`, `labels.py`, `dataset.py` | v1 pipeline: events and 100 ms series from tapes, arm rewards, dataset |
| `src/probe_passive.py`, `labels_v2.py`, `dataset_v2.py` | v2 pipeline: passive-execution probe, arm rewards, dataset |
| `src/bandit.py` | learners, purged CV, sequential emulation, bootstrap |
| `src/policy.py` | `Policy` interface and `FilteredTaker` strategy (free-run T3/T4/T5 entry logic deferring to a policy; used for development and control runs) |
| `src/analyze_horizons.py`, `analyze_v2.py` | edge maps of the base signals and of the v2 arms |
| `src/export_policy.py`, `make_official.py`, `freeze.sh` | artifact fitting and freezing |
| `src/r3_run.py`, `r3_mlf.py`, `summarize_dev_checks.py` | development checks in R3 and tables |
| `src/write_results.py` | builds RESULTS.md from the official outputs of the common evaluator (English text) |
| `artifacts/`, `official.json`, `FROZEN` | frozen record (pinned; absolute paths in `official.json` are historical) |

## Running

Requirements: Python with `numpy`, `pandas`, `pyarrow`, `scikit-learn`; the xover SDK (`fase2/xover`) and the harness
(`fase2/mlfilter/common`) on `PYTHONPATH`; the real development tapes for the extraction/probe steps. Market data is not
redistributed. Locations (all optional): `XOVER_ROOT` (default `fase2/xover`), `XOVER_DATA` (default `$XOVER_ROOT/cache`,
tapes in `tapes/real`), `MLF_DATA_DIR` (harness development data holding `events.parquet`, default
`fase2/mlfilter/common/data/dev`), `MLFILTER_ROOT`, `XOVER_R3_BIN` and `XOVER_CPU_WRAPPER` for R3 sessions,
`MLF_PYTHON` for the interpreter recorded by `make_official.py`.

```bash
export PYTHONPATH=$PWD/fase2/xover:$PWD/fase2/mlfilter/common
cd fase2/mlfilter/track2-rl
python src/extract_events.py --all && python src/dataset.py                      # v1
python src/probe_passive.py TOKEN [TOKEN ...]                                    # v2 probe (R2 rules by default)
python src/labels_v2.py --all && python src/dataset_v2.py                        # v2 labels and dataset
python src/analyze_v2.py
python src/bandit.py --dataset v2 --learner ridge --signals T5 --margins 0,0.5,1,2 --out runs/analysis/v2_ridge_T5.json
python src/export_policy.py --path runs/dataset/dev_v2.npz --tag R2 --margin 0.0
python src/r3_mlf.py --entries runs/dev/entries.json --name t2_T5 --token 20261006T12Z   # needs the R3 bridge binary
```

Outputs go to `runs/` (ignored) and `artifacts/`. There are no unit tests for this track: the equivalence of the offline
dataset features and the online filter features is exercised by the development replays described in `DISENO.md` section 4.
