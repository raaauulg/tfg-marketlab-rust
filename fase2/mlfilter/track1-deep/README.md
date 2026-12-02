# track1-deep: deep signal filter for T3/T4/T5

Study 2 (ML signal filtering), track 1. A small causal neural network looks at the last seconds of 100 ms market
bars plus the tabular event features and decides, for every signal event of a base strategy (T3, T4 or T5 of study 1),
whether to trade and at which exit horizon. The track is a registered, frozen experiment: the frozen filters and their
official evaluation are in `official.json`, `FROZEN` and `artifacts/`. Design notes, preregistration and results are
in Spanish under `docs/fase2/mlfilter/track1-deep/` (`DISENO.md`, `PREREG.md`, `RESULTS.md`, `tablas/`).

Headline outcome (see `RESULTS.md`): the three deep filters never predict an edge above the round-trip fee, so they
abstain on every event (net PnL exactly 0); the track's only non-zero entry is a rule-based ablation (`GapFilter`).

## Learning problem

* **Unit:** a signal *event* of base B in {T3, T4, T5}: the base is flat, out of lockout and its entry rule fires
  (event definition of the common harness, `mlfcommon.events`). T3 = order-flow imbalance, T4 = perp lead-lag,
  T5 = book imbalance (study 1).
* **Target:** gross return in bp of a canonical *buy* of the event (`exec_gross_bp`, the base rule's virtual round
  trip priced by walking the visible book), plus the forward gross at horizons h in {1, 5, 10, 30, 60} s
  (`fwd_{h}s_bp`, the "alpha term structure"), and the meta-label y = 1{net > 0} at the VIP9 taker fee
  (2 x 2.3 = 4.6 bp per round trip, `FEE_RT` in `mlf1/data.py`).
* **Economics:** the average gross edge per event (0.1 to 0.6 bp) is an order of magnitude below the 4.6 bp fee, so the
  base rate of profitable events is 0.2 to 3 %. The filter is therefore judged on PnL per 6 h window, in bp of the clip
  notional (study-1 units), never on classification metrics.
* **Decision (filter):** `mu_h(x) - 4.6 > margin` for the best horizon h*, execute
  `Decision(size=1, hold_s=h*, exit="time", entry="market", exit_exec="market")`, else abstain (0). The "base" policy
  alternative thresholds `mu - 4.6 - margin > 0` on the base-rule gross (binary or Kelly-style size).

## Data and features

All inputs come from the common harness (`fase2/mlfilter/common`, `mlfcommon.data`): `events.parquet` (one row per
event: 31 `FEATURES`, labels, window, day, period) and the per-window 100 ms bars. Only **development windows
(21 Sep - 15 Oct 2026; calibration + pilot)** are readable; `mlfcommon.data` refuses later days. Market data is not
redistributed with this repository.

* **Tabular branch:** the 31 `FEATURES` in the canonical frame (below), `log1p` on queue/depth features, robust scaling
  (median, IQR/1.349, clipped to +-10, NaN -> 0) fitted on training rows only (`mlf1.data.RobustScaler`).
* **Context branch:** the last `ctx_s` seconds (10 s = 100 bars by default, 30 s tested) with 11 channels
  (`mlf1.data.CTX`): return vs the decision bar (bp), spread, log bid/ask queue, depth imbalances 1 and 5, log buy/sell
  volume, trade count, perp-spot gap (bp, relative to the decision bar) and perp tick count. `BarStore.gather` builds
  batches by fancy indexing; the online path (`mlfcommon.data.ctx_matrix` + `canon_ctx`) is numerically equivalent.
* **Side canonicalisation:** for side = -1 signed features/channels change sign and bid/ask (buy/sell) swap, so the
  model always predicts a canonical buy: it doubles the effective data and imposes symmetry. The same transform is
  re-implemented inside the pinned filter (`filter_deep.py`) so that development code can never alter a frozen filter;
  `tests/test_equiv.py` asserts both versions agree.

## Models (`code/mlf1/models.py`)

All models take `(ctx, tab)` and return heads `mu` (expected canonical gross, bp), `log_sigma`, `p_logit`
(P(net > 0)), optionally `mu_h`/`ls_h` (per-horizon term structure), `gambler` (win/lose/reserve) and `gate_logit`.
Sizes are 10^4 to 10^5 parameters so one call costs about a millisecond or less on one CPU thread.

| name | class | description |
|---|---|---|
| `mlp` | `TabMLP` | 2-layer GELU MLP on the tabular features only (no context) |
| `tcn` | `TCN` | dilated causal temporal convolution (default 4 blocks, 32 channels, kernel 3, dilations 1,2,4,8, GroupNorm, residual) over the context bars, last-step + mean pooling, concatenated with a tabular branch. Final models: 33 549 parameters |
| `gru` | `GRUEnc` | single-layer GRU over the bars + tabular branch |
| `tfm` | `TinyTransformer` | causal pre-norm transformer (d_model 24, 2 layers, 4 heads) with learned positions + tabular branch |
| `gbdt`, `linear` | sklearn | `HistGradientBoosting` / Ridge + logistic baselines (`train.py`), tabular only |

`models.Exported` wraps scaler + model + decision constants into one `torch.jit` module (input: raw canonical tab and
canonical context; output `mu, sigma, p, size, mu_h`) so the online filter needs no other state.

### Losses (`code/mlf1/losses.py`)

Default multitask loss = Student-t negative log-likelihood of the gross (fixed nu = 3, learned scale)
+ 0.5 x BCE on y + masked Student-t on the five horizon heads (weight `--w-h`). Optional ablations: Huber regression,
Deep-Gamblers abstention loss (`--gambler-o`), cost-aware direct size loss `-E[s (g - fee)] + lambda E[s]`
(`--direct-lam`). Targets are clipped (`--clip-y`, default 30 bp) in training only.

## Training and validation protocol (`code/mlf1/train.py`)

* **`cv`**: purged day folds (`mlfcommon.cv.purged_day_folds`: 5 folds, 1-day embargo, 60 s event horizon) inside the
  chosen periods (default: calibration, 21 Sep - 5 Oct). In each fold a time-ordered inner split (last 25 % of
  training days) drives early stopping, the decision margin (grid -4..8 bp) and the probability threshold. Out-of-fold
  predictions, per-window PnL (`mlfcommon.cv.policy_pnl`, which replays the online occupation rule: an accepted event
  occupies the base until its exit plus lockout) and day-block bootstrap CIs are written under `runs/cv/<name>/`.
* **`final`**: trains one model per base on all given periods (calibration + pilot, early stopping on the last 20 % of
  days), traces it and writes `model.pt`, `state_dict.pt`, `meta.json`, `SHA256SUMS`.
* **Sweep:** model families (mlp, tcn at 10 s and 30 s, gru, tfm, gbdt), loss variants, several seeds; ranking
  diagnostics (`mlf1.analyze`: Spearman(mu, gross), lift tables, calibration, PnL vs coverage) and `mlf1.sweep_report`
  aggregate runs because PnL is about 0 by abstention and cannot rank models.
* **Single pilot look:** finalists trained on calibration only are evaluated once on the pilot (6 - 15 Oct)
  (`mlf1.pilot_eval`), then replayed through the official wrapper (`mlfcommon.devreplay`, R1/R2) and on R3-shadow tapes
  (`scripts/make_shadows.py`, `scripts/shadow_replay.py`, `scripts/shift_analysis.py`). The frozen models are then
  retrained on calibration + pilot.
* **Reproducibility:** deterministic seeds, CUDA determinism flags, a checkpoint per fold and epoch and a result file
  per fold, so a preempted job resumes where it stopped (`tests/test_resume.py`).

## GPU job flow

Training sweeps ran as batch jobs on a single GPU; CPU is enough for one model.

1. `gpu/make_bundle.sh` assembles `gpu/bundle/track1_gpu.tar.gz`: `mlf1/`, `shim/mlfcommon/` (a minimal stand-in for the
   harness: constants, data loading, purged folds and `policy_pnl`, copied verbatim and checked by
   `tests/test_shim.py`), `gpu_job.py`, `configs/*.json`, `requirements.txt`, `SHA256SUMS`.
2. Upload the bundle and a development-data export (`events.parquet` + `bars.parquet` or `bars/<window>.npz`) to the
   batch service of your choice and run
   `python gpu_job.py --config configs/sweep_T3.json --data-dir <data> --out-dir <out>`.
   The data directory is passed through `MLF_DATA_DIR`. Runs execute sequentially, a `DONE` marker skips finished runs
   and an interrupted run resumes from its checkpoints; `<out>/job_<name>.json` records wall and GPU hours.
3. Configs (`code/gpu/configs/`): `smoke`, `t4_quick`, `sweep_T3|T4|T5` (model families), `losses_T3|T5` (abstention and
   direct-size ablations), `finals` (final models on calibration + pilot). `scripts/freeze.py finals-config` generates a
   `finals`-style config.
4. Cloud-specific identifiers (project, region, bucket, account) are deliberately not part of this repository.

## CPU inference latency budget

The filter is called once per event inside the simulator loop, on one CPU thread (`torch.set_num_threads(1)`), with a
guideline budget of about 1 ms per call. `mlf1.bench_latency` times `DeepFilter.decide()` on real events, including
context construction. Measured with the final artifacts (development window, one thread): p50 0.7 - 1.3 ms, p95 about
1.0 - 1.4 ms (the model forward alone is about 0.5 - 0.8 ms). The harness advances all environments in lock-step, so
compute time does not move the simulated clock. `artifacts/final/*/latency.json` hold the recorded measurements.

## Frozen filters and how they are loaded

Hash-pinned files (sha256 referenced from `official.json`; do not edit):

| file | role |
|---|---|
| `code/mlf1/filter_deep.py` | `DeepFilter`: loads one TorchScript model (`artifacts["model"]`) and its `meta.json`, canonicalises the event (`canon_tab`, `canon_ctx`), calls the traced module and applies the policy (`params.policy`: `"ts"` = argmax over horizons of `mu_h - 2 taker_bp` against `ts_margin`, `"base"` = the exported size). Records per-call latency. Checks that `meta["features"] == FEATURES` |
| `code/mlf1/filter_gap.py` | `GapFilter`: mechanistic ablation without learning (T4 only), accept iff `side * gap1 > thr_bp` (5 bp), hold 10 s, market exit. A falsifiable test of whether the perp-to-spot catch-up exists in the simulated spot |
| `artifacts/final/{T3,T4,T5}/` | `model.pt`, `meta.json`, `state_dict.pt`, logs and latency of the frozen models |
| `official.json`, `FROZEN` | frozen entry specs `t1_T3`, `t1_T4`, `t1_T5`, `t1_T4_gap` (module path + sha256, artifact paths + sha256, params) and the sha256 of the preregistration. Absolute paths inside are historical records of the research machine |

The harness (`mlfcommon.filter.load_filter`) verifies the sha256 of module and artifacts, imports the module, builds
the class with `(params, artifacts, rng)` and calls `reset(session)` per window and `decide(event)` per event.

## Layout

| path | role |
|---|---|
| `code/mlf1/` | package: `data` (features, canonical frame, `BarStore`, scaler), `models`, `losses`, `policy` / `policy_ts` (decision rules + offline evaluation), `train` (cv / final), `analyze`, `sweep_report`, `pilot_eval`, `bench_latency`, and the pinned `filter_deep.py`, `filter_gap.py` |
| `code/gpu/` | `gpu_job.py` batch entry point, `configs/*.json`, `shim/mlfcommon/` harness stand-in |
| `code/tests/` | equivalence (offline vs online), shim vs harness, resume-from-checkpoint; skip when development data is absent |
| `scripts/` | `freeze.py` (finals config, artifact verification, `official.json`), shadow tapes and replays, shift analysis; `chain_*.sh` documented example job chains |
| `gpu/make_bundle.sh` | builds the GPU bundle |
| `artifacts/`, `official.json`, `FROZEN` | frozen record (pinned) |

## Running

Requirements: Python with `torch`, `numpy`, `pandas`, `pyarrow`, `scipy`, `scikit-learn`; the harness
(`fase2/mlfilter/common`, providing `mlfcommon`) on `PYTHONPATH`; for the replay/shadow scripts also the xover SDK
(`fase2/xover`), the R3 bridge binary (`XOVER_R3_BIN`) and development tapes (`XOVER_ROOT`, `XOVER_DATA`).
None of the market data is redistributed, so everything below needs your own capture of the development windows
(set `MLF_DATA_DIR` or place it under `fase2/mlfilter/common/data/dev`).

```bash
# from the repository root
export PYTHONPATH=$PWD/fase2/mlfilter/track1-deep/code:$PWD/fase2/mlfilter/common:$PWD/fase2/xover
cd fase2/mlfilter/track1-deep          # outputs go to ./runs (cv/, artifacts/) unless --out-dir is given
python -m mlf1.train cv    --base T5 --model tcn --ctx-s 10 --name tcn10 --seed 0 --periods calibration
python -m mlf1.train final --base T5 --model tcn --ctx-s 10 --name final --seed 0 --periods calibration,pilot --ts-margin 0.0
python -m mlf1.analyze runs/cv/tcn10_T5_s0
python -m mlf1.bench_latency runs/artifacts/final_T5_s0 [WINDOW] [N]
python -m mlf1.pilot_eval --periods pilot runs/artifacts/final_T5_s0 [--gap 5.0,10.0]
python -m tests.test_equiv             # run from code/; also tests.test_shim, tests.test_resume (print SKIP without data)
```

`MLF_CPU_WRAPPER` (optional command prefix such as `nice -n 19`) and `PY` are honoured by `scripts/chain_*.sh`;
`MLF_PYTHON` sets the interpreter recorded by `scripts/freeze.py official`.
